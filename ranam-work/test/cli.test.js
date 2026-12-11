import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/ranam.js', import.meta.url));
const job = (input, output) => ({
  command: ['node', 'generate.mjs', input, output],
  inputs: ['generate.mjs', input],
  outputs: [output],
});

async function fixture(t, jobs = { docs: job('index.txt', 'docs.txt'), index: job('source.txt', 'index.txt') }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ranam test '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = (file, contents) => writeFile(path.join(root, file), contents);
  const read = (file) => readFile(path.join(root, file), 'utf8');
  const config = (configuredJobs) => write('ranam.json', JSON.stringify({ version: 1, jobs: configuredJobs }));
  await config(jobs);
  await write('source.txt', 'Hello\n');
  await write('generate.mjs', `
    import { readFile, writeFile } from 'node:fs/promises';
    const [input, output] = process.argv.slice(2);
    const content = await readFile(input, 'utf8');
    await writeFile(output, content.trim() + '\\n');
    if (process.env.RANAM_TEST_FAIL === '1') process.exitCode = 7;
    if (process.env.RANAM_TEST_MUTATE === '1') await writeFile(input, 'Updated concurrently');
  `);
  function run(args, { cwd = root, env = {} } = {}) {
    const stdout = path.join(root, '.test-stdout');
    const stderr = path.join(root, '.test-stderr');
    const out = openSync(stdout, 'w');
    const err = openSync(stderr, 'w');
    try {
      const result = spawnSync(process.execPath, [cli, ...args], {
        cwd,
        env: { ...process.env, ...env },
        stdio: ['ignore', out, err],
        timeout: 10_000,
      });
      if (result.error) throw result.error;
      return { status: result.status, stdout: readFileSync(stdout, 'utf8'), stderr: readFileSync(stderr, 'utf8') };
    } finally {
      closeSync(out);
      closeSync(err);
    }
  }
  return { root, write, read, run, config };
}

test('orders inferred dependencies, reports exact changes, and skips unchanged downstream bytes', async (t) => {
  const { run, write, read, root } = await fixture(t);
  const initial = run(['check', '--json']);
  assert.equal(initial.status, 1, initial.stderr);
  assert.deepEqual(JSON.parse(initial.stdout).jobs.map(({ name, status }) => [name, status]), [
    ['index', 'stale'],
    ['docs', 'waiting'],
  ]);

  const initialRefresh = run(['refresh', 'docs']);
  assert.equal(initialRefresh.status, 0, initialRefresh.stderr);
  assert.match(initialRefresh.stdout, /RUN  index\n\s+RUN  docs/);
  const baseline = JSON.parse(await read('ranam.lock.json'));
  assert.equal(run(['check']).status, 0);
  await mkdir(path.join(root, 'subdir'));
  assert.equal(run(['check'], { cwd: path.join(root, 'subdir') }).status, 0);

  await write('source.txt', ' Hello\n');
  const plan = run(['plan', '--json']);
  assert.equal(plan.status, 0, plan.stderr);
  const [index, docs] = JSON.parse(plan.stdout).jobs;
  assert.deepEqual(index.reasons, [{ scope: 'input', kind: 'changed', path: 'source.txt' }]);
  assert.deepEqual(docs.waitingFor, ['index']);

  const refresh = run(['refresh']);
  assert.equal(refresh.status, 0, refresh.stderr);
  assert.match(refresh.stdout, /RUN  index\n\s+SKIP  docs/);
  assert.deepEqual(JSON.parse(await read('ranam.lock.json')).jobs.docs, baseline.jobs.docs);

  await write('source.txt', 'Goodbye');
  assert.match(run(['refresh']).stdout, /RUN  index\n\s+RUN  docs/);
  assert.equal(await read('docs.txt'), 'Goodbye\n');
  await write('docs.txt', 'Hand edited');
  const drift = JSON.parse(run(['check', '--json']).stdout);
  assert.deepEqual(drift.jobs[1].reasons, [{ scope: 'output', kind: 'changed', path: 'docs.txt' }]);
});

test('a failed refresh cannot restore freshness by rewriting the old bytes', async (t) => {
  const { run, write, read } = await fixture(t, { index: job('source.txt', 'index.txt') });
  assert.equal(run(['refresh']).status, 0);
  await write('index.txt', 'Edited by hand');
  const failed = run(['refresh'], { env: { RANAM_TEST_FAIL: '1' } });
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /exited with code 7/);
  assert.equal(await read('index.txt'), 'Hello\n');
  assert.equal(run(['check']).status, 1);
  assert.equal(run(['refresh']).status, 0);
  assert.equal(run(['check']).status, 0);
});

test('rejects mid-run input changes and a concurrent refresh guard', async (t) => {
  const { root, run } = await fixture(t, { index: job('source.txt', 'index.txt') });
  const failed = run(['refresh'], { env: { RANAM_TEST_MUTATE: '1' } });
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /inputs changed during generation.*source\.txt/);
  assert.equal(run(['check']).status, 1);
  await mkdir(path.join(root, '.ranam-refresh'));
  assert.match(run(['refresh']).stderr, /refresh is already active/);
  await rm(path.join(root, '.ranam-refresh'), { recursive: true });
  assert.equal(run(['refresh']).status, 0);
});

