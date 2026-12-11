import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GUARD, RECEIPTS, loadProject, readJson, selectJobs } from './project.js';
import { differences, signature, snapshot, sortedObject } from './snapshot.js';

const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);

async function loadReceipts(root) {
  const lock = await readJson(path.join(root, RECEIPTS), { version: 1, jobs: {} });
  if (lock?.version !== 1 || !object(lock.jobs) ||
      Object.values(lock.jobs).some((entry) => !digest(entry?.signature) ||
        !object(entry.inputs) || !Object.values(entry.inputs).every(digest) ||
        !object(entry.outputs) || !Object.values(entry.outputs).every(digest))) {
    throw new Error(`${RECEIPTS} has an invalid format`);
  }
  return new Map(Object.entries(lock.jobs));
}

async function saveReceipts(root, receipts, guard) {
  const lock = { version: 1, jobs: sortedObject(Object.fromEntries(receipts)) };
  const temporary = await mkdtemp(path.join(guard, 'write-'));
  try {
    const file = path.join(temporary, RECEIPTS);
    await writeFile(file, JSON.stringify(lock, null, 2) + '\n');
    await rename(file, path.join(root, RECEIPTS));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function inspect(root, job, receipt) {
  const inputs = await snapshot(root, job.inputs);
  const outputs = await snapshot(root, job.outputs);
  const current = { signature: signature(job), inputs: inputs.files, outputs: outputs.files };
  const reasons = [];
  for (const [scope, state] of [['input', inputs], ['output', outputs]]) {
    reasons.push(...state.missing.map((file) => ({ scope, kind: 'missing', path: file })));
  }
  if (receipt) {
    if (receipt.signature !== current.signature) reasons.push({ kind: 'recipe-changed' });
    reasons.push(...differences(receipt.inputs, current.inputs, 'input'));
    reasons.push(...differences(receipt.outputs, current.outputs, 'output'));
  } else {
    reasons.push({ kind: 'no-receipt' });
  }
  return { current, reasons, missingInputs: inputs.missing, missingOutputs: outputs.missing };
}

export async function report(project, jobs) {
  const receipts = await loadReceipts(project.root);
  const results = new Map();
  for (const job of jobs) {
    const { reasons } = await inspect(project.root, job, receipts.get(job.name));
    const upstream = job.dependencies.filter(({ name }) => results.get(name).status !== 'current');
    const status = upstream.length ? 'waiting' : reasons.length ? 'stale' : 'current';
    results.set(job.name, {
      name: job.name,
      status,
      reasons,
      waitingFor: upstream.map(({ name }) => name),
      command: job.command,
    });
  }
  return [...results.values()];
}

function run(job, root, generatorStdout = 'inherit') {
  return new Promise((resolve, reject) => {
    const [executable, ...args] = job.command;
    const child = spawn(executable, args, { cwd: root, stdio: ['inherit', generatorStdout, 'inherit'] });
    child.on('error', (error) => reject(new Error(`${job.name}: ${error.message}`)));
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${job.name}: generator ${signal ? `received ${signal}` : `exited with code ${code}`}`));
    });
  });
}

// The guard directory records who owns it, so a refresh that crashed can be detected and cleared.
const OWNER = 'owner.json';

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function acquire(guard) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await mkdir(guard);
      await writeFile(path.join(guard, OWNER), JSON.stringify({ pid: process.pid, host: os.hostname() }) + '\n');
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    let owner = null;
    try {
      owner = JSON.parse(await readFile(path.join(guard, OWNER), 'utf8'));
    } catch {
      // No owner file: another refresh is still starting, or an older Ranam made it. Leave it alone.
    }
    const abandoned = owner && Number.isInteger(owner.pid) && owner.host === os.hostname() && !alive(owner.pid);
    if (!abandoned || attempt > 0) throw new Error(`A refresh is already active (${GUARD})`);
    await rm(guard, { recursive: true, force: true });
  }
}

export async function refresh(cwd, names, log, onJob = () => {}, { generatorStdout = 'inherit' } = {}) {
  const { root } = await loadProject(cwd);
  const guard = path.join(root, GUARD);
  await acquire(guard);

  try {
    const project = await loadProject(root);
    const jobs = selectJobs(project.jobs, names);
    const receipts = await loadReceipts(root);
    for (const job of jobs) {
      const before = await inspect(root, job, receipts.get(job.name));
      if (!before.reasons.length) {
        log(`  SKIP  ${job.name} (current)`);
        onJob(job.name, 'skipped');
        continue;
      }
      if (before.missingInputs.length) {
        throw new Error(`${job.name}: missing inputs ${JSON.stringify(before.missingInputs)}`);
      }

      if (receipts.delete(job.name)) await saveReceipts(root, receipts, guard);
      log(`   RUN  ${job.name}`);
      await run(job, root, generatorStdout);
      const after = await inspect(root, job, receipts.get(job.name));
      const changed = differences(before.current.inputs, after.current.inputs, 'input');
      const latest = (await loadProject(root)).jobs.find(({ name }) => name === job.name);
      if (!latest || signature(latest) !== before.current.signature) {
        throw new Error(`${job.name}: recipe changed during generation`);
      }
      if (after.missingInputs.length || changed.length) {
        throw new Error(`${job.name}: inputs changed during generation: ${JSON.stringify(changed.map(({ path: file }) => file))}`);
      }
      if (after.missingOutputs.length) {
        throw new Error(`${job.name}: missing outputs ${JSON.stringify(after.missingOutputs)}`);
      }
      receipts.set(job.name, after.current);
      await saveReceipts(root, receipts, guard);
      onJob(job.name, 'ran');
    }

    const finalProject = await loadProject(root);
    const finalResults = await report(finalProject, selectJobs(finalProject.jobs, names));
    const pending = finalResults.filter(({ status }) => status !== 'current');
    if (pending.length) {
      throw new Error(`Files changed during refresh. Still pending: ${pending.map(({ name }) => name).join(', ')}`);
    }
  } finally {
    await rm(guard, { recursive: true, force: true });
  }
}
