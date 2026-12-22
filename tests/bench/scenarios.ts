import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createScenarios } from './workloads';

export type { Scenario } from './workloads';

export async function getScenarios(targetRoot: string) {
  const entry = process.env.BENCH_COMPILED === '1' ? 'engine.mjs' : 'src/index.ts';
  const engine = await import(pathToFileURL(resolve(targetRoot, entry)).href);
  const arrays = engine.arrayOps ?? await import(pathToFileURL(resolve(targetRoot, 'src/utils/array-operations.ts')).href);
  return createScenarios(engine, arrays);
}
