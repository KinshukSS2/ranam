#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { addJob, loadProject, selectJobs } from '../lib/project.js';
import path from 'node:path';
import { refresh, report } from '../lib/workflow.js';
import { readFileSync } from 'node:fs';

const help = `Ranam finds and refreshes stale generated files.

Usage
  ranam add <job> --input <path> --output <path> -- <command> [args...]
                                    Declare a generator (repeat --input/--output as needed)
  ranam check [job ...] [--json]    Fail if any selected job is stale
  ranam plan [job ...] [--json]     Preview what refresh would consider
  ranam refresh [job ...] [--json]  Run stale generators and save receipts
  ranam --version

Example
  ranam add docs --input scripts/docs.mjs --input api.json --output docs/api.md -- node scripts/docs.mjs
  ranam refresh

Selecting a job includes its upstream generators.
Ranam looks for ranam.json in this directory or an ancestor.`;

function describe(reason) {
  if (reason.kind === 'no-receipt') return 'no receipt';
  if (reason.kind === 'recipe-changed') return 'recipe changed';
  return `${reason.scope} ${reason.kind}  ${JSON.stringify(reason.path)}`;
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      json: { type: 'boolean' },
      input: { type: 'string', short: 'i', multiple: true },
      output: { type: 'string', short: 'o', multiple: true },
    },
    allowPositionals: true,
  });
  if (values.version) {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    console.log(pkg.version);
    return 0;
  }
  if (values.help || !positionals.length) {
    console.log(help);
    return 0;
  }
  const [command, ...names] = positionals;
  if (command === 'add') {
    const [name, ...cmd] = names;
    if (!name || !cmd.length) {
      throw new Error('Usage: ranam add <job> --input <path> --output <path> -- <command> [args...]');
    }
    const file = await addJob(process.cwd(), name, { command: cmd, inputs: values.input ?? [], outputs: values.output ?? [] });
    console.log(`Added ${name} to ${path.relative(process.cwd(), file) || file}.`);
    console.log('Run ranam refresh to generate the files and record their receipt.');
    return 0;
  }
  if (command === 'refresh') {
    const jobs = [];
    const onJob = (name, action) => jobs.push({ name, action });
    if (values.json) {
      // Generator output goes to stderr so stdout stays valid JSON.
      await refresh(process.cwd(), names, () => {}, onJob, { generatorStdout: 2 });
      console.log(JSON.stringify({ version: 1, current: true, jobs }, null, 2));
    } else {
      await refresh(process.cwd(), names, console.log, onJob);
      console.log('Generated files are current.');
    }
    return 0;
  }
  if (!['check', 'plan'].includes(command)) {
    throw new Error(`Unsupported invocation: ${JSON.stringify(command)}. See ranam --help.`);
  }
  const project = await loadProject(process.cwd());
  const results = await report(project, selectJobs(project.jobs, names));
  const current = results.every(({ status }) => status === 'current');
  if (values.json) {
    console.log(JSON.stringify({ version: 1, current, jobs: results }, null, 2));
  } else {
    for (const job of results) {
      const label = { current: 'OK', stale: 'STALE', waiting: 'WAIT' }[job.status];
      console.log(`${label.padStart(5)}  ${job.name}`);
      if (job.waitingFor.length) console.log(`       waiting for ${job.waitingFor.join(', ')}`);
      for (const reason of job.reasons) console.log(`       ${describe(reason)}`);
      if (command === 'plan' && job.status !== 'current') {
        console.log(`       command  ${JSON.stringify(job.command)}`);
      }
    }
    if (!current) {
      const refreshCommand = ['ranam', 'refresh', ...names].join(' ');
      console.log(`\nRun ${refreshCommand} to update generated files.`);
    }
  }
  return command === 'check' && !current ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`ranam: ${error.message}`);
  process.exitCode = 2;
}
