import { mkdtempSync, mkdirSync, writeFileSync, cpSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createMemoryInputs } from './memory-inputs';
import { treeHash, harnessHash } from './provenance';
import type { Runtime } from './resource-policy';
import type { ClientOptions } from './clients';

export async function prepare(root: string, baseRef: string) {
  const temporary = mkdtempSync(join(tmpdir(), 'lyra-performance-'));
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    function command(args: string[]) {
      const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 120_000 });
      if (result.error || result.status !== 0) throw new Error(result.error?.message ?? result.stderr);
      return result.stdout.trim();
    }
    const sourceHash = treeHash(join(root, 'src'));
    const harness = harnessHash(root);
    const baseCommit = command(['rev-parse', '--verify', `${baseRef}^{commit}`]);
    const candidateCommit = command(['rev-parse', 'HEAD']);
    const base = join(temporary, 'base'); const candidate = join(temporary, 'candidate');
    mkdirSync(base); mkdirSync(candidate);
    command(['archive', '--format=tar', `--output=${join(temporary, 'base.tar')}`, baseCommit, 'src']);
    const tar = spawnSync('tar', ['-xf', join(temporary, 'base.tar'), '-C', base], { encoding: 'utf8' });
    if (tar.status !== 0) throw new Error(tar.stderr);
    cpSync(join(root, 'src'), join(candidate, 'src'), { recursive: true });
    const outputs = new Map<string, Uint8Array>();
    const compiledWorker = join(temporary, 'native-worker.mjs');
    async function build(entrypoint: string, target: 'node' | 'browser', outfile: string, minify = false) {
      const result = await Bun.build({ entrypoints: [entrypoint], target, format: 'esm', minify,
        external: ['bun:jsc', 'playwright'], naming: outfile });
      if (!result.success) throw new Error(result.logs.join('\n'));
      const output = result.outputs[0];
      const bytes = new Uint8Array(await output.arrayBuffer());
      writeFileSync(join(temporary, outfile), bytes);
      return bytes;
    }
    await build(join(root, 'tests/bench/native-worker.ts'), 'node', 'native-worker.mjs');
    const browserWorker = join(temporary, 'browser-worker.mjs');
    await build(join(root, 'tests/bench/browser-worker.ts'), 'node', 'browser-worker.mjs');
    symlinkSync(join(root, 'node_modules'), join(temporary, 'node_modules'));
    for (const [side, directory] of [['base', base], ['candidate', candidate]] as const) {
      const engineEntry = join(directory, 'engine-entry.ts');
      writeFileSync(engineEntry, "export * from './src/index.ts';\nexport * as arrayOps from './src/utils/array-operations.ts';\n");
      const nodeEngine = await build(engineEntry, 'node', `${side}-node-engine.mjs`);
      writeFileSync(join(directory, 'engine.mjs'), nodeEngine);
      writeFileSync(join(directory, 'public.mjs'), await build(join(directory, 'src/index.ts'), 'node', `${side}-public.mjs`));
      const browserEngine = await build(join(directory, 'src/index.ts'), 'browser', `${side}-library.mjs`, true);
      outputs.set(`${side}-library.mjs`, browserEngine);
      outputs.set(`${side}-engine.mjs`, await build(engineEntry, 'browser', `${side}-engine.mjs`));
      const browserEntry = join(directory, 'browser-entry.ts');
      writeFileSync(browserEntry, `
import {createScenarios} from ${JSON.stringify(join(root, 'tests/bench/workloads.ts'))};
import {controller} from ${JSON.stringify(join(root, 'tests/bench/worker-core.ts'))};
import {memoryInputKind} from ${JSON.stringify(join(root, 'tests/bench/memory-inputs.ts'))};
import {memoryController} from ${JSON.stringify(join(root, 'tests/bench/memory-workloads.ts'))};
const parameters=new URL(location.href).searchParams;
const mode=parameters.get('mode')??'timing';
const importStart=performance.now();
const engineUrl=new URL(mode==='probe'?'${side}-library.mjs':'${side}-engine.mjs',location.href).href;
const engine=await import(engineUrl);
const coldImportMs=performance.now()-importStart;
const core=mode==='timing'?controller(await createScenarios(engine,engine.arrayOps),{}):undefined;
let memory;
if(mode==='memory'){
 const name=parameters.get('case');const kind=memoryInputKind(name);const prefix=kind==='nested'?'nested':'tickets';
 const inputs=await (await fetch('/'+prefix+'.meta.json')).json();
 if(kind==='json')inputs.wire=await (await fetch('/'+prefix+'.json')).text();
 if(kind==='binary'||kind==='nested')inputs.bytes=new Uint8Array(await (await fetch('/'+prefix+'.bin')).arrayBuffer());
 memory=await memoryController(engine,name,inputs);
}
let probe;
globalThis.lyraBench={async request(command,name,count){
 if(command==='coldImport')return coldImportMs;
 if(command==='holdProbe'){probe=new Uint8Array(16*1024*1024);probe.fill(1);return probe[1];}
 if(command==='releaseProbe'){probe=undefined;return null;}
 if(command==='readProbe')return probe?.[1];
 if(command==='ready'&&!core)return {results:{}};
 if(command==='memoryOperate'){await memory.operate();return null;}
 if(command==='memoryVerify'){memory.verify();return null;}
 if(command==='memoryDispose'){memory.dispose();return null;}
 if(command==='memoryRelease'){memory.release();memory.keepAlive();return null;}
 return core.request(command,name,count);
}};
`);
      outputs.set(`${side}.mjs`, await build(browserEntry, 'browser', `${side}.mjs`));
    }
    const inputRoot = join(temporary, 'inputs'); mkdirSync(inputRoot);
    const inputEngine = await import(pathToFileURL(join(candidate, 'public.mjs')).href);
    for (const [name, bytes] of await createMemoryInputs(inputEngine)) {
      outputs.set(name, bytes); writeFileSync(join(inputRoot, name), bytes);
    }
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
      const path = new URL(request.url).pathname.slice(1);
      const headers = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
      if (path === 'base' || path === 'candidate') return new Response(`<script type="module" src="/${path}.mjs"></script>`, { headers: { ...headers, 'Content-Type': 'text/html' } });
      const data = outputs.get(path);
      return data ? new Response(data.slice().buffer as ArrayBuffer, { headers: { ...headers, 'Content-Type': 'text/javascript' } }) : new Response('Not found', { status: 404 });
    } });
    return {
      baseCommit, candidateCommit, sourceHash, harnessHash: harness, base, candidate,
      libraryBytes(side: 'base' | 'candidate') {
        return readFileSync(join(temporary, `${side}-library.mjs`)); 
      },
      options(runtime: Runtime, side: 'base' | 'candidate', mode: ClientOptions['mode'] = 'timing', memoryCase?: string): ClientOptions {
        const url = new URL(side, server!.url); url.searchParams.set('mode', mode!);
        if (memoryCase) url.searchParams.set('case', memoryCase);
        return { runtime, target: side === 'base' ? base : candidate, harnessRoot: root, compiledWorker, browserWorker, inputRoot, mode, memoryCase, browserUrl: url.href };
      },
      assertUnchanged() {
        if (sourceHash !== treeHash(resolve(root, 'src')) || harness !== harnessHash(root)) throw new Error('Source or harness changed during benchmarking');
      },
      close() {
        server!.stop(true); rmSync(temporary, { recursive: true, force: true }); 
      },
    };
  }
  catch(error) {
    server?.stop(true); rmSync(temporary, { recursive: true, force: true }); throw error;
  }
}
