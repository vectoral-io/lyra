import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

export function treeHash(directory: string): string {
  const hash = createHash('sha256');
  function visit(path: string) {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      const child = resolve(path, entry.name);
      if (entry.isDirectory()) visit(child);
      else if (entry.name.endsWith('.ts')) hash.update(child.slice(directory.length)).update(readFileSync(child));
    }
  }
  visit(directory);
  return hash.digest('hex');
}

export function harnessHash(root: string) {
  return createHash('sha256').update(treeHash(resolve(root, 'tests/bench'))).update(readFileSync(resolve(root, 'tests/tickets.fixture.ts'))).digest('hex');
}
