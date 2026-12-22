import { client, type Client, type ClientOptions } from './clients';
import { PROTOCOL, validateRun, median, type BenchmarkRun } from './protocol';
import { RESOURCE_POLICY, MEMORY_CASES, type Capabilities, type DetailMeasurement, type MemoryMeasurement, type MemorySnapshot } from './resource-policy';

type Side = 'base' | 'candidate';
type Order = 'base-first' | 'candidate-first';

export interface DetailedRun {
  capabilities: Capabilities;
  clockResolutionMs: number;
  results: Record<string, DetailMeasurement>;
}

export async function detailedPair(workers: Record<'base' | 'candidate', Client>, sides: readonly ('base' | 'candidate')[]) {
  const details = {} as Record<'base' | 'candidate', DetailedRun>;
  for (const side of sides) details[side] = { capabilities: await workers[side].request('capabilities') as Capabilities,
    clockResolutionMs: await workers[side].request('clockResolution') as number, results: {} };
  const ready = await workers.base.ready;
  const names = Object.keys(ready.results);
  const queryNames = new Set<string>();
  for (const name of names) {
    let iterations = 1;
    let query = false;
    for (const side of sides) {
      const prepared = await workers[side].request('prepareDetails', name) as { iterations: number; query: boolean };
      iterations = Math.max(iterations, prepared.iterations); query = prepared.query;
    }
    // Both revisions get the SAME count: RPC/CPU-counter overhead must not be
    // divided by different independently calibrated iteration counts.
    while (true) {
      let minimum = Infinity;
      for (const side of sides) {
        const sample = await workers[side].request('batch', undefined, iterations) as { elapsedMs: number };
        minimum = Math.min(minimum, sample.elapsedMs);
      }
      if (minimum >= RESOURCE_POLICY.cpuBatchMs) break;
      iterations *= 2;
      if (iterations > 4_000_000) throw new Error(`Cannot calibrate CPU workload: ${name}`);
    }
    for (const side of sides) details[side].results[name] = { iterations, cpuSamplesMs: [], latencySamplesMs: null,
      sampledAllocatedBytes: null, allocationIterations: null, naturalGcPausesMs: null };
    for (let index = 0; index < RESOURCE_POLICY.cpuSamples; index++) for (const side of sides) {
      const value = await workers[side].request('cpu', undefined, iterations) as { cpuMs: number; iterations: number };
      details[side].results[name].cpuSamplesMs.push(value.cpuMs / value.iterations);
    }
    if (query) queryNames.add(name);
    for (const side of sides) await workers[side].request('verify');
  }
  // Heap sampling can change V8's allocation paths and optimization state.
  // Finish EVERY CPU and individual-latency measurement before enabling it.
  for (const name of queryNames) {
    for (const side of sides) await workers[side].request('prepareDetails', name);
    for (const side of sides) {
      details[side].results[name].latencySamplesMs = await workers[side].request('latency') as number[];
      await workers[side].request('verify');
    }
  }
  for (const name of names) {
    for (const side of sides) await workers[side].request('prepareDetails', name);
    for (const side of sides) {
      const result = details[side].results[name];
      const allocations = await workers[side].request('allocations', undefined, result.iterations) as { bytes: number; iterations: number } | null;
      result.sampledAllocatedBytes = allocations?.bytes ?? null; result.allocationIterations = allocations?.iterations ?? null;
      result.naturalGcPausesMs = await workers[side].request('gc', undefined, result.iterations) as number[] | null;
      await workers[side].request('verify');
    }
  }
  return details;
}

/** Uninstrumented wall time for every workload, alternating strictly between revisions. */
async function measureWall(workers: Record<Side, Client>, sides: readonly Side[], names: string[]) {
  for (const name of names) {
    for (const side of sides) await workers[side].request('prepare', name);
    for (const side of sides) await workers[side].request('prime');
    for (let sample = 0; sample < PROTOCOL.samples; sample++) {
      for (const side of sides) await workers[side].request('sample');
    }
    for (const side of sides) await workers[side].request('finish');
  }
  const base = structuredClone(await workers.base.request('complete')) as BenchmarkRun;
  const candidate = structuredClone(await workers.candidate.request('complete')) as BenchmarkRun;
  validateRun(base); validateRun(candidate);
  return { base, candidate };
}

