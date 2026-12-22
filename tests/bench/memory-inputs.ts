import { generateTicketArray } from '../tickets.fixture';
import { generateWorkItems, WORK_ITEM_CONFIG } from './realworld-fixture';

export const TICKET_CONFIG = {
  datasetId: 'resource-fixture', equal: ['status', 'priority', 'customerId', 'tags'], ranges: ['createdAt', 'slaHours'],
  aliases: { customerName: 'customerId' },
};

export interface MemoryInputs {
  count: number;
  openCount: number;
  page: Record<string, unknown>[];
  wire?: string;
  bytes?: Uint8Array;
}

export function memoryInputKind(name: string) {
  if (name.startsWith('10k nested')) return 'nested';
  if (name.includes('JSON')) return 'json';
  if (name.includes('binary')) return 'binary';
  return 'rows';
}

// Generate once in the coordinator. Consumer probes never build the producer's
// indexes, which would otherwise dominate their process high-water mark.
export async function createMemoryInputs(engine: typeof import('../../src')) {
  const files = new Map<string, Uint8Array>();
  for (const nested of [false, true]) {
    const rows = nested ? generateWorkItems({ itemCount: 10_000, seed: 7 }) : generateTicketArray(100_000);
    const prefix = nested ? 'nested' : 'tickets';
    const bundle = await engine.createBundle<Record<string, unknown>>(rows, nested ? WORK_ITEM_CONFIG : TICKET_CONFIG);
    files.set(`${prefix}.meta.json`, new TextEncoder().encode(JSON.stringify({ count: rows.length,
      openCount: rows.filter((row) => row.status === 'open').length, page: rows.slice(0, 100) })));
    files.set(`${prefix}.bin`, new Uint8Array(bundle.serialize('binary')));
    if (!nested) files.set(`${prefix}.json`, new TextEncoder().encode(JSON.stringify(bundle.toJSON())));
    bundle.dispose();
  }
  return files;
}
