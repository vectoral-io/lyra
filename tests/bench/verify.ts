// The same JSON-data assertions run in all three engines, outside measurement.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

function ensure(condition: unknown, label = 'Benchmark correctness check failed'): void {
  if (!condition) throw new Error(label);
}

export const verify = Object.assign(ensure, {
  equal(actual: unknown, expected: unknown, label?: string) {
    ensure(Object.is(actual, expected), label); 
  },
  deepEqual(actual: unknown, expected: unknown, label?: string) {
    ensure(JSON.stringify(canonical(actual)) === JSON.stringify(canonical(expected)), label); 
  },
});
