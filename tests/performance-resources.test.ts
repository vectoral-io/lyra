import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryController } from './bench/memory-workloads';
import { detailedPair, importPair, wallPair } from './bench/pair';
import type { Client, ClientOptions } from './bench/clients';
import { PROTOCOL, REQUIRED_SCENARIOS, blocks, type BenchmarkRun } from './bench/protocol';
import { RESOURCE_POLICY } from './bench/resource-policy';
import { testCapabilities } from './harness/performance-report';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { linuxResidentMemory, peakBytes } from './bench/resident-memory';
import { describe, expect, it } from 'vitest';
import { performanceReport } from './harness/performance-report';
import { comparePerformance } from './bench/comprehensive';
import { RUNTIMES, MEMORY_CASES } from './bench/resource-policy';
import { renderPerformanceReport } from './bench/report';
import { verify } from './bench/verify';

const QUERY = '100k / single facet';
const MEMORY = MEMORY_CASES[0];

describe('comprehensive performance policy', () => {
  it('passes stable evidence in all runtimes and reports every dimension', () => {
    const report = performanceReport();
    const results = comparePerformance(report);
    expect(results.every((value) => value.status === 'pass')).toBe(true);
    expect(new Set(results.map((value) => value.metric))).toEqual(new Set([
      'wall', 'cpu', 'p95', 'p99', 'coldImport', 'retained', 'cleanup-disposed', 'cleanup-released', 'peakRss', 'bytes-raw', 'bytes-gzip', 'bytes-brotli',
    ]));
    const rendered = renderPerformanceReport(report);
    expect(rendered).toContain('unsupported');
    expect(rendered).toContain('Operations/sec');
    expect(rendered).toContain('Disposed, still referenced');
  });
  it.each(RUNTIMES)('fails an isolated CPU regression in %s', (runtime) => {
    const report = performanceReport();
    for (const pair of report.runtimes[runtime].timing) pair.details.candidate.results[QUERY].cpuSamplesMs.fill(1.06);
    expect(comparePerformance(report).find((value) => value.runtime === runtime && value.scenario === QUERY && value.metric === 'cpu')?.status).toBe('regression');
  });
  it.each(['p95', 'p99'])('fails an individual-query %s regression', (metric) => {
    const report = performanceReport();
    for (const pair of report.runtimes.chromium.timing) pair.details.candidate.results[QUERY].latencySamplesMs!.fill(1.5);
    expect(comparePerformance(report).find((value) => value.runtime === 'chromium' && value.scenario === QUERY && value.metric === metric)?.status).toBe('regression');
  });
  it('uses the measured clock resolution for quantized browser tails', () => {
    const report = performanceReport();
    for (const pair of report.runtimes.chromium.timing) {
      for (const side of ['base', 'candidate'] as const) {
        pair.details[side].clockResolutionMs = 0.005;
        pair.details[side].results[QUERY].latencySamplesMs!.fill(side === 'base' ? 0 : 0.005);
      }
    }
    expect(comparePerformance(report).filter((value) => value.runtime === 'chromium' && value.scenario === QUERY && value.metric.startsWith('p')).every((value) => value.status === 'pass')).toBe(true);
  });
  it.each(['retained', 'disposed', 'released'] as const)('fails growing %s memory', (phase) => {
    const report = performanceReport();
    for (const pair of report.runtimes.bun.memory) {
      pair.candidate[MEMORY][phase].managedHeapBytes += 2_000_000;
      pair.candidate[MEMORY][phase].liveBytes += 2_000_000;
    }
    expect(comparePerformance(report).some((value) => value.runtime === 'bun' && value.scenario === MEMORY && value.metric.includes(phase) && value.status === 'regression')).toBe(true);
  });
  it('fails native peak-RSS growth', () => {
    const report = performanceReport();
    for (const pair of report.runtimes.node.memory) pair.candidate[MEMORY].released.peakRssBytes = 140_000_000;
    expect(comparePerformance(report).find((value) => value.runtime === 'node' && value.scenario === MEMORY && value.metric === 'peakRss')?.status).toBe('regression');
  });
  it.each(['raw', 'gzip', 'brotli'] as const)('fails growing %s payloads', (metric) => {
    const report = performanceReport();
    report.artifacts.candidate['100k / binary'][metric] *= 1.2;
    expect(comparePerformance(report).find((value) => value.scenario === '100k / binary' && value.metric === `bytes-${metric}`)?.status).toBe('regression');
  });
  it('reports noisy CPU evidence as inconclusive without blocking', () => {
    const report = performanceReport();
    report.runtimes.node.timing.forEach((pair, index) => pair.details.candidate.results[QUERY].cpuSamplesMs.fill(index % 2 ? 1.2 : 0.9));
    const results = comparePerformance(report);
    expect(results.find((value) => value.runtime === 'node' && value.scenario === QUERY && value.metric === 'cpu')?.status).toBe('inconclusive');
    expect(results.some(blocks)).toBe(false);
    expect(renderPerformanceReport(report)).toMatch(/PASS: .* 1 inconclusive/);
  });
  it.each(RUNTIMES)('rejects a missing runtime %s', (runtime) => {
    const report = performanceReport(); delete (report.runtimes as Partial<typeof report.runtimes>)[runtime];
    expect(() => comparePerformance(report)).toThrow(/Runtime/);
  });
  it('rejects a report still running or shorter than the declared plan', () => {
    const report = performanceReport(); report.status = 'running';
    expect(() => comparePerformance(report)).toThrow(/Incomplete/);
    report.status = 'complete'; report.plannedTimingPairs++;
    expect(() => comparePerformance(report)).toThrow(/Incomplete/);
  });
  it('rejects dropped resource cases, samples, and self-tests', () => {
    for (const mutation of [
      (report: ReturnType<typeof performanceReport>) => {
        delete report.runtimes.bun.memory[0].candidate[MEMORY]; 
      },
      (report: ReturnType<typeof performanceReport>) => {
        report.runtimes.node.timing[0].details.candidate.results[QUERY].cpuSamplesMs.pop(); 
      },
      (report: ReturnType<typeof performanceReport>) => {
        report.runtimes.chromium.counterSelfTest = null; 
      },
      (report: ReturnType<typeof performanceReport>) => {
        report.runtimes.chromium.timing[0].details.candidate.results[QUERY].latencySamplesMs = []; 
      },
    ]) {
      const report = performanceReport(); mutation(report); expect(() => comparePerformance(report)).toThrow(); 
    }
  });
  it('rejects unsupported counters disguised as zero', () => {
    const report = performanceReport(); report.runtimes.bun.memory[0].candidate[MEMORY].before.arrayBufferBytes = 0;
    expect(() => comparePerformance(report)).toThrow(/Unsupported/);
  });
  it('rejects double-counted backing storage', () => {
    const report = performanceReport(); report.runtimes.bun.memory[0].candidate[MEMORY].retained.liveBytes *= 2;
    expect(() => comparePerformance(report)).toThrow(/accounting/);
  });
  it('rejects a counter self-test that misses typed-array allocations', () => {
    const report = performanceReport(); report.runtimes.chromium.counterSelfTest!.candidate.retained = structuredClone(report.runtimes.chromium.counterSelfTest!.candidate.before);
    expect(() => comparePerformance(report)).toThrow(/self-test/);
  });
  it('rejects resource provenance and iteration-count drift', () => {
    const report = performanceReport(); report.runtimes.node.memory[0].candidate[MEMORY].provenance.sourceHash = 'other';
    expect(() => comparePerformance(report)).toThrow(/provenance/);
    const other = performanceReport(); other.runtimes.chromium.timing[0].details.candidate.results[QUERY].iterations++;
    expect(() => comparePerformance(other)).toThrow(/iteration/);
  });
  it.each([NaN, Infinity, -1])('rejects invalid CPU measurements %s', (value) => {
    const report = performanceReport(); report.runtimes.bun.timing[0].details.candidate.results[QUERY].cpuSamplesMs[0] = value;
    expect(() => comparePerformance(report)).toThrow(/Invalid/);
  });
  it('uses identical JSON-data assertions across engines', () => {
    verify.deepEqual({ values: [null, false, 0], key: 'x' }, { key: 'x', values: [null, false, 0] });
    expect(() => verify.deepEqual({ values: [1] }, { values: [] })).toThrow();
  });
});

