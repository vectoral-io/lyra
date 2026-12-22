import { generateTicketArray } from '../tickets.fixture';
import { TICKET_CONFIG, memoryInputKind, type MemoryInputs } from './memory-inputs';
import { verify } from './verify';
import { MEMORY_CASES, RESOURCE_POLICY } from './resource-policy';
import type { LyraBundle, LyraQuery } from '../../src';

export async function memoryController(engine: typeof import('../../src'), name: string, inputs: MemoryInputs) {
  if (!(MEMORY_CASES as readonly string[]).includes(name)) throw new Error(`Unknown memory case: ${name}`);
  const nested = name.startsWith('10k nested');
  const rows = memoryInputKind(name) === 'rows' ? generateTicketArray(100_000) : undefined;
  type Row = Record<string, unknown>;
  let bundle: LyraBundle<Row> | undefined;
  let sink: unknown;
  const disposedBundles: LyraBundle<Row>[] = [];
  if (name.includes('first row') || name.includes('repeated combined')) bundle = await engine.createBundle<Row>(rows!, TICKET_CONFIG);
  if (name.includes('first binary')) bundle = engine.LyraBundle.loadBinary<Row>(inputs.bytes!);
  const query: LyraQuery = {
    equal: { status: ['open', 'blocked'], priority: ['high', 'urgent'] },
    notEqual: { customerId: 'C-GLOBEX' }, isNotNull: ['status'],
    ranges: { slaHours: { min: 0, max: 72 } }, includeFacetCounts: true, limit: 50,
  };
  return {
    async operate() {
      if (name.includes('create and')) bundle = await engine.createBundle<Row>(rows!, TICKET_CONFIG);
      else if (name.includes('JSON load')) bundle = engine.LyraBundle.load<Row>(JSON.parse(inputs.wire!));
      else if (name.includes('binary load and')) bundle = engine.LyraBundle.loadBinary<Row>(inputs.bytes!);
      else if (name.includes('first ')) {
        sink = bundle!.query({ equal: { status: 'open' }, limit: 0 });
      }
      else if (name.includes('repeated combined')) {
        for (let index = 0; index < 1000; index++) sink = bundle!.query(query);
      }
      else {
        for (let index = 0; index < RESOURCE_POLICY.lifecycleCycles; index++) {
          const fresh = engine.LyraBundle.loadBinary<Row>(inputs.bytes!);
          fresh.query({ limit: 100 });
          fresh.dispose();
          disposedBundles.push(fresh);
        }
      }
      if (bundle && !name.includes('first ') && !name.includes('repeated combined')) {
        if (nested) sink = bundle.query({ limit: 100 });
      }
    },
    verify() {
      if (name.includes('first ')) verify.equal((sink as { total: number }).total, inputs.openCount);
      else if (name.includes('repeated combined')) verify((sink as { total: number }).total > 0, 'Repeated query must match rows');
      else if (bundle) {
        verify.equal(bundle.query({ limit: 0 }).total, inputs.count);
        if (nested) verify.deepEqual((sink as { items: unknown }).items, inputs.page);
      }
      for (const disposed of disposedBundles) verify(disposed.isDisposed, 'Cycle must dispose each bundle');
    },
    dispose() {
      bundle?.dispose(); sink = undefined; 
    },
    release() {
      bundle = undefined; sink = undefined; disposedBundles.length = 0; 
    },
    keepAlive() {
      return Boolean(bundle) || disposedBundles.length > 0 || Boolean(sink) || (rows?.length ?? 0) + (inputs.bytes?.byteLength ?? 0) + (inputs.wire?.length ?? 0) > 0; 
    },
  };
}
