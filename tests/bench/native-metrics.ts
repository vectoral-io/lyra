import { residentMemory } from './resident-memory';
import { performance, PerformanceObserver } from 'node:perf_hooks';
import { setImmediate as flush } from 'node:timers/promises';
import type { Capabilities, MemorySnapshot } from './resource-policy';
import { RESOURCE_POLICY } from './resource-policy';

const isBun = typeof Bun !== 'undefined';
const jsc = isBun ? await import('bun:jsc') : undefined;

export const capabilities: Capabilities = {
  cpu: 'process-user-system',
  memory: isBun ? 'jsc-heap-inclusive-backing' : 'v8-heap-plus-external',
  allocations: isBun ? null : 'v8-sampling',
  naturalGc: !isBun ? 'node-performance-observer' : null,
  peakRss: 'process-high-water', arrayBuffers: isBun ? null : 'node-arraybuffers',
};

export function snapshot(): MemorySnapshot {
  if (jsc) {
    const heap = jsc.heapStats();
    // heapSize ALREADY includes extraMemorySize.
    return { managedHeapBytes: heap.heapSize - heap.extraMemorySize, backingBytes: heap.extraMemorySize,
      liveBytes: heap.heapSize, ...residentMemory(), arrayBufferBytes: null };
  }
  const memory = process.memoryUsage();
  return { managedHeapBytes: memory.heapUsed, backingBytes: memory.external,
    liveBytes: memory.heapUsed + memory.external, ...residentMemory(), arrayBufferBytes: memory.arrayBuffers };
}

export async function collect() {
  const start = performance.now();
  for (let index = 0; index < 3; index++) {
    if (isBun) Bun.gc(true);
    else {
      const gc = (globalThis as { gc?: () => void }).gc;
      if (!gc) throw new Error('Memory benchmarks require node --expose-gc');
      gc();
    }
    await flush();
  }
  return performance.now() - start;
}

export async function cpuBatch(run: () => Promise<{ iterations: number }>) {
  const start = process.cpuUsage();
  const result = await run();
  const cpu = process.cpuUsage(start);
  return { ...result, cpuMs: (cpu.user + cpu.system) / 1000 };
}

export async function allocationSample(run: () => Promise<{ iterations: number }>) {
  if (!capabilities.allocations) return null;
  const { Session } = await import('node:inspector/promises');
  const session = new Session();
  session.connect();
  try {
    await session.post('HeapProfiler.startSampling', { samplingInterval: RESOURCE_POLICY.allocationIntervalBytes,
      includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
    const { iterations } = await run();
    const { profile } = await session.post('HeapProfiler.stopSampling');
    function sum(node: { selfSize: number; children: typeof node[] }): number {
      return node.selfSize + node.children.reduce((total, child) => total + sum(child), 0);
    }
    return { bytes: sum(profile.head), iterations };
  }
  finally {
    session.disconnect(); 
  }
}

export async function gcSample(run: () => Promise<unknown>) {
  if (!capabilities.naturalGc) return null;
  const pauses: number[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) pauses.push(entry.duration); 
  });
  observer.observe({ entryTypes: ['gc'] });
  try {
    await run();
    await flush();
    for (const entry of observer.takeRecords()) pauses.push(entry.duration);
    return pauses;
  }
  finally {
    observer.disconnect(); 
  }
}
