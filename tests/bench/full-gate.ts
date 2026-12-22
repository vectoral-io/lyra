import { mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepare } from './prepare';
import { timingPair, memoryPair, importPair } from './pair';
import { artifacts } from './artifacts';
import { PROTOCOL, blocks, verdict } from './protocol';
import { RUNTIMES, RESOURCE_POLICY } from './resource-policy';
import { comparePerformance, validateMemoryResources, validateTimingResources, type PerformanceReport, type RuntimeResults } from './comprehensive';
import { renderPerformanceReport } from './report';

const root = fileURLToPath(new URL('../..', import.meta.url));
const baseRef = process.env.BENCH_BASE_REF ?? 'HEAD';
const rounds = Number(process.env.BENCH_ROUNDS ?? PROTOCOL.rounds);
const memoryRounds = Number(process.env.BENCH_MEMORY_ROUNDS ?? RESOURCE_POLICY.memoryPairs);
for (const [value, minimum] of [[rounds, PROTOCOL.rounds], [memoryRounds, RESOURCE_POLICY.memoryPairs]]) {
  if (!Number.isInteger(value) || value < minimum || value > 99) throw new Error(`Pair count must be ${minimum}..99`);
}
if (process.env.BENCH_FILTER || process.env.BENCH_RUNTIME) throw new Error('Required performance gates cannot filter workloads or runtimes');
const directory = resolve(root, '.benchmarks'); mkdirSync(directory, { recursive: true });
// Work in progress stays separate so an interrupted run never costs the last complete report.
const path = join(directory, 'comparison.json'); const partialPath = join(directory, 'comparison.partial.json');
const extend = process.env.BENCH_EXTEND === '1';
const existing = extend && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as PerformanceReport : undefined;
if (extend && !existing) throw new Error('No previous comprehensive evidence to extend');
const prepared = await prepare(root, baseRef);
try {
  function empty(): RuntimeResults {
    return { timing: [], memory: [], imports: [], counterSelfTest: null }; 
  }
  const report: PerformanceReport = existing ?? { schemaVersion: 3, policy: RESOURCE_POLICY, status: 'running',
    generatedAt: new Date().toISOString(), baseRef, baseCommit: prepared.baseCommit, candidateCommit: prepared.candidateCommit,
    compiler: `bun ${Bun.version}`, plannedTimingPairs: rounds, plannedMemoryPairs: memoryRounds,
    runtimes: { bun: empty(), node: empty(), chromium: empty() },
    artifacts: { base: {}, candidate: {} } };
  if (existing) {
    comparePerformance(existing); // Existing evidence must be complete and internally valid.
    if (existing.baseCommit !== prepared.baseCommit || existing.candidateCommit !== prepared.candidateCommit || existing.compiler !== `bun ${Bun.version}`
      || RUNTIMES.some((runtime) => existing.runtimes[runtime].timing[0].candidate.sourceHash !== prepared.sourceHash
        || existing.runtimes[runtime].timing[0].base.harnessHash !== prepared.harnessHash)) throw new Error('Cannot extend changed source, compiler, or harness');
    if (rounds < existing.plannedTimingPairs || memoryRounds < existing.plannedMemoryPairs || (rounds === existing.plannedTimingPairs && memoryRounds === existing.plannedMemoryPairs)) throw new Error('Extension must increase a fixed pair plan');
    report.plannedTimingPairs = rounds; report.plannedMemoryPairs = memoryRounds; report.status = 'running';
  }
  function save() {
    writeFileSync(partialPath, JSON.stringify(report, null, 2)); 
  }
  save();
  if (!existing) for (const side of ['base', 'candidate'] as const) report.artifacts[side] = await artifacts(prepared[side], prepared.libraryBytes(side));
  for (const runtime of RUNTIMES) {
    const current = report.runtimes[runtime];
    for (let index = current.timing.length; index < rounds; index++) {
      const order = index % 2 ? 'candidate-first' : 'base-first';
      process.stderr.write(`${runtime}: timing/profile pair ${index + 1}/${rounds}, ${order}\n`);
      const { imports, probes } = await importPair(prepared.options(runtime, 'base', 'probe'), prepared.options(runtime, 'candidate', 'probe'), order, index === 0);
      current.imports.push(imports);
      if (index === 0) current.counterSelfTest = probes;
      current.timing.push(await timingPair(prepared.options(runtime, 'base'), prepared.options(runtime, 'candidate'), order));
      prepared.assertUnchanged(); save();
      validateTimingResources(current.timing.at(-1)!, runtime);
    }
    for (let index = current.memory.length; index < memoryRounds; index++) {
      const order = index % 2 ? 'candidate-first' : 'base-first';
      process.stderr.write(`${runtime}: memory pair ${index + 1}/${memoryRounds}, ${order}\n`);
      const pair = await memoryPair((side, name) => prepared.options(runtime, side, 'memory', name), order);
      current.memory.push(pair);
      prepared.assertUnchanged(); save();
      validateMemoryResources(pair, runtime, current.timing[0]);
    }
  }
  prepared.assertUnchanged(); report.status = 'complete'; save();
  const summary = renderPerformanceReport(report); // Throws on invalid evidence, before anything is replaced.
  renameSync(partialPath, path);
  writeFileSync(join(directory, 'comparison.md'), summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  const results = comparePerformance(report);
  process.stdout.write(`${verdict(results)}, across Bun, Node, and Chromium.\n`);
  for (const item of results) if (item.status !== 'pass') process.stdout.write(`${item.runtime} / ${item.scenario} / ${item.metric}: ${item.status}\n`);
  if (results.some(blocks)) process.exitCode = 1;
}
finally {
  prepared.close(); 
}
