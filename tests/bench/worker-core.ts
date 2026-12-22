import { PROTOCOL } from './policy';
import type { Scenario } from './workloads';
import type { Measurement, BenchmarkRun } from './protocol';

function median(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

export function measurement(samplesMs: number[], iterationsPerSample: number): Measurement {
  const sorted = [...samplesMs].sort((left, right) => left - right);
  return { samplesMs, iterationsPerSample, medianMs: median(samplesMs), p95BatchMeanMs: sorted[Math.ceil(sorted.length * 0.95) - 1] };
}

export function controller(scenarios: Scenario[], provenance: Omit<BenchmarkRun, 'results'>) {
  const report: BenchmarkRun = { ...provenance, results: {} };
  let active: Scenario | undefined;
  let iterations = 0;
  let samples: number[] = [];
  let sink: unknown;
  async function batch(count: number) {
    if (!active) throw new Error('No active workload');
    const start = performance.now();
    if (active.async) for (let index = 0; index < count; index++) sink = await active.run();
    else for (let index = 0; index < count; index++) sink = active.run();
    return performance.now() - start;
  }
  return {
    async request(command: string, name?: string, count?: number): Promise<unknown> {
      if (command === 'ready') return { ...report, results: Object.fromEntries(scenarios.map(({ name }) => [name, null])) };
      if (command === 'prepare' || command === 'prepareDetails') {
        active = scenarios.find((scenario) => scenario.name === name);
        if (!active) throw new Error(`Unknown workload: ${name}`);
        active.verify(await active.run());
        const start = performance.now();
        iterations = 1;
        while (true) {
          const elapsed = await batch(iterations);
          const warmup = command === 'prepareDetails' ? 50 : active.warmupMs ?? PROTOCOL.warmupMs;
          if (elapsed >= PROTOCOL.batchMs && performance.now() - start >= warmup) break;
          if (elapsed < PROTOCOL.batchMs) iterations = Math.min(1_000_000, iterations * 2);
          if (performance.now() - start > 10_000) throw new Error(`Cannot calibrate ${name}`);
        }
        samples = [];
        return { iterations, query: Boolean(active.query) };
      }
      if (command === 'prime') {
        await batch(iterations); return null; 
      }
      if (command === 'sample') {
        samples.push(await batch(iterations) / iterations); return null; 
      }
      if (command === 'batch') return { elapsedMs: await batch(count ?? iterations), iterations: count ?? iterations };
      if (command === 'latency') {
        if (!active?.query) return null;
        const durations: number[] = [];
        const start = performance.now();
        do {
          const began = performance.now();
          sink = active.run();
          durations.push(performance.now() - began);
        } while (durations.length < (count ?? 1024) && (durations.length < 256 || performance.now() - start < 1000));
        active.verify(sink);
        return durations;
      }
      if (command === 'finish' && active) {
        active.verify(sink);
        report.results[active.name] = measurement(samples, iterations);
        sink = undefined;
        active = undefined;
        return null;
      }
      if (command === 'verify' && active) {
        active.verify(sink); sink = undefined; active = undefined; return null; 
      }
      if (command === 'complete') return report;
      if (command === 'clockResolution') {
        let resolution = Infinity;
        let previous = performance.now();
        for (let index = 0; index < 100_000; index++) {
          const current = performance.now();
          if (current > previous) resolution = Math.min(resolution, current - previous);
          previous = current;
        }
        if (!Number.isFinite(resolution)) throw new Error('Clock did not advance');
        return resolution;
      }
      if (command === 'clear') {
        sink = undefined; active = undefined; return null; 
      }
      throw new Error(`Invalid worker command: ${command}`);
    },
  };
}
