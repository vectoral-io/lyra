import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { gzipSync, brotliCompressSync, constants } from 'node:zlib';
import { generateTicketArray } from '../tickets.fixture';
import { generateWorkItems, WORK_ITEM_CONFIG } from './realworld-fixture';
import type { ArtifactSizes } from './comprehensive';

function sizes(bytes: Uint8Array): ArtifactSizes {
  return { raw: bytes.byteLength, gzip: gzipSync(bytes, { level: 6 }).byteLength,
    brotli: brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }).byteLength };
}

export async function artifacts(target: string, libraryBytes: Uint8Array) {
  const engine: typeof import('../../src') = await import(pathToFileURL(join(target, 'public.mjs')).href);
  const rows = generateTicketArray(100_000);
  const bundle = await engine.createBundle(rows, { datasetId: 'wire-fixture', equal: ['status', 'priority', 'customerId', 'tags'], ranges: ['createdAt', 'slaHours'], aliases: { customerName: 'customerId' } });
  const nested = await engine.createBundle(generateWorkItems({ itemCount: 10_000, seed: 7 }), WORK_ITEM_CONFIG);
  const result: Record<string, ArtifactSizes> = { 'browser / public ESM': sizes(libraryBytes) };
  for (const [name, current] of [['100k', bundle], ['10k nested', nested]] as const) {
    result[`${name} / JSON`] = sizes(new TextEncoder().encode(JSON.stringify(current.toJSON())));
    result[`${name} / binary`] = sizes(current.serialize('binary'));
    current.dispose();
  }
  return result;
}
