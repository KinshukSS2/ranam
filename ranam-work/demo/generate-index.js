import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';

const catalog = await readdir('catalog');
const entries = [];
for (const name of catalog.filter((file) => file.endsWith('.json')).sort()) {
  entries.push(...JSON.parse(await readFile(`catalog/${name}`, 'utf8')));
}
entries.sort((left, right) => left.status - right.status || left.code.localeCompare(right.code));
await mkdir('generated', { recursive: true });
await writeFile('generated/errors.json', JSON.stringify(entries, null, 2) + '\n');
