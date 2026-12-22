import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { PROTOCOL, REQUIRED_SCENARIOS, blocks, compare, median, medianInterval, type GateReport, type BenchmarkRun, type Measurement } from './bench/protocol';
import { CHANGE_GATE } from './bench/policy';
import { renderGateReport } from './bench/report';
import { createScenarios } from './bench/workloads';
import { performanceReport } from './harness/performance-report';

const QUERY = '100k / single facet';
const LOAD = '100k / binary load';

function measurement(value: number): Measurement {
  return { samplesMs: Array(PROTOCOL.samples).fill(value), iterationsPerSample: 100, medianMs: value, p95BatchMeanMs: value };
}

function run(value: number): BenchmarkRun {
  return {
    protocol: PROTOCOL, harnessHash: 'harness', sourceHash: 'source',
    environment: { runtime: 'bun test', cpu: 'test', arch: 'arm64', platform: 'darwin' },
    results: Object.fromEntries(REQUIRED_SCENARIOS.map((name) => [name, measurement(name === LOAD ? value * 20 : value)])),
  };
}

function report(ratios = Array(PROTOCOL.rounds).fill(1)): GateReport {
  return {
    schemaVersion: 2, generatedAt: '2026-01-01', baseRef: 'HEAD', baseCommit: 'base', candidateCommit: 'head',
    rounds: ratios.map((ratio, index) => ({ base: run(1), candidate: run(ratio), order: index % 2 ? 'candidate-first' : 'base-first' })),
  };
}

