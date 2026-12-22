export const RUNTIMES = ['bun', 'node', 'chromium'] as const;
export type Runtime = typeof RUNTIMES[number];

export const RESOURCE_POLICY = {
  version: 3,
  coldImportSamples: 9,
  memoryPairs: 9,
  cpuSamples: 9,
  cpuBatchMs: 20,
  allocationIntervalBytes: 16_384,
  lifecycleCycles: 8,
  budgets: {
    cpu: { relative: 0.05, absolute: 0.0001 },
    p95: { relative: 0.20, absolute: 0.001 },
    p99: { relative: 0.25, absolute: 0.001 },
    retained: { relative: 0.05, absolute: 256 * 1024 },
    cleanup: { relative: 0.05, absolute: 256 * 1024 },
    peakRss: { relative: 0.05, absolute: 8 * 1024 * 1024 },
    bytes: { relative: 0.05, absolute: 128 },
    coldImport: { relative: 0.05, absolute: 5 },
  },
} as const;

export const MEMORY_CASES = [
  '100k / create and dispose',
  '100k / JSON load and dispose',
  '100k / binary load and dispose',
  '100k / first row facet query',
  '100k / first binary facet query',
  '100k / repeated combined queries',
  '100k / binary load-query-dispose cycles',
  '10k nested / binary load and materialize',
] as const;

export interface MemorySnapshot {
  managedHeapBytes: number;
  backingBytes: number;
  liveBytes: number;
  rssBytes: number | null;
  peakRssBytes: number | null;
  arrayBufferBytes: number | null;
}

export interface MemoryMeasurement {
  before: MemorySnapshot;
  live: MemorySnapshot;
  retained: MemorySnapshot;
  disposed: MemorySnapshot;
  released: MemorySnapshot;
  forcedGcMs: number[];
}

export interface DetailMeasurement {
  iterations: number;
  cpuSamplesMs: number[];
  latencySamplesMs: number[] | null;
  sampledAllocatedBytes: number | null;
  allocationIterations: number | null;
  naturalGcPausesMs: number[] | null;
}

export interface Capabilities {
  cpu: 'process-user-system' | 'chromium-main-thread-task';
  memory: 'jsc-heap-inclusive-backing' | 'v8-heap-plus-external' | 'cdp-heap-plus-backing';
  allocations: 'v8-sampling' | null;
  naturalGc: 'node-performance-observer' | null;
  peakRss: 'process-high-water' | null;
  arrayBuffers: 'node-arraybuffers' | null;
}

export function percentile(values: number[], fraction: number) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}
