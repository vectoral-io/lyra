import { PROTOCOL, REQUIRED_SCENARIOS, type BenchmarkRun } from '../bench/protocol';
import { RESOURCE_POLICY, RUNTIMES, MEMORY_CASES, type Runtime, type Capabilities, type MemorySnapshot } from '../bench/resource-policy';
import type { PerformanceReport, RuntimeResults } from '../bench/comprehensive';

export function testCapabilities(runtime: Runtime): Capabilities {
  return { cpu: runtime === 'chromium' ? 'chromium-main-thread-task' : 'process-user-system',
    memory: runtime === 'bun' ? 'jsc-heap-inclusive-backing' : runtime === 'node' ? 'v8-heap-plus-external' : 'cdp-heap-plus-backing',
    allocations: runtime === 'bun' ? null : 'v8-sampling', naturalGc: runtime === 'node' ? 'node-performance-observer' : null,
    peakRss: runtime === 'chromium' ? null : 'process-high-water', arrayBuffers: runtime === 'node' ? 'node-arraybuffers' : null };
}

function snapshot(runtime: Runtime, liveBytes = 20_000_000, backingBytes = 4_000_000): MemorySnapshot {
  return { managedHeapBytes: liveBytes - backingBytes, backingBytes, liveBytes,
    rssBytes: runtime === 'chromium' ? null : 100_000_000, peakRssBytes: runtime === 'chromium' ? null : 110_000_000,
    arrayBufferBytes: runtime === 'node' ? backingBytes : null };
}

function runtimeResults(runtime: Runtime, legacy?: { base: BenchmarkRun; candidate: BenchmarkRun; order: 'base-first' | 'candidate-first' }[]): RuntimeResults {
  const capabilities = testCapabilities(runtime);
  function run(side: 'base' | 'candidate'): BenchmarkRun {
    return { protocol: PROTOCOL, harnessHash: 'harness', sourceHash: side,
      environment: { runtime: `${runtime} test`, cpu: 'test', arch: 'arm64', platform: 'darwin' },
      results: Object.fromEntries(REQUIRED_SCENARIOS.map((name) => [name, {
        samplesMs: Array(PROTOCOL.samples).fill(1), medianMs: 1, p95BatchMeanMs: 1, iterationsPerSample: 100,
      }])) };
  }
  function details() {
    return { capabilities, clockResolutionMs: 0.0001,
      results: Object.fromEntries(REQUIRED_SCENARIOS.map((name) => [name, {
        iterations: 100, cpuSamplesMs: Array(RESOURCE_POLICY.cpuSamples).fill(1),
        latencySamplesMs: /create|serialize|load|micro/.test(name) ? null : Array(256).fill(1),
        sampledAllocatedBytes: runtime === 'bun' ? null : 4096, allocationIterations: runtime === 'bun' ? null : 100,
        naturalGcPausesMs: runtime === 'node' ? [0.1] : null,
      }])) };
  }
  const timing = Array.from({ length: PROTOCOL.rounds }, (_unused, index) => {
    const base = run('base'); const candidate = run('candidate');
    if (legacy) {
      base.results = structuredClone(legacy[index].base.results); candidate.results = structuredClone(legacy[index].candidate.results); 
    }
    return { base, candidate, order: index % 2 ? 'candidate-first' as const : 'base-first' as const,
      details: { base: details(), candidate: details() } };
  });
  function memory(side: 'base' | 'candidate') {
    return Object.fromEntries(MEMORY_CASES.map((name) => [name, { provenance: { ...run(side), capabilities },
      before: snapshot(runtime), live: snapshot(runtime, 30_000_000), retained: snapshot(runtime, 28_000_000),
      disposed: snapshot(runtime, 20_010_000), released: snapshot(runtime, 20_000_000), forcedGcMs: [1, 1, 1, 1] }]));
  }
  function probe() {
    return { capabilities, before: snapshot(runtime), retained: snapshot(runtime, 36_777_216, 20_777_216), released: snapshot(runtime) }; 
  }
  return { timing, memory: Array.from({ length: RESOURCE_POLICY.memoryPairs }, (_unused, index) => ({ base: memory('base'), candidate: memory('candidate'), order: index % 2 ? 'candidate-first' : 'base-first' })),
    imports: Array.from({ length: PROTOCOL.rounds }, (_unused, index) => ({ base: 1, candidate: 1, samples: { base: Array(RESOURCE_POLICY.coldImportSamples).fill(1), candidate: Array(RESOURCE_POLICY.coldImportSamples).fill(1) }, order: index % 2 ? 'candidate-first' : 'base-first' })),
    counterSelfTest: { base: probe(), candidate: probe() } };
}

export function performanceReport(legacy?: Parameters<typeof runtimeResults>[1]): PerformanceReport {
  const artifacts = Object.fromEntries(['100k / JSON', '100k / binary', '10k nested / JSON', '10k nested / binary', 'browser / public ESM'].map((name) => [name, { raw: 1_000_000, gzip: 100_000, brotli: 90_000 }]));
  return { schemaVersion: 3, policy: RESOURCE_POLICY, status: 'complete', generatedAt: '2026-10-13', baseRef: 'HEAD', baseCommit: 'base', candidateCommit: 'head', compiler: 'bun test',
    plannedTimingPairs: PROTOCOL.rounds, plannedMemoryPairs: RESOURCE_POLICY.memoryPairs,
    runtimes: Object.fromEntries(RUNTIMES.map((runtime) => [runtime, runtimeResults(runtime, legacy)])) as unknown as PerformanceReport['runtimes'],
    artifacts: { base: structuredClone(artifacts), candidate: structuredClone(artifacts) } };
}
