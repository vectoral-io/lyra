export const PROTOCOL = {
  version: 5,
  pairing: 'isolated-alternating-batches',
  samples: 9,
  batchMs: 12,
  warmupMs: 250,
  rounds: 15,
  regressionBudget: 0.05,
} as const;

// The gate for every change. Wall time only, in the primary target runtime.
// Six pairs is the fewest that give a 95% interval, which then spans the
// lowest to the highest pair, so a regression must exceed the budget in all six.
export const CHANGE_GATE = { runtime: 'chromium', rounds: 6 } as const;

// This roster is an explicit coverage contract. Removing a workload requires
// an intentional protocol change, not just deleting it from the runner.
export const REQUIRED_SCENARIOS = [
  '100k / single facet',
  '100k / combined filters + page',
  '100k / columnar combined filters + page',
  '100k / columnar projection',
  '10k / filters + facet counts',
  '100k / facet counts',
  '100k / alias resolution',
  '100k / alias enrichment',
  '100k / broad IN',
  '100k / ranges only',
  '100k / array facet + exclusion',
  '100k / create',
  '100k / serialize JSON',
  '100k / serialize binary',
  '100k / JSON parse + load',
  '100k / binary load',
  '100k / JSON load + first range query',
  '100k / binary load + first range query',
  '10k nested / JSON load + materialize',
  '10k nested / binary load + materialize',
  'micro / intersect balanced',
  'micro / intersect skewed',
  'micro / union',
] as const;

