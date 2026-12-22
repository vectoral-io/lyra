// The gate for every change: wall time for all workloads in one runtime.
// CPU, memory, tails, imports, sizes, and the other runtimes are in full-gate.ts.
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wallPair } from './pair';
import { CHANGE_GATE } from './policy';
import { prepare } from './prepare';
import { blocks, compare, type GateReport } from './protocol';
import { renderGateReport } from './report';

const root = fileURLToPath(new URL('../..', import.meta.url));
const baseRef = process.env.BENCH_BASE_REF ?? 'HEAD';
const rounds = Number(process.env.BENCH_ROUNDS ?? CHANGE_GATE.rounds);
if (!Number.isInteger(rounds) || rounds < CHANGE_GATE.rounds || rounds > 99) throw new Error(`Pair count must be ${CHANGE_GATE.rounds}..99`);
if (process.env.BENCH_EXTEND) throw new Error('Only the full gate can be extended: use bench:full');
if (process.env.BENCH_FILTER || process.env.BENCH_RUNTIME) throw new Error('Required performance gates cannot filter workloads or runtimes');
const directory = resolve(root, '.benchmarks'); mkdirSync(directory, { recursive: true });
const path = join(directory, 'gate.json'); const summaryPath = join(directory, 'gate.md');
for (const stale of [path, summaryPath]) rmSync(stale, { force: true });
const prepared = await prepare(root, baseRef);
try {
  const report: GateReport = { schemaVersion: 2, generatedAt: new Date().toISOString(), baseRef,
    baseCommit: prepared.baseCommit, candidateCommit: prepared.candidateCommit, rounds: [] };
  for (let index = 0; index < rounds; index++) {
    const order = index % 2 ? 'candidate-first' : 'base-first';
    process.stderr.write(`${CHANGE_GATE.runtime}: wall pair ${index + 1}/${rounds}, ${order}\n`);
    report.rounds.push(await wallPair(prepared.options(CHANGE_GATE.runtime, 'base'), prepared.options(CHANGE_GATE.runtime, 'candidate'), order));
    prepared.assertUnchanged();
    writeFileSync(path, JSON.stringify(report, null, 2));
  }
  const summary = renderGateReport(report, rounds);
  writeFileSync(summaryPath, summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  process.stdout.write(summary);
  if (compare(report, rounds).some(blocks)) process.exitCode = 1;
}
finally {
  prepared.close();
}
