import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('.', import.meta.url));
const cli = fileURLToPath(new URL('../bin/ranam.js', import.meta.url));
const scratch = await mkdtemp(path.join(os.tmpdir(), 'ranam-demo-'));

function ranam(command, expected = 0) {
  console.log(`$ ranam ${command}`);
  const result = spawnSync(process.execPath, [cli, command], { cwd: scratch, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== expected) throw new Error(`${command}: expected exit ${expected}, got ${result.status}`);
}

try {
  await cp(source, scratch, { recursive: true });
  const catalog = path.join(scratch, 'catalog/http.json');
  const original = await readFile(catalog, 'utf8');
  ranam('check');

  console.log('\n# Change an API error message');
  const edited = original.replace('Resource not found', 'The resource could not be found');
  await writeFile(catalog, edited);
  ranam('check', 1);
  ranam('refresh');

  console.log('\n# Change only the catalog formatting');
  await writeFile(catalog, edited + ' ');
  ranam('refresh');
  ranam('check');
} finally {
  await rm(scratch, { recursive: true, force: true });
}
