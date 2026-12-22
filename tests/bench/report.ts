import { comparePerformance, type PerformanceReport } from './comprehensive';
import { RUNTIMES, MEMORY_CASES, percentile } from './resource-policy';
import { blocks, compare, median, verdict, type GateReport } from './protocol';

function fmt(value: number, unit: 'bytes' | 'ms') {
  return unit === 'bytes' ? `${(value / 1048576).toFixed(3)} MiB` : `${value.toFixed(5)} ms`; 
}

/** Summary for the per-change gate: non-passing checks first, then every workload. */
export function renderGateReport(report: GateReport, minimumRounds: number): string {
  const results = compare(report, minimumRounds);
  const order = { regression: 0, inconclusive: 1, pass: 2 };
  function percent(ratio: number) {
    return `${((ratio - 1) * 100).toFixed(1)}%`;
  }
  return ['# Performance gate', '', `Base: ${report.baseCommit}. Candidate: ${report.candidateCommit}, including uncommitted source.`,
    `${report.rounds.length} wall-time pairs in ${report.rounds[0].base.environment.runtime}.`,
    `**${verdict(results)}.**`,
    'Only a demonstrated regression fails the gate; run `bun run bench:full` to investigate an inconclusive check.', '',
    '| Workload | Median change | 95% interval | Result |', '| --- | ---: | --- | --- |',
    ...results.sort((left, right) => order[left.status] - order[right.status])
      .map((item) => `| ${item.scenario} | ${percent(item.ratio)} | ${percent(item.lower)} to ${percent(item.upper)} | ${item.status} |`), ''].join('\n');
}

export function renderPerformanceReport(report: PerformanceReport) {
  const results = comparePerformance(report);
  const lines = ['# Performance gate', '', `Base: ${report.baseCommit}. Candidate: ${report.candidateCommit}.`,
    `${report.plannedTimingPairs} timing/profile pairs and ${report.plannedMemoryPairs} fresh-process memory pairs per runtime.`,
    `**${verdict(results)}.**`,
    'Only a demonstrated regression fails the gate; inconclusive checks are listed for investigation.', '',
    'Timing and CPU budgets remain 5%; resource-specific absolute floors and tail-latency budgets are versioned in the policy.',
    'Allocation samples and GC observations are diagnostics, collected after timing; they are not exact allocation counts or additional regression gates.', '',
    '| Runtime | Workload | Metric | Base | Candidate | Budget excess 95% interval | Result |', '| --- | --- | --- | ---: | ---: | --- | --- |'];
  // Regressions first, then inconclusive checks, then the complete audit trail.
  const inconclusive = results.filter((value) => value.status === 'inconclusive');
  for (const item of [...results.filter(blocks), ...inconclusive, ...results.filter((value) => value.status === 'pass')]) {
    lines.push(`| ${item.runtime} | ${item.scenario} | ${item.metric} | ${fmt(item.base, item.unit)} | ${fmt(item.candidate, item.unit)} | [${fmt(item.lowerExcess, item.unit)}, ${fmt(item.upperExcess, item.unit)}] | ${item.status} |`);
  }
  lines.push('', '## Throughput and profiling diagnostics', '', '| Runtime | Workload | Operations/sec | Sampled allocation/op | Observed natural GC (count / total / max) |', '| --- | --- | ---: | ---: | --- |');
  for (const runtime of RUNTIMES) {
    const current = report.runtimes[runtime];
    for (const name of Object.keys(current.timing[0].candidate.results)) {
      const operations = 1000 / median(current.timing.map((pair) => pair.candidate.results[name].medianMs));
      const profiles = current.timing.map((pair) => pair.details.candidate.results[name]);
      const allocated = profiles[0].sampledAllocatedBytes === null ? 'unsupported' : `${median(profiles.map((value) => value.sampledAllocatedBytes! / value.allocationIterations!)).toFixed(1)} B`;
      const gc = profiles[0].naturalGcPausesMs === null ? 'unsupported' : profiles.flatMap((value) => value.naturalGcPausesMs!);
      const gcSummary = typeof gc === 'string' ? gc : `${gc.length} / ${gc.reduce((total, value) => total + value, 0).toFixed(2)} ms / ${(gc.length ? Math.max(...gc) : 0).toFixed(2)} ms`;
      lines.push(`| ${runtime} | ${name} | ${operations.toFixed(0)} | ${allocated} | ${gcSummary} |`);
    }
  }
  lines.push('', '## Memory phases (candidate medians)', '', '| Runtime | Workload | Before | Live before explicit GC | Retained after GC | Disposed, still referenced | Released | Forced-collection round trip p95 |', '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const runtime of RUNTIMES) for (const name of MEMORY_CASES) {
    const values = report.runtimes[runtime].memory.map((pair) => pair.candidate[name]);
    const phases = ['before', 'live', 'retained', 'disposed', 'released'] as const;
    lines.push(`| ${runtime} | ${name} | ${phases.map((phase) => fmt(median(values.map((value) => value[phase].liveBytes)), 'bytes')).join(' | ')} | ${percentile(values.flatMap((value) => value.forcedGcMs), 0.95).toFixed(2)} ms |`);
  }
  lines.push('', 'Native peak RSS includes runtime and fixture preparation, not just a single operation.',
    'Chromium heap includes JS objects and ArrayBuffer/external-string backing storage; whole-browser peak RSS and natural GC pause events are unsupported here.',
    'Bun does not expose sampled allocation counts or Node-style natural GC events; unsupported values are null in the raw report, never zero.',
    'Individual-query p95/p99 are separate from batch means, with recorded clock resolution and a two-clock-tick absolute floor.',
    'Each import pair records nine fresh-runtime samples per revision and gates their median, preserving every raw sample.',
    'Fresh module imports include local file I/O (Bun/Node) or loopback fetch (Chromium), parse, and execution; production network latency is not measured.', '');
  return lines.join('\n');
}
