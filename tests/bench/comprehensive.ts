import { compare, median, medianInterval, PROTOCOL, REQUIRED_SCENARIOS, type GateReport, type Status } from './protocol';
import { RESOURCE_POLICY, RUNTIMES, MEMORY_CASES, percentile, type Runtime, type MemorySnapshot, type Capabilities } from './resource-policy';
import type { timingPair, memoryPair, importPair } from './pair';

export type TimingPair = Awaited<ReturnType<typeof timingPair>>;
export type MemoryPair = Awaited<ReturnType<typeof memoryPair>>;
export interface ArtifactSizes { raw: number; gzip: number; brotli: number }
export interface RuntimeResults {
  timing: TimingPair[];
  memory: MemoryPair[];
  imports: Awaited<ReturnType<typeof importPair>>['imports'][];
  counterSelfTest: { base: CounterSelfTest; candidate: CounterSelfTest } | null;
}

export interface CounterSelfTest {
  before: MemorySnapshot; retained: MemorySnapshot; released: MemorySnapshot; capabilities: Capabilities;
}

export interface PerformanceReport {
  schemaVersion: 3;
  policy: typeof RESOURCE_POLICY;
  status: 'running' | 'complete';
  generatedAt: string;
  baseRef: string;
  baseCommit: string;
  candidateCommit: string;
  compiler: string;
  plannedTimingPairs: number;
  plannedMemoryPairs: number;
  runtimes: Record<Runtime, RuntimeResults>;
  artifacts: { base: Record<string, ArtifactSizes>; candidate: Record<string, ArtifactSizes> };
}

export interface Result {
  runtime: Runtime | 'portable';
  scenario: string;
  metric: string;
  unit: 'ms' | 'bytes';
  base: number;
  candidate: number;
  lowerExcess: number;
  upperExcess: number;
  status: Status;
}

const queryCases = REQUIRED_SCENARIOS.filter((name) => !/create|serialize|load|micro/.test(name));
const artifactCases = ['100k / JSON', '100k / binary', '10k nested / JSON', '10k nested / binary', 'browser / public ESM'];

function nonnegative(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`Invalid ${label}`);
}

function sameNames(actual: object, names: readonly string[], label: string) {
  if (!actual || JSON.stringify(Object.keys(actual).sort()) !== JSON.stringify([...names].sort())) throw new Error(`${label} roster mismatch`);
}

function ordered(order: string, index: number) {
  if (order !== (index % 2 ? 'candidate-first' : 'base-first')) throw new Error('Measurement order must alternate');
}

function validateCapabilities(value: Capabilities, runtime: Runtime) {
  const expected: Capabilities = runtime === 'bun'
    ? { cpu: 'process-user-system', memory: 'jsc-heap-inclusive-backing', allocations: null, naturalGc: null, peakRss: 'process-high-water', arrayBuffers: null }
    : runtime === 'node'
      ? { cpu: 'process-user-system', memory: 'v8-heap-plus-external', allocations: 'v8-sampling', naturalGc: 'node-performance-observer', peakRss: 'process-high-water', arrayBuffers: 'node-arraybuffers' }
      : { cpu: 'chromium-main-thread-task', memory: 'cdp-heap-plus-backing', allocations: 'v8-sampling', naturalGc: null, peakRss: null, arrayBuffers: null };
  if (JSON.stringify(value) !== JSON.stringify(expected)) throw new Error(`Missing or incorrect ${runtime} resource capabilities`);
}

function validateSnapshot(value: MemorySnapshot, capabilities: Capabilities) {
  for (const field of ['managedHeapBytes', 'backingBytes', 'liveBytes'] as const) nonnegative(value?.[field], field);
  if (value.liveBytes !== value.managedHeapBytes + value.backingBytes) throw new Error('Memory accounting disagrees or double-counts backing storage');
  for (const [field, supported] of [['rssBytes', capabilities.peakRss], ['peakRssBytes', capabilities.peakRss], ['arrayBufferBytes', capabilities.arrayBuffers]] as const) {
    if (supported) nonnegative(value[field], field);
    else if (value[field] !== null) throw new Error(`Unsupported ${field} must be null`);
  }
  if (value.peakRssBytes !== null && value.rssBytes !== null && value.peakRssBytes < value.rssBytes) throw new Error('Peak RSS below current RSS');
}

