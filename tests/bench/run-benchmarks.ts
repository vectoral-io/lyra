// Fast informational Bun profile. The required gates are tests/bench/gate.ts and full-gate.ts.
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getScenarios } from './scenarios';
import { controller } from './worker-core';
import { treeHash, harnessHash } from './provenance';
import { PROTOCOL, environment, type BenchmarkRun } from './protocol';

const root = fileURLToPath(new URL('../..', import.meta.url));
const target = resolve(process.env.BENCH_TARGET_ROOT ?? root);
const output = resolve(process.env.BENCH_OUT ?? '.benchmarks/latest.json');
const filter = process.env.BENCH_FILTER ? new RegExp(process.env.BENCH_FILTER, 'i') : undefined;
const scenarios = (await getScenarios(target)).filter((scenario) => !filter || filter.test(scenario.name));
if (!scenarios.length) throw new Error('No matching workloads');
const sourceHash = treeHash(resolve(target, 'src'));
const worker = controller(scenarios, { protocol: PROTOCOL, harnessHash: harnessHash(root), sourceHash, environment: environment() });
for (const scenario of scenarios) {
  await worker.request('prepare', scenario.name);
  await worker.request('prime');
  for (let sample = 0; sample < PROTOCOL.samples; sample++) await worker.request('sample');
  await worker.request('finish');
}
if (treeHash(resolve(target, 'src')) !== sourceHash) throw new Error('Source changed while profiling');
const report = await worker.request('complete') as BenchmarkRun;
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(report, null, 2));
process.stdout.write(`Informational Bun profile: ${scenarios.length} workloads. Use bench:gate to compare revisions, or bench:full for all runtimes and resources.\n`);