test('reports tree additions and removals, and infers a tree-to-file dependency', async (t) => {
  const { root, write, run } = await fixture(t, {
    docs: job('generated/index.txt', 'docs.txt'),
    index: { ...job('source.txt', 'generated/index.txt'), outputs: ['generated/**'] },
    extra: { ...job('source.txt', 'extra.txt'), inputs: ['generate.mjs', 'sources/**', 'source.txt'] },
  });
  await mkdir(path.join(root, 'generated'));
  await mkdir(path.join(root, 'sources'));
  await write('sources/a.txt', 'a');
  assert.equal(run(['refresh']).status, 0);
  await rm(path.join(root, 'sources/a.txt'));
  await write('sources/b.txt', 'b');

  const result = run(['check', 'extra', '--json']);
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout).jobs[0].reasons, [
    { scope: 'input', kind: 'removed', path: 'sources/a.txt' },
    { scope: 'input', kind: 'added', path: 'sources/b.txt' },
  ]);
  await write('source.txt', 'Updated');
  const selected = JSON.parse(run(['plan', 'docs', '--json']).stdout);
  assert.deepEqual(selected.jobs.map(({ name }) => name), ['index', 'docs']);
});

test('rejects cycles, duplicate outputs, paths that escape, and corrupt receipts', async (t) => {
  const { config, write, run } = await fixture(t);
  await config({ a: job('b.txt', 'a.txt'), b: job('a.txt', 'b.txt') });
  assert.match(run(['check']).stderr, /dependency cycle: a -> b -> a/);
  await config({ a: job('source.txt', 'out.txt'), b: job('source.txt', 'out.txt') });
  assert.match(run(['check']).stderr, /Overlapping outputs/);
  await config({ a: job('../outside.txt', 'out.txt') });
  assert.match(run(['check']).stderr, /invalid path/);
  await config({ a: job('source.txt', 'out.txt') });
  await write('ranam.lock.json', '{"version":1,"jobs":{"a":{}}}');
  assert.match(run(['check']).stderr, /invalid format/);
});

test('does not execute commands on check or plan and validates declared outputs on refresh', async (t) => {
  const { config, run } = await fixture(t);
  await config({
    a: { ...job('source.txt', 'out.txt'), command: ['node', '-e', 'process.exit(12)'] },
  });
  assert.equal(run(['check']).status, 1);
  assert.equal(run(['plan']).status, 0);
  assert.match(run(['refresh']).stderr, /exited with code 12/);
  await config({
    a: { ...job('source.txt', 'out.txt'), command: ['node', '-e', ''] },
  });
  assert.match(run(['refresh']).stderr, /missing outputs.*out\.txt/);
});

test('rejects symlinks on declared paths', { skip: process.platform === 'win32' }, async (t) => {
  const { root, config, run } = await fixture(t);
  await symlink('source.txt', path.join(root, 'link.txt'));
  await config({ a: job('link.txt', 'out.txt') });
  assert.match(run(['check']).stderr, /Symbolic links are unsupported/);
});

test('add declares a generator, refuses duplicates, and leaves the file untouched on invalid input', async (t) => {
  const { root, run, read } = await fixture(t);
  await rm(path.join(root, 'ranam.json'));
  const added = run(['add', 'index', '--input', 'generate.mjs', '-i', 'source.txt', '--output', 'index.txt', '--', 'node', 'generate.mjs', 'source.txt', 'index.txt']);
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /Added index to ranam\.json/);
  assert.deepEqual(JSON.parse(await read('ranam.json')), {
    version: 1,
    jobs: { index: job('source.txt', 'index.txt') },
  });
  assert.equal(run(['refresh']).status, 0);
  assert.equal(run(['check']).status, 0);

  const before = await read('ranam.json');
  assert.match(run(['add', 'index', '-i', 'a', '-o', 'b', '--', 'node', 'x']).stderr, /Job already exists/);
  assert.match(run(['add', 'docs', '-i', 'index.txt', '--', 'node', 'x']).stderr, /docs\.outputs must be a nonempty array/);
  assert.match(run(['add', 'loop', '-i', 'index.txt', '-o', 'source.txt', '--', 'node', 'x']).stderr, /dependency cycle/);
  assert.equal(await read('ranam.json'), before);
  assert.match(run(['add', 'nocommand', '-i', 'a', '-o', 'b']).stderr, /Usage: ranam add/);
});

test('refresh --json reports what ran and what was skipped, with generator output kept off stdout', async (t) => {
  const { run, config, write } = await fixture(t);
  await write('noisy.mjs', `
    import { readFile, writeFile } from 'node:fs/promises';
    console.log('generator chatter');
    await writeFile('out.txt', (await readFile('source.txt', 'utf8')).trim());
  `);
  await config({ noisy: { command: ['node', 'noisy.mjs'], inputs: ['noisy.mjs', 'source.txt'], outputs: ['out.txt'] } });
  const first = run(['refresh', '--json']);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { version: 1, current: true, jobs: [{ name: 'noisy', action: 'ran' }] });
  assert.match(first.stderr, /generator chatter/);
  const second = JSON.parse(run(['refresh', '--json']).stdout);
  assert.deepEqual(second.jobs, [{ name: 'noisy', action: 'skipped' }]);
});

test('a refresh left behind by a crashed process is cleared, a live one is respected', async (t) => {
  const { root, run, write } = await fixture(t, { index: job('source.txt', 'index.txt') });
  await mkdir(path.join(root, '.ranam-refresh'));
  await write('.ranam-refresh/owner.json', JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname() }));
  const recovered = run(['refresh']);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(run(['check']).status, 0);

  await mkdir(path.join(root, '.ranam-refresh'));
  await write('.ranam-refresh/owner.json', JSON.stringify({ pid: process.pid, host: os.hostname() }));
  assert.match(run(['refresh']).stderr, /refresh is already active/);
  await rm(path.join(root, '.ranam-refresh'), { recursive: true });
});