function result(runtime: Result['runtime'], scenario: string, metric: string, unit: Result['unit'], base: number[], candidate: number[], budget: { relative: number; absolute: number }): Result {
  const excess = base.map((value, index) => candidate[index] - value * (1 + budget.relative) - budget.absolute);
  const { lower, upper } = medianInterval(excess);
  return { runtime, scenario, metric, unit, base: median(base), candidate: median(candidate), lowerExcess: lower, upperExcess: upper,
    status: upper <= 0 ? 'pass' : lower > 0 ? 'regression' : 'inconclusive' };
}

export function validateTimingResources(pair: TimingPair, runtime: Runtime) {
  for (const side of ['base', 'candidate'] as const) {
    const detail = pair.details?.[side];
    validateCapabilities(detail?.capabilities, runtime);
    nonnegative(detail.clockResolutionMs, 'clock resolution');
    if (detail.clockResolutionMs === 0) throw new Error('Clock resolution must be positive');
    sameNames(detail.results, REQUIRED_SCENARIOS, 'CPU/profile workload');
    for (const name of REQUIRED_SCENARIOS) {
      const measurement = detail.results[name];
      if (!Number.isInteger(measurement.iterations) || measurement.iterations < 1 || measurement.cpuSamplesMs.length !== RESOURCE_POLICY.cpuSamples) throw new Error('Incomplete CPU samples');
      for (const value of measurement.cpuSamplesMs) {
        nonnegative(value, 'CPU timing'); if (value === 0) throw new Error('CPU clock did not advance');
      }
      if ((queryCases as readonly string[]).includes(name)) {
        const samples = measurement.latencySamplesMs;
        if (!Array.isArray(samples) || samples.length < 256 || samples.length > 1024) throw new Error('Incomplete individual latency samples');
        samples.forEach((value) => nonnegative(value, 'individual latency'));
      }
      else if (measurement.latencySamplesMs !== null) throw new Error('Unexpected individual latency workload');
      if (detail.capabilities.allocations) {
        nonnegative(measurement.sampledAllocatedBytes, 'sampled allocation');
        if (measurement.allocationIterations !== measurement.iterations) throw new Error('Allocation sample iteration mismatch');
      }
      else if (measurement.sampledAllocatedBytes !== null || measurement.allocationIterations !== null) throw new Error('Unsupported allocation metric must be null');
      if (detail.capabilities.naturalGc) {
        if (!Array.isArray(measurement.naturalGcPausesMs)) throw new Error('Missing GC observations');
        measurement.naturalGcPausesMs.forEach((value) => nonnegative(value, 'GC pause'));
      }
      else if (measurement.naturalGcPausesMs !== null) throw new Error('Unsupported GC observations must be null');
    }
  }
  for (const name of REQUIRED_SCENARIOS) if (pair.details.base.results[name].iterations !== pair.details.candidate.results[name].iterations) throw new Error('CPU batch iteration counts must match');
}