describe('native resident-memory counter regressions', () => {
  it('keeps current RSS below a subsequently read peak during real Bun allocations', () => {
    const result = spawnSync('bun', ['-e', `
      import { residentMemory } from ${JSON.stringify(resolve('tests/bench/resident-memory.ts'))};
      for(let index=0;index<200;index++) {
        const probe=new Uint8Array(1024*1024);probe.fill(1);
        const memory=residentMemory();
        if(memory.rssBytes>memory.peakRssBytes)throw new Error(JSON.stringify(memory));
        if(probe[0]!==1)throw new Error('Lost probe');
        Bun.gc(true);
      }
    `], { encoding: 'utf8', timeout: 20_000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  });
  it('uses Linux executable high-water counters rather than an inherited parent peak', () => {
    expect(linuxResidentMemory('Name:\tbun\nVmHWM:\t 32768 kB\nVmRSS:\t 24576 kB\n')).toEqual({ rssBytes: 24 * 1024 * 1024, peakRssBytes: 32 * 1024 * 1024 });
    expect(() => linuxResidentMemory('VmRSS: 100 kB')).toThrow(/VmHWM/);
  });
  it('normalizes raw Bun Darwin bytes without multiplying by 1024 again', () => {
    expect(peakBytes(32 * 1024 * 1024, true, 'darwin')).toBe(32 * 1024 * 1024);
    expect(peakBytes(32768, false, 'darwin')).toBe(32 * 1024 * 1024);
    expect(peakBytes(32768, true, 'linux')).toBe(32 * 1024 * 1024);
  });
});


describe('measurement isolation regressions', () => {
  it('finishes all CPU and individual latency work before any heap sampler starts', async() => {
    const commands: string[] = [];
    function worker(): Client {
      return {
        ready: Promise.resolve({ results: { first: null, second: null } } as unknown as BenchmarkRun),
        async request(command, _name, count) {
          commands.push(command);
          if (command === 'capabilities') return testCapabilities('node');
          if (command === 'clockResolution') return 0.001;
          if (command === 'prepareDetails') return { iterations: 1, query: true };
          if (command === 'batch') return { elapsedMs: 25, iterations: count };
          if (command === 'cpu') return { cpuMs: 1, iterations: count };
          if (command === 'latency') return Array(256).fill(1);
          if (command === 'allocations') return { bytes: 1, iterations: count };
          if (command === 'gc') return [];
          return null;
        },
        async close() {},
      };
    }
    const result = await detailedPair({ base: worker(), candidate: worker() }, ['base', 'candidate']);
    expect(Object.keys(result.base.results)).toEqual(['first', 'second']);
    expect(commands.filter((command) => command === 'cpu')).toHaveLength(4 * RESOURCE_POLICY.cpuSamples);
    expect(commands.lastIndexOf('cpu')).toBeLessThan(commands.indexOf('latency'));
    expect(commands.lastIndexOf('latency')).toBeLessThan(commands.indexOf('allocations'));
    expect(commands.lastIndexOf('latency')).toBeLessThan(commands.indexOf('gc'));
  });
  it('measures only wall time for the per-change gate, alternating revisions, and closes both workers', async() => {
    const commands: string[] = []; let closed = 0;
    function open(options: ClientOptions): Promise<Client> {
      const results = Object.fromEntries(REQUIRED_SCENARIOS.map((name) => [name, {
        samplesMs: Array(PROTOCOL.samples).fill(1), iterationsPerSample: 1, medianMs: 1, p95BatchMeanMs: 1,
      }]));
      const run = { protocol: PROTOCOL, harnessHash: 'harness', sourceHash: options.target, environment: { runtime: 'test', cpu: 'test', arch: 'test', platform: 'test' }, results } as unknown as BenchmarkRun;
      return Promise.resolve({ ready: Promise.resolve(run), async request(command) {
        commands.push(`${options.target} ${command}`); return run;
      }, async close() {
        closed++;
      } });
    }
    const options: ClientOptions = { runtime: 'chromium', target: 'base', harnessRoot: process.cwd(), compiledWorker: 'unused' };
    const pair = await wallPair(options, { ...options, target: 'candidate' }, 'candidate-first', open);
    expect(pair).not.toHaveProperty('details');
    expect(new Set(commands.map((command) => command.split(' ')[1]))).toEqual(new Set(['prepare', 'prime', 'sample', 'finish', 'complete']));
    const samples = commands.filter((command) => command.endsWith(' sample'));
    expect(samples).toHaveLength(2 * PROTOCOL.samples * REQUIRED_SCENARIOS.length);
    expect(samples.slice(0, 4)).toEqual(['candidate sample', 'base sample', 'candidate sample', 'base sample']);
    expect(closed).toBe(2);
  });
  it('closes the second worker and keeps the measurement error when the first close fails', async() => {
    const closed: string[] = [];
    function open(options: ClientOptions): Promise<Client> {
      return Promise.resolve({ ready: Promise.resolve({ results: { first: null } } as unknown as BenchmarkRun), async request() {
        throw new Error('measurement failed');
      }, async close() {
        closed.push(options.target);
        if (options.target === 'base') throw new Error('close failed');
      } });
    }
    const options: ClientOptions = { runtime: 'chromium', target: 'base', harnessRoot: process.cwd(), compiledWorker: 'unused' };
    await expect(wallPair(options, { ...options, target: 'candidate' }, 'base-first', open)).rejects.toThrow('measurement failed');
    expect(closed).toEqual(['base', 'candidate']);
  });
  it('keeps every cold-import sample while isolating and closing each fresh runtime', async() => {
    const opened: string[] = []; let closed = 0;
    const options: ClientOptions = { runtime: 'bun', target: 'base', harnessRoot: process.cwd(), compiledWorker: 'unused' };
    const result = await importPair(options, { ...options, target: 'candidate' }, 'base-first', false, async(current) => {
      opened.push(current.target);
      const value = opened.length === 1 ? 100 : 1;
      return { ready: Promise.resolve({} as BenchmarkRun), async request() {
        return value; 
      }, async close() {
        closed++; 
      } };
    });
    expect(opened).toEqual(Array.from({ length: RESOURCE_POLICY.coldImportSamples }, () => ['base', 'candidate']).flat());
    expect(closed).toBe(2 * RESOURCE_POLICY.coldImportSamples);
    expect(result.imports.base).toBe(1);
    expect(result.imports.samples.base).toHaveLength(RESOURCE_POLICY.coldImportSamples);
    expect(result.imports.samples.base[0]).toBe(100);
  });
  it('rejects truncated or inconsistent fresh-import evidence', () => {
    const report = performanceReport(); report.runtimes.bun.imports[0].samples.base.pop();
    expect(() => comparePerformance(report)).toThrow(/fresh-import samples/);
    const other = performanceReport(); other.runtimes.bun.imports[0].base = 2;
    expect(() => comparePerformance(other)).toThrow(/Import median/);
  });
  it('still fails a persistent fresh-import slowdown', () => {
    const report = performanceReport();
    for (const pair of report.runtimes.bun.imports) {
      pair.candidate = 20; pair.samples.candidate.fill(20); 
    }
    expect(comparePerformance(report).find((value) => value.runtime === 'bun' && value.metric === 'coldImport')?.status).toBe('regression');
  });
});


describe('resource worker lifecycle regressions', () => {
  it.each(['JSON', 'binary'])('loads %s memory fixtures without building a producer bundle', async(format) => {
    const engine = await import('../src');
    const rows = [{ id: 'one', status: 'open' }];
    const built = await engine.createBundle(rows, { datasetId: 'probe', equal: ['status'] });
    const inputs = { count: 1, openCount: 1, page: rows, wire: JSON.stringify(built.toJSON()), bytes: built.serialize('binary') };
    built.dispose();
    const consumer = { ...engine, createBundle: async() => {
      throw new Error('Consumer probe built producer indexes'); 
    } } as typeof engine;
    const worker = await memoryController(consumer, `100k / ${format} load and dispose`, inputs);
    await worker.operate(); worker.verify(); worker.dispose(); worker.release();
    expect(worker.keepAlive()).toBe(true);
  });
  it('exits the browser RPC worker after shutdown while the parent stdin pipe stays open', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lyra-worker-exit-'));
    try {
      const output = join(directory, 'worker.mjs');
      const result = spawnSync('bun', ['-e', String.raw`
        import {spawn} from 'node:child_process';
        const built=await Bun.build({entrypoints:[${JSON.stringify(resolve('tests/bench/browser-worker.ts'))}],target:'node',format:'esm',plugins:[{
          name:'isolated-browser-lifecycle',setup(build){build.onLoad({filter:/browser-client\.ts$/},()=>({loader:'ts',contents:
            'export async function browserClient(){return {ready:Promise.resolve({}),request:async()=>null,close:async()=>{}}}'
          }));}
        }]});
        if(!built.success)throw new Error(built.logs.join('\n'));
        await Bun.write(${JSON.stringify(output)},built.outputs[0]);
        const child=spawn('node',[${JSON.stringify(output)}],{env:{...process.env,BENCH_BROWSER_OPTIONS:'{}'},stdio:['pipe','pipe','pipe']});
        const watchdog=setTimeout(()=>{child.kill();process.exitCode=1;},3000);
        let started=false;
        child.stdout.on('data',()=>{if(!started){started=true;child.stdin.write(JSON.stringify({id:1,command:'shutdown'})+'\n');}});
        child.stderr.on('data',data=>process.stderr.write(data));
        child.on('error',()=>{clearTimeout(watchdog);process.exitCode=1;});
        child.on('exit',code=>{clearTimeout(watchdog);if(code!==0)process.exitCode=1;});
      `], { encoding: 'utf8', timeout: 5000 });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
    }
    finally {
      rmSync(directory, { recursive: true, force: true }); 
    }
  });
});
