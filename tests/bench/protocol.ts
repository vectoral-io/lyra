import { cpus, platform, arch } from 'node:os';
import { PROTOCOL, REQUIRED_SCENARIOS } from './policy';

export { PROTOCOL, REQUIRED_SCENARIOS } from './policy';

export interface Measurement {
  samplesMs: number[];
  iterationsPerSample: number;
  medianMs: number;
  p95BatchMeanMs: number;
}

export interface BenchmarkRun {
  protocol: typeof PROTOCOL;
  harnessHash: string;
  sourceHash: string;
  environment: ReturnType<typeof environment>;
  results: Record<string, Measurement>;
}

export type Status = 'pass' | 'regression' | 'inconclusive';

/**
 * The single rule for what fails a gate: a demonstrated regression, meaning the
 * whole 95% interval is over budget. Inconclusive checks are reported but do not
 * block, because with hundreds of checks noise leaves some on unchanged code.
 */
export function blocks(result: { status: Status }): boolean {
  return result.status === 'regression';
}

/** One-line verdict that always names inconclusive checks, so a pass never hides them. */
export function verdict(results: readonly { status: Status }[]): string {
  function count(status: Status) {
    return results.filter((result) => result.status === status).length;
  }
  return `${results.some(blocks) ? 'FAIL' : 'PASS'}: ${count('pass')} pass, ${count('regression')} regressed, ${count('inconclusive')} inconclusive, of ${results.length} checks`;
}

export interface Comparison {
  scenario: string;
  ratio: number;
  lower: number;
  upper: number;
  status: Status;
}

export interface GateReport {
  schemaVersion: 2;
  generatedAt: string;
  baseRef: string;
  baseCommit: string;
  candidateCommit: string;
  rounds: { base: BenchmarkRun; candidate: BenchmarkRun; order: 'base-first' | 'candidate-first' }[];
}

export function environment() {
  return { runtime: typeof Bun !== 'undefined' ? `bun ${Bun.version}` : `node ${process.version}`, platform: platform(), arch: arch(), cpu: cpus()[0]?.model ?? 'unknown' };
}

export function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function requirePositive(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`Invalid ${label}`);
}

export function validateRun(run: BenchmarkRun): void {
  if (!run || JSON.stringify(run.protocol) !== JSON.stringify(PROTOCOL)) throw new Error('Benchmark protocol mismatch');
  if (!run.harnessHash || !run.sourceHash || !run.environment?.runtime) throw new Error('Missing provenance');
  if (!run.results || Object.keys(run.results).length === 0) throw new Error('No scenarios measured');
  if (JSON.stringify(Object.keys(run.results).sort()) !== JSON.stringify([...REQUIRED_SCENARIOS].sort())) throw new Error('Required scenario set mismatch');
  for (const [name, result] of Object.entries(run.results)) {
    if (!Array.isArray(result.samplesMs) || result.samplesMs.length !== PROTOCOL.samples) throw new Error(`Incomplete samples: ${name}`);
    result.samplesMs.forEach((value) => requirePositive(value, `sample: ${name}`));
    requirePositive(result.iterationsPerSample, `iterations: ${name}`);
    if (!Number.isInteger(result.iterationsPerSample)) throw new Error(`Invalid iterations: ${name}`);
    requirePositive(result.medianMs, `median: ${name}`);
    requirePositive(result.p95BatchMeanMs, `p95: ${name}`);
    if (result.medianMs !== median(result.samplesMs)) throw new Error(`Median disagrees with samples: ${name}`);
    const sorted = [...result.samplesMs].sort((left, right) => left - right);
    if (result.p95BatchMeanMs !== sorted[Math.ceil(sorted.length * 0.95) - 1]) throw new Error(`Percentile disagrees with samples: ${name}`);
  }
}

// Distribution-free confidence interval for the population median of paired
// ratios, using exact binomial tails (at least 95% two-sided coverage).
// No normality assumption, bootstrap randomness, or mislabeled latency p99.
export function medianInterval(ratios: number[]): { lower: number; upper: number } {
  const sorted = [...ratios].sort((left, right) => left - right);
  const count = sorted.length;
  let probability = 2 ** -count;
  let cumulative = probability;
  let rank = 0;
  for (let index = 1; index < count / 2; index++) {
    probability *= (count - index + 1) / index;
    if (cumulative + probability > 0.025) break;
    cumulative += probability;
    rank = index;
  }
  return { lower: sorted[rank], upper: sorted[count - rank - 1] };
}

export function compare(report: GateReport, minimumRounds: number = PROTOCOL.rounds): Comparison[] {
  if (report?.schemaVersion !== 2 || !Array.isArray(report.rounds) || report.rounds.length < minimumRounds) throw new Error('Incomplete paired benchmark report');
  const first = report.rounds[0];
  validateRun(first.base);
  const names = Object.keys(first.base.results).sort();
  for (const [index, pair] of report.rounds.entries()) {
    if (pair.order !== (index % 2 ? 'candidate-first' : 'base-first')) throw new Error('Measurement order must alternate');
    for (const [side, run] of [['base', pair.base], ['candidate', pair.candidate]] as const) {
      validateRun(run);
      if (JSON.stringify(Object.keys(run.results).sort()) !== JSON.stringify(names)) throw new Error('Scenario set mismatch');
      if (run.harnessHash !== first.base.harnessHash) throw new Error('Harness mismatch');
      if (JSON.stringify(run.environment) !== JSON.stringify(first.base.environment)) throw new Error('Runtime or machine mismatch');
      if (run.sourceHash !== first[side].sourceHash) throw new Error(`Source changed during measurement: ${side}`);
    }
  }
  return names.map((scenario) => {
    const ratios = report.rounds.map(({ base, candidate }) => candidate.results[scenario].medianMs / base.results[scenario].medianMs);
    const { lower, upper } = medianInterval(ratios);
    const threshold = 1 + PROTOCOL.regressionBudget;
    return { scenario, ratio: median(ratios), lower, upper, status: upper <= threshold ? 'pass' : lower > threshold ? 'regression' : 'inconclusive' };
  });
}
