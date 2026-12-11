import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const CONFIG = 'ranam.json';
export const RECEIPTS = 'ranam.lock.json';
export const GUARD = '.ranam-refresh';

export async function readJson(file, fallback) {
  let contents;
  try {
    contents = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  }
  try {
    return JSON.parse(contents);
  } catch (error) {
    throw new Error(`${file}: invalid JSON (${error.message})`);
  }
}

async function findRoot(directory) {
  while (true) {
    try {
      const entry = await stat(path.join(directory, CONFIG));
      if (!entry.isFile()) throw new Error(`${CONFIG} must be a file`);
      return directory;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error(`Could not find ${CONFIG}`);
    directory = parent;
  }
}

function parsePaths(values, label) {
  if (!Array.isArray(values) || !values.length) {
    throw new Error(`${label} must be a nonempty array of paths`);
  }

  const reserved = [CONFIG, RECEIPTS, GUARD, '.git'];
  return [...new Set(values)].map((value) => {
    if (typeof value !== 'string') throw new Error(`${label} must contain strings`);
    const tree = value.endsWith('/**');
    const relative = tree ? value.slice(0, -3) : value;
    const parts = relative.split('/');
    if (/[\\:*?"<>|\x00-\x1f\x7f]/.test(relative) ||
        parts.some((part) => !part || part === '.' || part === '..') ||
        reserved.includes(parts[0].toLowerCase())) {
      throw new Error(`${label} contains an invalid path: ${JSON.stringify(value)}`);
    }
    return { relative, tree, value };
  }).sort((left, right) => {
    if (left.value === right.value) return 0;
    return left.value < right.value ? -1 : 1;
  });
}

function overlaps(left, right) {
  const leftPath = left.relative.toLowerCase();
  const rightPath = right.relative.toLowerCase();
  return leftPath === rightPath ||
    (left.tree && rightPath.startsWith(`${leftPath}/`)) ||
    (right.tree && leftPath.startsWith(`${rightPath}/`));
}

function intersects(left, right) {
  return left.some((item) => right.some((other) => overlaps(item, other)));
}

function orderJobs(jobs) {
  const ordered = [];
  const visiting = new Set();
  const visited = new Set();

  function visit(job) {
    if (visited.has(job)) return;
    if (visiting.has(job)) {
      throw new Error(`Generator dependency cycle: ${[...visiting, job].map(({ name }) => name).join(' -> ')}`);
    }
    visiting.add(job);
    for (const dependency of job.dependencies) visit(dependency);
    visiting.delete(job);
    visited.add(job);
    ordered.push(job);
  }

  for (const job of jobs) visit(job);
  return ordered;
}

export async function loadProject(cwd) {
  const root = await findRoot(cwd);
  const config = await readJson(path.join(root, CONFIG));
  if (config?.version !== 1 || !config.jobs || typeof config.jobs !== 'object' ||
      Array.isArray(config.jobs) || !Object.keys(config.jobs).length) {
    throw new Error(`${CONFIG} must have version 1 and a nonempty jobs object`);
  }

  const jobs = Object.entries(config.jobs).map(([name, spec]) => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
      throw new Error(`Invalid job name: ${JSON.stringify(name)}`);
    }
    if (!spec || !Array.isArray(spec.command) || !spec.command.length ||
        typeof spec.command[0] !== 'string' || !spec.command[0].trim() ||
        spec.command.some((argument) => typeof argument !== 'string' || argument.includes('\0'))) {
      throw new Error(`${name}.command must be an executable followed by string arguments`);
    }
    const inputs = parsePaths(spec.inputs, `${name}.inputs`);
    const outputs = parsePaths(spec.outputs, `${name}.outputs`);
    if (intersects(inputs, outputs)) {
      throw new Error(`${name} declares overlapping inputs and outputs`);
    }
    return { name, command: spec.command, inputs, outputs };
  });

  for (const [index, job] of jobs.entries()) {
    for (const other of jobs.slice(index + 1)) {
      if (intersects(job.outputs, other.outputs)) {
        throw new Error(`Overlapping outputs: ${job.name} and ${other.name}`);
      }
    }
    job.dependencies = jobs.filter((other) => other !== job && intersects(job.inputs, other.outputs));
  }

  return { root, jobs: orderJobs(jobs) };
}

export function selectJobs(jobs, names) {
  if (!names.length) return jobs;
  const byName = new Map(jobs.map((job) => [job.name, job]));
  const selected = new Set();
  function include(job) {
    if (selected.has(job)) return;
    selected.add(job);
    for (const dependency of job.dependencies) include(dependency);
  }
  for (const name of names) {
    const job = byName.get(name);
    if (!job) throw new Error(`Unknown job: ${JSON.stringify(name)}`);
    include(job);
  }
  return jobs.filter((job) => selected.has(job));
}

/** Add a job to ranam.json, creating the file if needed. The file is left untouched if the result is invalid. */
export async function addJob(cwd, name, spec) {
  let root = null;
  try {
    root = await findRoot(cwd);
  } catch (error) {
    if (!error.message.startsWith('Could not find')) throw error;
  }
  const file = path.join(root ?? cwd, CONFIG);
  const previous = root ? await readFile(file, 'utf8') : null;
  const config = root ? await readJson(file) : { version: 1, jobs: {} };
  if (!config || typeof config.jobs !== 'object' || Array.isArray(config.jobs)) {
    throw new Error(`${CONFIG} must have a jobs object`);
  }
  if (Object.hasOwn(config.jobs, name)) throw new Error(`Job already exists: ${JSON.stringify(name)}`);
  config.jobs[name] = spec;
  await writeFile(file, JSON.stringify(config, null, 2) + '\n');
  try {
    await loadProject(root ?? cwd);
  } catch (error) {
    if (previous === null) await rm(file, { force: true });
    else await writeFile(file, previous);
    throw error;
  }
  return file;
}