export function validateMemoryResources(pair: MemoryPair, runtime: Runtime, reference: Pick<TimingPair, 'base' | 'candidate'>) {
  for (const side of ['base', 'candidate'] as const) {
    sameNames(pair[side], MEMORY_CASES, 'Memory workload');
    for (const name of MEMORY_CASES) {
      const measurement = pair[side][name];
      const expected = reference[side]; const actual = measurement.provenance;
      if (actual.sourceHash !== expected.sourceHash || actual.harnessHash !== expected.harnessHash || JSON.stringify(actual.environment) !== JSON.stringify(expected.environment)
            || JSON.stringify(actual.protocol) !== JSON.stringify(PROTOCOL)) throw new Error('Memory provenance mismatch');
      validateCapabilities(actual.capabilities!, runtime);
      for (const phase of ['before', 'live', 'retained', 'disposed', 'released'] as const) validateSnapshot(measurement[phase], actual.capabilities!);
      const peaks = ['before', 'live', 'retained', 'disposed', 'released'].map((phase) => measurement[phase as keyof typeof measurement] as MemorySnapshot).map((value) => value.peakRssBytes);
      if (actual.capabilities!.peakRss && peaks.some((value, index) => index > 0 && value! < peaks[index - 1]!)) throw new Error('Peak RSS high-water mark decreased');
      if (measurement.forcedGcMs.length !== 4) throw new Error('Incomplete collection observations');
      measurement.forcedGcMs.forEach((value) => nonnegative(value, 'forced collection duration'));
    }
  }
}
export function comparePerformance(report: PerformanceReport): Result[] {
  if (report?.schemaVersion !== 3 || report.status !== 'complete') throw new Error('Incomplete comprehensive performance report');
  if (JSON.stringify(report.policy) !== JSON.stringify(RESOURCE_POLICY)) throw new Error('Resource policy mismatch');
  if (!Number.isInteger(report.plannedTimingPairs) || report.plannedTimingPairs < PROTOCOL.rounds || report.plannedTimingPairs > 99) throw new Error('Invalid timing pair plan');
  if (!Number.isInteger(report.plannedMemoryPairs) || report.plannedMemoryPairs < RESOURCE_POLICY.memoryPairs || report.plannedMemoryPairs > 99) throw new Error('Invalid memory pair plan');
  sameNames(report.runtimes, RUNTIMES, 'Runtime');
  const results: Result[] = [];
  let commonHarness: string | undefined;
  let commonBaseSource: string | undefined;
  let commonCandidateSource: string | undefined;
  for (const runtime of RUNTIMES) {
    const current = report.runtimes[runtime];
    if (current.timing.length !== report.plannedTimingPairs || current.memory.length !== report.plannedMemoryPairs || current.imports.length !== report.plannedTimingPairs) throw new Error(`Incomplete ${runtime} pairs`);
    if (!current.counterSelfTest?.base || !current.counterSelfTest.candidate) throw new Error(`Missing ${runtime} memory-counter self-test`);
    const gate: GateReport = { schemaVersion: 2, generatedAt: report.generatedAt, baseRef: report.baseRef,
      baseCommit: report.baseCommit, candidateCommit: report.candidateCommit, rounds: current.timing };
    for (const item of compare(gate)) {
      results.push(result(runtime, item.scenario, 'wall', 'ms', current.timing.map((pair) => pair.base.results[item.scenario].medianMs),
        current.timing.map((pair) => pair.candidate.results[item.scenario].medianMs), { relative: PROTOCOL.regressionBudget, absolute: 0 }));
    }
    const first = current.timing[0];
    if (!first.base.environment.runtime.startsWith(`${runtime} `)) throw new Error('Runtime name does not match measured engine');
    for (const side of ['base', 'candidate'] as const) {
      const probe = current.counterSelfTest[side];
      validateCapabilities(probe.capabilities, runtime);
      for (const phase of ['before', 'retained', 'released'] as const) validateSnapshot(probe[phase], probe.capabilities);
      if (probe.retained.liveBytes - probe.before.liveBytes < 15 * 1024 * 1024 || probe.released.liveBytes - probe.before.liveBytes > 4 * 1024 * 1024) throw new Error('Memory-counter self-test did not observe allocation and release');
    }
    commonHarness ??= first.base.harnessHash; commonBaseSource ??= first.base.sourceHash; commonCandidateSource ??= first.candidate.sourceHash;
    if (first.base.harnessHash !== commonHarness || first.base.sourceHash !== commonBaseSource || first.candidate.sourceHash !== commonCandidateSource) throw new Error('Source or harness mismatch between runtimes');
    for (const pair of current.timing) validateTimingResources(pair, runtime);
    for (const name of REQUIRED_SCENARIOS) {
      function cpu(side: 'base' | 'candidate') {
        return current.timing.map((pair) => median(pair.details[side].results[name].cpuSamplesMs)); 
      }
      results.push(result(runtime, name, 'cpu', 'ms', cpu('base'), cpu('candidate'), RESOURCE_POLICY.budgets.cpu));
      if ((queryCases as readonly string[]).includes(name)) {
        for (const [metric, fraction] of [['p95', 0.95], ['p99', 0.99]] as const) {
          function values(side: 'base' | 'candidate') {
            return current.timing.map((pair) => percentile(pair.details[side].results[name].latencySamplesMs!, fraction)); 
          }
          const resolution = Math.max(...current.timing.flatMap((pair) => [pair.details.base.clockResolutionMs, pair.details.candidate.clockResolutionMs]));
          results.push(result(runtime, name, metric, 'ms', values('base'), values('candidate'), {
            relative: RESOURCE_POLICY.budgets[metric].relative, absolute: Math.max(RESOURCE_POLICY.budgets[metric].absolute, 2 * resolution),
          }));
        }
      }
    }
    current.imports.forEach((pair, index) => {
      ordered(pair.order, index); nonnegative(pair.base, 'cold import'); nonnegative(pair.candidate, 'cold import');
      for (const side of ['base', 'candidate'] as const) {
        const samples = pair.samples?.[side];
        if (!Array.isArray(samples) || samples.length !== RESOURCE_POLICY.coldImportSamples) throw new Error('Incomplete fresh-import samples');
        samples.forEach((value) => nonnegative(value, 'fresh-import timing'));
        if (pair[side] !== median(samples)) throw new Error('Import median disagrees with samples');
      }
    });
    results.push(result(runtime, 'fresh runtime / public module import', 'coldImport', 'ms', current.imports.map((pair) => pair.base), current.imports.map((pair) => pair.candidate), RESOURCE_POLICY.budgets.coldImport));
    for (const [index, pair] of current.memory.entries()) {
      ordered(pair.order, index);
      validateMemoryResources(pair, runtime, first);
    }
    for (const name of MEMORY_CASES) {
      for (const phase of ['retained', 'disposed', 'released'] as const) {
        function values(side: 'base' | 'candidate') {
          return current.memory.map((pair) => Math.max(0, pair[side][name][phase].liveBytes - pair[side][name].before.liveBytes)); 
        }
        results.push(result(runtime, name, phase === 'retained' ? 'retained' : `cleanup-${phase}`, 'bytes', values('base'), values('candidate'), RESOURCE_POLICY.budgets[phase === 'retained' ? 'retained' : 'cleanup']));
      }
      if (runtime !== 'chromium') {
        function values(side: 'base' | 'candidate') {
          return current.memory.map((pair) => pair[side][name].released.peakRssBytes!); 
        }
        results.push(result(runtime, name, 'peakRss', 'bytes', values('base'), values('candidate'), RESOURCE_POLICY.budgets.peakRss));
      }
    }
  }
  for (const side of ['base', 'candidate'] as const) {
    sameNames(report.artifacts[side], artifactCases, 'Artifact');
    for (const value of Object.values(report.artifacts[side])) for (const metric of ['raw', 'gzip', 'brotli'] as const) {
      nonnegative(value[metric], 'artifact bytes'); if (value[metric] === 0) throw new Error('Empty artifact');
    }
  }
  for (const name of artifactCases) for (const metric of ['raw', 'gzip', 'brotli'] as const) {
    results.push(result('portable', name, `bytes-${metric}`, 'bytes', [report.artifacts.base[name][metric]], [report.artifacts.candidate[name][metric]], RESOURCE_POLICY.budgets.bytes));
  }
  return results;
}
