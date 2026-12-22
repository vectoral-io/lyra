import { verify as assert } from './verify';
import { generateTicketArray } from '../tickets.fixture';
import { generateWorkItems, WORK_ITEM_CONFIG } from './realworld-fixture';
import type { CreateBundleConfig, LyraQuery, LyraBundle, LyraResult } from '../../src';

export interface Scenario {
  name: string;
  async?: boolean;
  warmupMs?: number;
  query?: boolean;
  run: () => unknown;
  // Validation runs outside the timer. A faster wrong answer cannot pass.
  verify: (result: unknown) => void;
}

export async function createScenarios(
  engine: typeof import('../../src'),
  arrays: typeof import('../../src/utils/array-operations'),
): Promise<Scenario[]> {
  const data = generateTicketArray(100_000);
  type Ticket = typeof data[number];
  const config: CreateBundleConfig<Ticket> = {
    datasetId: 'bench-v2',
    fields: {
      id: { kind: 'id', type: 'string' },
      status: { kind: 'facet', type: 'string' },
      priority: { kind: 'facet', type: 'string' },
      customerId: { kind: 'facet', type: 'string' },
      customerName: { kind: 'alias', type: 'string', targetField: 'customerId' },
      tags: { kind: 'facet', type: 'string' },
      createdAt: { kind: 'range', type: 'date' },
      slaHours: { kind: 'range', type: 'number' },
    },
  };
  const full = await engine.createBundle(data, config);
  const small = await engine.createBundle(data.slice(0, 10_000), config);
  const bytes = full.serialize('binary');
  const wire = JSON.stringify(full.toJSON());
  const columnar = engine.LyraBundle.loadBinary<Ticket>(bytes);
  const december = Date.parse('2025-12-01T00:00:00Z');
  const scenarios: Scenario[] = [];

  function query(name: string, bundle: LyraBundle<Ticket>, query: LyraQuery, expected: Ticket[]) {
    assert(expected.length > 0, `${name} must exercise matching rows`);
    const offset = query.offset ?? 0;
    const selected = expected.slice(offset, query.limit === undefined ? undefined : offset + query.limit);
    scenarios.push({
      name, query: true,
      run: () => bundle.query(query),
      verify: (raw) => {
        const result = raw as LyraResult<Ticket>;
        assert.equal(result.total, expected.length, `${name}: total`);
        assert.deepEqual(result.items.map((row) => row.id), selected.map((row) => row.id), `${name}: IDs`);
        if (query.select) assert.deepEqual(result.items.map((row) => Object.keys(row).sort()), result.items.map(() => [...query.select!].sort()), `${name}: projected fields`);
        if (query.includeFacetCounts) {
          for (const field of ['status', 'priority', 'customerId', 'tags'] as const) {
            const counts = new Map<string, number>();
            for (const row of expected) {
              for (const value of Array.isArray(row[field]) ? row[field] : [row[field]]) counts.set(value, (counts.get(value) ?? 0) + 1);
            }
            assert.deepEqual(result.facets?.[field], Object.fromEntries(counts), `${name}: counts`);
          }
        }
        if (query.enrichAliases) assert(result.items.every((row) => Array.isArray(row.customerName)), `${name}: enrichment`);
      },
    });
  }
  const acme = data.filter((row) => row.customerId === 'C-ACME');
  query('100k / single facet', full, { equal: { customerId: 'C-ACME' } }, acme);
  const combined: LyraQuery = {
    equal: { customerId: 'C-ACME', status: ['open', 'blocked'], priority: ['high', 'urgent'] },
    ranges: { createdAt: { min: december }, slaHours: { min: 0, max: 72 } }, offset: 2, limit: 50,
  };
  const combinedRows = data.filter((row) => row.customerId === 'C-ACME' && ['open', 'blocked'].includes(row.status) && ['high', 'urgent'].includes(row.priority) && Date.parse(row.createdAt) >= december);
  query('100k / combined filters + page', full, combined, combinedRows);
  query('100k / columnar combined filters + page', columnar, combined, combinedRows);
  query('100k / columnar projection', columnar, { ...combined, select: ['id'] }, combinedRows);
  const open = data.filter((row) => ['open', 'blocked'].includes(row.status));
  query('10k / filters + facet counts', small, { equal: { status: ['open', 'blocked'] }, includeFacetCounts: true, limit: 100 }, data.slice(0, 10_000).filter((row) => ['open', 'blocked'].includes(row.status)));
  query('100k / facet counts', full, { equal: { status: ['open', 'blocked'] }, includeFacetCounts: true, limit: 0 }, open);
  query('100k / alias resolution', full, { equal: { customerName: 'Acme Corp' }, limit: 100 }, acme);
  query('100k / alias enrichment', full, { equal: { customerName: 'Acme Corp' }, enrichAliases: true, limit: 100 }, acme);
  query('100k / broad IN', full, { equal: { customerId: [...new Set(data.map((row) => row.customerId))] } }, data);
  const recent = data.filter((row) => Date.parse(row.createdAt) >= december);
  query('100k / ranges only', full, { ranges: { createdAt: { min: december } }, limit: 50 }, recent);
  const tagged = data.filter((row) => row.tags.includes('api') && row.status !== 'closed');
  query('100k / array facet + exclusion', full, { equal: { tags: 'api' }, notEqual: { status: 'closed' }, limit: 100 }, tagged);

  function verifyBundle(raw: unknown) {
    const bundle = raw as LyraBundle<Ticket>;
    assert.equal(bundle.query({ limit: 0 }).total, data.length);
    assert.deepEqual(bundle.query(combined).items.map((row) => row.id), combinedRows.slice(2, 52).map((row) => row.id));
    bundle.dispose();
  }
  // Loads include first query where named; fresh bundles are never retained.
  scenarios.push(
    { name: '100k / create', async: true, warmupMs: 1000, run: () => engine.createBundle(data, config), verify: verifyBundle },
    { name: '100k / serialize JSON', run: () => JSON.stringify(full.toJSON()), verify: (raw) => verifyBundle(engine.LyraBundle.load(JSON.parse(raw as string))) },
    { name: '100k / serialize binary', run: () => full.serialize('binary'), verify: (raw) => verifyBundle(engine.LyraBundle.loadBinary(raw as Uint8Array)) },
    { name: '100k / JSON parse + load', run: () => engine.LyraBundle.load<Ticket>(JSON.parse(wire)), verify: verifyBundle },
    { name: '100k / binary load', run: () => engine.LyraBundle.loadBinary<Ticket>(bytes), verify: verifyBundle },
  );
  for (const [name, load] of [
    ['JSON', () => engine.LyraBundle.load<Ticket>(JSON.parse(wire))],
    ['binary', () => engine.LyraBundle.loadBinary<Ticket>(bytes)],
  ] as const) {
    scenarios.push({
      name: `100k / ${name} load + first range query`,
      run: () => {
        const fresh = load();
        const result = fresh.query({ ranges: { createdAt: { min: december } }, limit: 50 });
        fresh.dispose();
        return result;
      },
      verify: (raw) => assert.deepEqual((raw as LyraResult<Ticket>).items.map((row) => row.id), recent.slice(0, 50).map((row) => row.id)),
    });
  }

  const nestedRows = generateWorkItems({ itemCount: 10_000, seed: 7 });
  const nested = await engine.createBundle(nestedRows, WORK_ITEM_CONFIG);
  const nestedWire = JSON.stringify(nested.toJSON());
  const nestedBytes = nested.serialize('binary');
  for (const [name, load] of [
    ['JSON', () => engine.LyraBundle.load(JSON.parse(nestedWire))],
    ['binary', () => engine.LyraBundle.loadBinary(nestedBytes)],
  ] as const) {
    scenarios.push({
      name: `10k nested / ${name} load + materialize`,
      run: () => {
        const fresh = load();
        const result = fresh.query({ limit: 100 });
        fresh.dispose();
        return result;
      },
      verify: (raw) => assert.deepEqual((raw as LyraResult).items, nestedRows.slice(0, 100)),
    });
  }
  const left = Uint32Array.from({ length: 50_000 }, (_unused, index) => index);
  const right = Uint32Array.from({ length: 50_000 }, (_unused, index) => index + 25_000);
  const tiny = Uint32Array.from({ length: 100 }, (_unused, index) => index * 500);
  const output = new Uint32Array(100_000);
  function verifyOutput(count: unknown, length: number, valueAt: (index: number) => number) {
    assert.equal(count, length);
    assert(output.subarray(0, length).every((value, index) => value === valueAt(index)), 'Array operation returned wrong values');
  }
  scenarios.push(
    { name: 'micro / intersect balanced', run: () => arrays.intersectSorted(left, right, output), verify: (raw) => verifyOutput(raw, 25_000, (index) => index + 25_000) },
    { name: 'micro / intersect skewed', run: () => arrays.intersectSorted(tiny, left, output), verify: (raw) => verifyOutput(raw, 100, (index) => index * 500) },
    { name: 'micro / union', run: () => arrays.mergeUnionSorted([left, right], output), verify: (raw) => verifyOutput(raw, 75_000, (index) => index) },
  );
  return scenarios;
}
