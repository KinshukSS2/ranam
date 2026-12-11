import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

const sortedEntries = (object) => Object.entries(object).sort(([left], [right]) =>
  left === right ? 0 : left < right ? -1 : 1
);

export function sortedObject(object) {
  return Object.fromEntries(sortedEntries(object));
}

async function entryAt(file) {
  try {
    const entry = await lstat(file);
    if (entry.isSymbolicLink()) throw new Error(`Symbolic links are unsupported: ${JSON.stringify(file)}`);
    return entry;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function locate(root, relative) {
  const pieces = relative.split('/');
  let file = root;
  let entry;
  for (const [index, piece] of pieces.entries()) {
    file = path.join(file, piece);
    entry = await entryAt(file);
    if (!entry) return null;
    if (index < pieces.length - 1 && !entry.isDirectory()) {
      throw new Error(`Expected a directory: ${JSON.stringify(file)}`);
    }
  }
  return entry;
}

async function collect(root, relative, files) {
  const directory = path.join(root, relative);
  let count = 0;
  for (const name of (await readdir(directory)).sort()) {
    const child = `${relative}/${name}`;
    const entry = await entryAt(path.join(root, child));
    if (entry?.isDirectory()) {
      count += await collect(root, child, files);
    } else if (entry?.isFile()) {
      files.add(child);
      count++;
    } else {
      throw new Error(`Expected a regular file: ${JSON.stringify(child)}`);
    }
  }
  return count;
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function snapshot(root, rules) {
  const files = new Set();
  const missing = [];
  for (const { relative, tree, value } of rules) {
    const entry = await locate(root, relative);
    if (!entry) {
      missing.push(value);
    } else if (tree && entry.isDirectory()) {
      if (!await collect(root, relative, files)) missing.push(value);
    } else if (!tree && entry.isFile()) {
      files.add(relative);
    } else {
      throw new Error(`Expected a ${tree ? 'directory' : 'regular file'}: ${JSON.stringify(relative)}`);
    }
  }

  const entries = [];
  for (const file of [...files].sort()) {
    entries.push([file, await hashFile(path.join(root, file))]);
  }
  return { files: Object.fromEntries(entries), missing };
}

export function signature(job) {
  const spec = [job.command, job.inputs.map(({ value }) => value), job.outputs.map(({ value }) => value)];
  return createHash('sha256').update(JSON.stringify(spec)).digest('hex');
}

export function differences(before, after, scope) {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const changes = [];
  for (const file of paths) {
    if (!Object.hasOwn(before, file)) changes.push({ scope, kind: 'added', path: file });
    else if (!Object.hasOwn(after, file)) changes.push({ scope, kind: 'removed', path: file });
    else if (before[file] !== after[file]) changes.push({ scope, kind: 'changed', path: file });
  }
  return changes;
}
