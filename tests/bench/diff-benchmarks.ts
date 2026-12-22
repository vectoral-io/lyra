// Compatibility entrypoint: one comparator and one policy for every gate.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const result = spawnSync('bun', [fileURLToPath(new URL('./check-benchmarks.ts', import.meta.url))], { stdio: 'inherit', env: process.env });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
