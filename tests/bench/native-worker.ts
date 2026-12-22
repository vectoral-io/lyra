import { readFileSync } from 'node:fs';
import { memoryInputKind, type MemoryInputs } from './memory-inputs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getScenarios } from './scenarios';
import { controller } from './worker-core';
import { memoryController } from './memory-workloads';
import { environment, PROTOCOL } from './protocol';
import { capabilities, snapshot, collect, cpuBatch, allocationSample, gcSample } from './native-metrics';
import { verify } from './verify';

const target = process.env.BENCH_TARGET_ROOT!;
const provenance = { protocol: PROTOCOL, harnessHash: process.env.BENCH_HARNESS_HASH!,
  sourceHash: process.env.BENCH_SOURCE_HASH!, environment: environment() };
const mode = process.env.BENCH_MODE ?? 'timing';
const importStart = performance.now();
const engine = await import(pathToFileURL(resolve(target, mode === 'probe' ? 'public.mjs' : 'engine.mjs')).href);
const coldImportMs = performance.now() - importStart;
const core = mode === 'timing' ? controller(await getScenarios(target), provenance) : undefined;
let memory;
if (mode === 'memory') {
  const name = process.env.BENCH_MEMORY_CASE!;
  const kind = memoryInputKind(name);
  const prefix = kind === 'nested' ? 'nested' : 'tickets';
  const inputRoot = process.env.BENCH_INPUT_ROOT!;
  const inputs: MemoryInputs = JSON.parse(readFileSync(resolve(inputRoot, `${prefix}.meta.json`), 'utf8'));
  if (kind === 'json') inputs.wire = readFileSync(resolve(inputRoot, `${prefix}.json`), 'utf8');
  if (kind === 'binary' || kind === 'nested') inputs.bytes = new Uint8Array(readFileSync(resolve(inputRoot, `${prefix}.bin`)));
  memory = await memoryController(engine, name, inputs);
}
let counterProbe: Uint8Array | undefined;
process.stdout.write(JSON.stringify({ id: 0, result: core ? await core.request('ready') : { ...provenance, capabilities } }) + '\n');

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line) as { id: number; command: string; name?: string; count?: number };
  try {
    let result: unknown;
    function batch() {
      return core!.request('batch', undefined, request.count) as Promise<{ iterations: number }>; 
    }
    if (request.command === 'cpu') result = await cpuBatch(batch);
    else if (request.command === 'allocations') result = await allocationSample(batch);
    else if (request.command === 'gc') result = await gcSample(batch);
    else if (request.command === 'capabilities') result = capabilities;
    else if (request.command === 'coldImport') result = coldImportMs;
    else if (request.command === 'memoryBefore') {
      const gcMs = await collect(); result = { snapshot: snapshot(), gcMs }; 
    }
    else if (request.command === 'memoryOperate') {
      await memory!.operate(); result = snapshot(); 
    }
    else if (request.command === 'memoryRetained') {
      const gcMs = await collect(); result = { snapshot: snapshot(), gcMs }; memory!.verify();
    }
    else if (request.command === 'memoryDispose') {
      memory!.dispose(); const gcMs = await collect(); result = { snapshot: snapshot(), gcMs }; 
    }
    else if (request.command === 'memoryRelease') {
      memory!.release(); const gcMs = await collect(); result = { snapshot: snapshot(), gcMs }; memory!.keepAlive(); 
    }
    else if (request.command === 'probeSnapshot') {
      await collect(); result = snapshot();
      if (counterProbe) verify.equal(counterProbe[1], 1);
    }
    else if (request.command === 'holdProbe') {
      counterProbe = new Uint8Array(16 * 1024 * 1024); counterProbe.fill(1); verify.equal(counterProbe[1], 1); result = null; 
    }
    else if (request.command === 'releaseProbe') {
      counterProbe = undefined; result = null; 
    }
    else result = await core!.request(request.command, request.name, request.count);
    process.stdout.write(JSON.stringify({ id: request.id, result }) + '\n');
  }
  catch(error) {
    process.stdout.write(JSON.stringify({ id: request.id, error: String(error) }) + '\n');
    process.exitCode = 1; break;
  }
}
