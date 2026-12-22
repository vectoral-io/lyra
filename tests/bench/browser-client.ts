import { chromium, type Browser, type CDPSession, type Page } from 'playwright';
import { resolve } from 'node:path';
import { PROTOCOL, environment, type BenchmarkRun } from './protocol';
import type { Capabilities, MemorySnapshot } from './resource-policy';
import { RESOURCE_POLICY } from './resource-policy';
import { treeHash, harnessHash } from './provenance';
import type { ClientOptions, Client } from './clients';

export async function launchChromium(): Promise<Browser> {
  const executablePath = process.env.BENCH_CHROMIUM_EXECUTABLE;
  return chromium.launch({ executablePath, headless: true,
    args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] });
}

declare global {
  var lyraBench: { request(command: string, name?: string, count?: number): Promise<unknown> };
}

async function browserSnapshot(cdp: CDPSession): Promise<MemorySnapshot> {
  const heap = await cdp.send('Runtime.getHeapUsage');
  if (!Number.isFinite(heap.backingStorageSize)) throw new Error('Chromium must expose ArrayBuffer backing storage');
  return { managedHeapBytes: heap.usedSize, backingBytes: heap.backingStorageSize,
    liveBytes: heap.usedSize + heap.backingStorageSize, rssBytes: null, peakRssBytes: null, arrayBufferBytes: null };
}

export async function browserClient(options: ClientOptions): Promise<Client> {
  const browser = await launchChromium();
  try {
    const page: Page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    function bounded<T>(operation: Promise<T>): Promise<T> {
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<never>((resolveUnused, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Chromium benchmark request timed out')); void browser.close(); 
        }, 120_000);
      });
      return Promise.race([operation, timeout]).finally(() => clearTimeout(timer));
    }
    const rawSend = cdp.send.bind(cdp);
    cdp.send = ((...args: Parameters<typeof rawSend>) => bounded(rawSend(...args))) as typeof cdp.send;
    await cdp.send('Performance.enable', { timeDomain: 'threadTicks' });
    await page.goto(options.browserUrl!);
    await page.waitForFunction(() => Boolean(globalThis.lyraBench), undefined, { timeout: 120_000 });
    const info = { protocol: PROTOCOL, harnessHash: harnessHash(options.harnessRoot),
      sourceHash: treeHash(resolve(options.target, 'src')),
      environment: { ...environment(), runtime: `chromium ${browser.version()}` } };
    const capabilities: Capabilities = { cpu: 'chromium-main-thread-task', memory: 'cdp-heap-plus-backing',
      allocations: 'v8-sampling', naturalGc: null, peakRss: null, arrayBuffers: null };
    async function call(command: string, name?: string, count?: number) {
      return bounded(page.evaluate(({ command, name, count }) => globalThis.lyraBench.request(command, name, count), { command, name, count }));
    }
    async function collect() {
      const start = performance.now();
      for (let index = 0; index < 3; index++) await cdp.send('HeapProfiler.collectGarbage');
      return performance.now() - start;
    }
    const raw = await call('ready') as { results: BenchmarkRun['results'] };
    const ready = Promise.resolve({ ...info, results: raw.results ?? {}, capabilities });
    return {
      ready,
      async request(command, name, count) {
        if (command === 'cpu') {
          const before = await cdp.send('Performance.getMetrics');
          const result = await call('batch', undefined, count) as { iterations: number };
          const after = await cdp.send('Performance.getMetrics');
          function task(metrics: { name: string; value: number }[]) {
            const value = metrics.find((metric) => metric.name === 'TaskDuration')?.value;
            if (value === undefined) throw new Error('Missing Chromium main-thread task counter');
            return value;
          }
          return { ...result, cpuMs: (task(after.metrics) - task(before.metrics)) * 1000 };
        }
        if (command === 'allocations') {
          await cdp.send('HeapProfiler.startSampling', { samplingInterval: RESOURCE_POLICY.allocationIntervalBytes,
            includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
          const { iterations } = await call('batch', undefined, count) as { iterations: number };
          const { profile } = await cdp.send('HeapProfiler.stopSampling');
          function sum(node: { selfSize: number; children: typeof node[] }): number {
            return node.selfSize + node.children.reduce((total, child) => total + sum(child), 0);
          }
          return { bytes: sum(profile.head), iterations };
        }
        if (command === 'gc') return null;
        if (command === 'capabilities') return capabilities;
        if (command === 'memoryOperate') {
          await call(command); return browserSnapshot(cdp); 
        }
        if (['memoryBefore', 'memoryRetained', 'memoryDispose', 'memoryRelease'].includes(command)) {
          if (command === 'memoryDispose' || command === 'memoryRelease') await call(command);
          const gcMs = await collect(); const value = await browserSnapshot(cdp);
          if (command === 'memoryRetained') await call('memoryVerify');
          return { snapshot: value, gcMs };
        }
        if (command === 'selfTest') {
          await collect(); const before = await browserSnapshot(cdp);
          await call('holdProbe'); await collect(); const retained = await browserSnapshot(cdp); await call('readProbe');
          await call('releaseProbe'); await collect(); const released = await browserSnapshot(cdp);
          if (retained.liveBytes - before.liveBytes < 15 * 1024 * 1024 || released.liveBytes - before.liveBytes > 4 * 1024 * 1024) {
            throw new Error('Chromium memory counter failed the retained-buffer self-test');
          }
          return { before, retained, released, capabilities };
        }
        const result = await call(command, name, count);
        return command === 'complete' ? { ...info, results: (result as BenchmarkRun).results } : result;
      },
      async close() {
        await browser.close(); 
      },
    };
  }
  catch(error) {
    await browser.close(); throw error; 
  }
}