/** Open one fresh worker per revision, confirm they are comparable, and always close both. */
async function withWorkers<T>(baseOptions: ClientOptions, candidateOptions: ClientOptions, order: Order,
  measure: (workers: Record<Side, Client>, sides: readonly Side[], names: string[]) => Promise<T>, open = client): Promise<T> {
  const baseWorker = await open(baseOptions);
  let candidateWorker: Client | undefined;
  try {
    candidateWorker = await open(candidateOptions);
    const workers = { base: baseWorker, candidate: candidateWorker };
    const ready = await Promise.all([workers.base.ready, workers.candidate.ready]);
    if (JSON.stringify(ready[0]) !== JSON.stringify({ ...ready[1], sourceHash: ready[0].sourceHash })) throw new Error('Worker environment or harness mismatch');
    const sides = order === 'base-first' ? ['base', 'candidate'] as const : ['candidate', 'base'] as const;
    return await measure(workers, sides, Object.keys(ready[0].results));
  }
  finally {
    // Settle both so one failed close neither strands the other worker nor hides a measurement error.
    await Promise.allSettled([baseWorker.close(), candidateWorker?.close()]);
  }
}

/** Wall time only: the evidence for the per-change gate. */
export async function wallPair(baseOptions: ClientOptions, candidateOptions: ClientOptions, order: Order, open = client) {
  return withWorkers(baseOptions, candidateOptions, order, async(workers, sides, names) => ({ ...await measureWall(workers, sides, names), order }), open);
}

/** Wall time plus CPU, tail latency, and profiling: the evidence for the full gate. */
export async function timingPair(baseOptions: ClientOptions, candidateOptions: ClientOptions, order: Order) {
  return withWorkers(baseOptions, candidateOptions, order, async(workers, sides, names) => {
    const wall = await measureWall(workers, sides, names);
    // Profilers are activated only AFTER every uninstrumented timing finishes.
    return { ...wall, order, details: await detailedPair(workers, sides) };
  });
}

export async function memoryRun(options: ClientOptions): Promise<MemoryMeasurement & { provenance: Awaited<Client['ready']> }> {
  const worker = await client(options);
  try {
    const provenance = await worker.ready;
    const before = await worker.request('memoryBefore') as { snapshot: MemorySnapshot; gcMs: number };
    const live = await worker.request('memoryOperate') as MemorySnapshot;
    const retained = await worker.request('memoryRetained') as typeof before;
    const disposed = await worker.request('memoryDispose') as typeof before;
    const released = await worker.request('memoryRelease') as typeof before;
    return { provenance, before: before.snapshot, live, retained: retained.snapshot,
      disposed: disposed.snapshot, released: released.snapshot,
      forcedGcMs: [before.gcMs, retained.gcMs, disposed.gcMs, released.gcMs] };
  }
  finally {
    await worker.close(); 
  }
}

export async function memoryPair(options: (side: 'base' | 'candidate', name: string) => ClientOptions, order: 'base-first' | 'candidate-first') {
  const base: Record<string, Awaited<ReturnType<typeof memoryRun>>> = {};
  const candidate: typeof base = {};
  const results = { base, candidate };
  const sides = order === 'base-first' ? ['base', 'candidate'] as const : ['candidate', 'base'] as const;
  for (const name of MEMORY_CASES) for (const side of sides) {
    process.stderr.write(`  ${side}: ${name}\n`);
    results[side][name] = await memoryRun(options(side, name));
  }
  return { base, candidate, order };
}

export async function importPair(baseOptions: ClientOptions, candidateOptions: ClientOptions, order: 'base-first' | 'candidate-first', selfTest: boolean, open = client) {
  const samples = { base: [] as number[], candidate: [] as number[] };
  const probes = {} as Record<'base' | 'candidate', import('./comprehensive').CounterSelfTest>;
  const sides = order === 'base-first' ? ['base', 'candidate'] as const : ['candidate', 'base'] as const;
  for (let index = 0; index < RESOURCE_POLICY.coldImportSamples; index++) for (const side of sides) {
    const worker = await open(side === 'base' ? baseOptions : candidateOptions);
    try {
      await worker.ready;
      samples[side].push(await worker.request('coldImport') as number);
      if (selfTest && index === 0) probes[side] = await worker.request('selfTest') as typeof probes[typeof side];
    }
    finally {
      await worker.close(); 
    }
  }
  return { imports: { base: median(samples.base), candidate: median(samples.candidate), samples, order }, probes };
}
