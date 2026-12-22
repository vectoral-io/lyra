import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { type BenchmarkRun } from './protocol';
import type { Runtime, Capabilities, MemorySnapshot } from './resource-policy';
import { treeHash, harnessHash } from './provenance';

export interface Client {
  ready: Promise<BenchmarkRun & { capabilities?: Capabilities }>;
  request(command: string, name?: string, count?: number): Promise<unknown>;
  close(): Promise<void>;
}

export interface ClientOptions {
  runtime: Runtime;
  target: string;
  harnessRoot: string;
  compiledWorker: string;
  browserWorker?: string;
  inputRoot?: string;
  mode?: 'timing' | 'memory' | 'probe';
  memoryCase?: string;
  browserUrl?: string;
}

export function nativeClient(options: ClientOptions): Client {
  const isNode = options.runtime !== 'bun';
  const script = options.runtime === 'chromium' ? options.browserWorker! : isNode ? options.compiledWorker : resolve(options.harnessRoot, 'tests/bench/native-worker.ts');
  const child = spawn(isNode ? 'node' : 'bun', isNode ? ['--expose-gc', script] : [script], {
    cwd: options.harnessRoot,
    env: { ...process.env, BENCH_RUNTIME: options.runtime, BENCH_TARGET_ROOT: options.target,
      BENCH_BROWSER_OPTIONS: JSON.stringify(options), BENCH_INPUT_ROOT: options.inputRoot, BENCH_MODE: options.mode ?? 'timing', BENCH_MEMORY_CASE: options.memoryCase, BENCH_COMPILED: '1',
      BENCH_HARNESS_HASH: harnessHash(options.harnessRoot), BENCH_SOURCE_HASH: treeHash(resolve(options.target, 'src')) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let nextId = 1;
  let stderr = '';
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  function waiting(id: number) {
    return new Promise<unknown>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        child.kill(); reject(new Error(`Benchmark worker timeout: ${stderr}`)); 
      }, 120_000);
      pending.set(id, { resolve: resolvePromise, reject, timer });
    });
  }
  const ready = waiting(0) as Client['ready'];
  function fail(error: Error) {
    for (const request of pending.values()) {
      clearTimeout(request.timer); request.reject(error); 
    }
    pending.clear();
  }
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    try {
      const message = JSON.parse(line);
      const request = pending.get(message.id);
      if (!request) throw new Error('Unexpected worker response');
      clearTimeout(request.timer); pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error));
      else request.resolve(message.result);
    }
    catch(error) {
      fail(error as Error); child.kill(); 
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + String(chunk)).slice(-10_000); 
  });
  child.on('error', fail);
  const exited = new Promise<void>((done) => {
    child.once('close', () => done()); 
  });
  child.on('exit', (code) => fail(new Error(`Worker exited (${code}): ${stderr}`)));
  child.stdin.on('error', fail);
  function requestRaw(command: string, name?: string, count?: number) {
    const id = nextId++;
    const response = waiting(id);
    child.stdin.write(JSON.stringify({ id, command, name, count }) + '\n');
    return response;
  }
  return {
    ready,
    async request(command, name, count) {
      if (command !== 'selfTest' || options.runtime === 'chromium') return requestRaw(command, name, count);
      const before = await requestRaw('probeSnapshot') as MemorySnapshot;
      await requestRaw('holdProbe'); const retained = await requestRaw('probeSnapshot') as MemorySnapshot;
      await requestRaw('releaseProbe'); const released = await requestRaw('probeSnapshot') as MemorySnapshot;
      if (retained.liveBytes - before.liveBytes < 15 * 1024 * 1024 || released.liveBytes - before.liveBytes > 4 * 1024 * 1024) {
        throw new Error('Memory counter failed retained-buffer self-test');
      }
      return { before, retained, released, capabilities: (await ready).capabilities };
    },
    async close() {
      if (options.runtime === 'chromium' && child.exitCode === null && !child.killed) {
        try {
          await requestRaw('shutdown'); 
        }
        catch {
          child.kill(); 
        }
      }
      else child.kill();
      await exited; lines.close(); 
    },
  };
}

export async function client(options: ClientOptions): Promise<Client> {
  return nativeClient(options);
}
