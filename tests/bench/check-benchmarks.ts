import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { comparePerformance, type PerformanceReport } from './comprehensive';
import { blocks } from './protocol';
import { renderPerformanceReport } from './report';

export const renderReport = renderPerformanceReport;

if (import.meta.main) {
  const path = resolve(process.env.BENCH_REPORT ?? '.benchmarks/comparison.json');
  // The summary is written beside the report, so the names must differ.
  if (!path.endsWith('.json')) throw new Error('BENCH_REPORT must be a .json file');
  const summaryPath = path.replace(/\.json$/, '.md');
  rmSync(summaryPath, { force: true });
  const report = JSON.parse(readFileSync(path, 'utf8')) as PerformanceReport;
  const rendered = renderPerformanceReport(report);
  process.stdout.write(rendered);
  writeFileSync(summaryPath, rendered);
  if (comparePerformance(report).some(blocks)) process.exitCode = 1;
}
