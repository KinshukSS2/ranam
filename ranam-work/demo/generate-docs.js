import { readFile, writeFile } from 'node:fs/promises';

const entries = JSON.parse(await readFile('generated/errors.json', 'utf8'));
const rows = [
  '# API errors',
  '',
  '| Status | Code | Message |',
  '| --- | --- | --- |',
  ...entries.map(({ status, code, message }) => `| ${status} | \`${code}\` | ${message} |`),
  '',
];
await writeFile('generated/errors.md', rows.join('\n'));