describe('performance gate policy', () => {
  it('passes stable unchanged and faster engines', () => {
    for (const ratio of [1, 0.8, 1.04]) expect(compare(report(Array(PROTOCOL.rounds).fill(ratio))).every((item) => item.status === 'pass')).toBe(true);
  });
  it('fails a deliberate 6% slowdown, including just one scenario', () => {
    const input = report();
    for (const pair of input.rounds) pair.candidate.results[QUERY] = measurement(1.06);
    expect(compare(input).find((item) => item.scenario === QUERY)?.status).toBe('regression');
    expect(compare(input).find((item) => item.scenario === LOAD)?.status).toBe('pass');
  });
  it('does not allow improvements elsewhere to hide a regression', () => {
    const input = report(Array(PROTOCOL.rounds).fill(0.5));
    for (const pair of input.rounds) pair.candidate.results[LOAD] = measurement(30);
    expect(compare(input).some((item) => item.status === 'regression')).toBe(true);
  });
  it('reports noisy measurements as inconclusive, never as a pass, without blocking', () => {
    const results = compare(report([0.9, 1, 1.02, 1.03, 1.04, 1.06, 1.1, 1.2, 1.3, 1, 1, 1, 1.2, 1.2, 1.2]));
    expect(results.every((item) => item.status === 'inconclusive')).toBe(true);
    expect(results.some(blocks)).toBe(false);
  });
  it('tolerates one isolated timing outlier', () => {
    expect(compare(report([...Array(PROTOCOL.rounds - 1).fill(1), 4])).every((item) => item.status === 'pass')).toBe(true);
  });
  it('uses an exact order-statistic interval for nine pairs', () => {
    expect(medianInterval([9, 8, 7, 6, 5, 4, 3, 2, 1])).toEqual({ lower: 2, upper: 8 });
    expect(median([1, 3, 4, 8])).toBe(3.5);
  });
  it.each(['missing', 'extra', 'empty'])('rejects %s scenarios', (kind) => {
    const input = report();
    if (kind === 'missing') delete input.rounds[0].candidate.results[LOAD];
    if (kind === 'extra') input.rounds[0].candidate.results.extra = measurement(1);
    if (kind === 'empty') input.rounds[0].candidate.results = {};
    expect(() => compare(input)).toThrow();
  });
  it.each([0, -1, NaN, Infinity])('rejects invalid timing %s', (value) => {
    const input = report();
    input.rounds[0].candidate.results[QUERY] = measurement(value);
    expect(() => compare(input)).toThrow(/Invalid/);
  });
  it('rejects a workload removed from both sides', () => {
    const input = report();
    for (const pair of input.rounds) {
      delete pair.base.results[LOAD];
      delete pair.candidate.results[LOAD];
    }
    expect(() => compare(input)).toThrow(/scenario set/);
  });
  it('rejects fabricated medians and too few samples', () => {
    const input = report();
    input.rounds[0].candidate.results[QUERY].medianMs = 0.5;
    expect(() => compare(input)).toThrow(/disagrees/);
    input.rounds[0].candidate.results[QUERY] = measurement(1);
    input.rounds[0].candidate.results[QUERY].samplesMs.pop();
    expect(() => compare(input)).toThrow(/Incomplete/);
  });
  it('rejects protocol, environment, harness, and source drift', () => {
    for (const mutate of [
      (input: GateReport) => {
        input.rounds[1].candidate.environment.cpu = 'other';
      },
      (input: GateReport) => {
        input.rounds[1].candidate.harnessHash = 'other';
      },
      (input: GateReport) => {
        input.rounds[1].candidate.sourceHash = 'other';
      },
      (input: GateReport) => {
        input.rounds[1].candidate.protocol = { ...PROTOCOL, version: 1 } as unknown as typeof PROTOCOL;
      },
    ]) {
      const input = report();
      mutate(input);
      expect(() => compare(input)).toThrow();
    }
  });
  it('rejects incomplete runs and unbalanced ordering', () => {
    const input = report();
    input.rounds.pop();
    expect(() => compare(input)).toThrow(/Incomplete/);
    const wrongOrder = report();
    wrongOrder.rounds[1].order = 'base-first';
    expect(() => compare(wrongOrder)).toThrow(/alternate/);
  });
  it('returns failing process status for slow and corrupt reports, but not for noisy ones', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lyra-gate-test-'));
    const path = join(directory, 'report.json');
    try {
      const noisy = report(Array.from({ length: PROTOCOL.rounds }, (_unused, index) => index % 2 ? 1.2 : 0.9));
      for (const [input, expected, headline] of [
        [JSON.stringify(performanceReport(report().rounds)), 0, /PASS: .* 0 inconclusive/],
        [JSON.stringify(performanceReport(report(Array(PROTOCOL.rounds).fill(1.2)).rounds)), 1, /FAIL: .* [1-9]\d* regressed/],
        [JSON.stringify(performanceReport(noisy.rounds)), 0, /PASS: .* [1-9]\d* inconclusive/],
        ['invalid JSON', 1, /^$/],
      ] as const) {
        writeFileSync(path.replace('.json', '.md'), 'PASS stale report');
        writeFileSync(path, input);
        const result = spawnSync('bun', [resolve('tests/bench/check-benchmarks.ts')], {
          env: { ...process.env, BENCH_REPORT: path }, encoding: 'utf8', timeout: 10_000,
        });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(expected);
        expect(result.stdout).toMatch(headline);
        if (input === 'invalid JSON') expect(existsSync(path.replace('.json', '.md'))).toBe(false);
      }
    }
    finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

});

describe('saved report check', () => {
  it('refuses a report path that its own summary would overwrite', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lyra-gate-path-'));
    try {
      const path = join(directory, 'evidence.md');
      writeFileSync(path, 'evidence');
      const result = spawnSync('bun', [resolve('tests/bench/check-benchmarks.ts')], { env: { ...process.env, BENCH_REPORT: path }, encoding: 'utf8', timeout: 10_000 });
      expect(result.status).toBe(1);
      expect(readFileSync(path, 'utf8')).toBe('evidence');
    }
    finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('workload correctness checks', () => {
  it('rejects array operations with wrong values and queries that skip projection', async() => {
    const engine = await import('../src');
    const arrays = await import('../src/utils/array-operations');
    function corrupt<A extends unknown[]>(operation: (...args: A) => number) {
      return (...args: A) => {
        const count = operation(...args);
        (args.at(-1) as Uint32Array)[1]++;
        return count;
      };
    }
    const scenarios = await createScenarios(engine, { ...arrays,
      intersectSorted: corrupt(arrays.intersectSorted), mergeUnionSorted: corrupt(arrays.mergeUnionSorted) } as typeof arrays);
    for (const scenario of scenarios.filter(({ name }) => name.startsWith('micro'))) {
      expect(() => scenario.verify(scenario.run()), scenario.name).toThrow(/wrong values/);
    }
    const projection = scenarios.find(({ name }) => name === '100k / columnar projection')!;
    const result = projection.run() as { items: object[] };
    expect(() => projection.verify(result)).not.toThrow();
    expect(() => projection.verify({ ...result, items: result.items.map((row) => ({ ...row, status: 'open' })) })).toThrow();
  });
});

describe('per-change gate', () => {
  function short(ratios: number[]) {
    return compare(report(ratios), CHANGE_GATE.rounds);
  }
  it('passes identical code and blocks a slowdown seen in every pair', () => {
    expect(short(Array(6).fill(1)).every((item) => item.status === 'pass')).toBe(true);
    expect(short([1.06, 1.07, 1.08, 1.09, 1.1, 1.2]).every(blocks)).toBe(true);
  });
  it('does not block when any pair is within budget', () => {
    const results = short([1.04, 1.07, 1.08, 1.09, 1.1, 1.2]);
    expect(results.every((item) => item.status === 'inconclusive')).toBe(true);
    expect(results.some(blocks)).toBe(false);
  });
  it('rejects fewer pairs than the interval needs, and still requires every workload', () => {
    expect(() => short(Array(5).fill(1))).toThrow(/Incomplete/);
    const input = report(Array(6).fill(1));
    delete input.rounds[0].candidate.results[LOAD];
    expect(() => compare(input, CHANGE_GATE.rounds)).toThrow();
  });
  it('names regressions and inconclusive checks ahead of passes', () => {
    const input = report([0.9, 1, 1.2, 1.2, 1.2, 1.2]);
    for (const pair of input.rounds) pair.candidate.results[QUERY] = measurement(1.2);
    for (const pair of input.rounds) pair.candidate.results[LOAD] = measurement(20);
    const rendered = renderGateReport(input, CHANGE_GATE.rounds);
    expect(rendered).toContain(`FAIL: 1 pass, 1 regressed, ${REQUIRED_SCENARIOS.length - 2} inconclusive`);
    expect(rendered.indexOf(QUERY)).toBeLessThan(rendered.indexOf('| inconclusive |'));
    expect(rendered.indexOf('| inconclusive |')).toBeLessThan(rendered.indexOf(LOAD));
  });
});
