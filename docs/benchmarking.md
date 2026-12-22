# Performance is a release gate

Run `bun run verify` before handing off a change.
It builds the library, runs the correctness tests, and then runs the short performance gate.

There are two gates, and both compare two revisions on the same machine with the same 5% wall-time budget:

| Gate | Command | Covers | Runs | Time on an M3 Max |
| --- | --- | --- | --- | --- |
| Short | `bun run bench:gate` | Wall time for all 23 workloads in Chromium | Every change, and before every release | About 4 minutes |
| Full | `bun run bench:full` | Every dimension below in **Bun, Node, and Chromium** | Nightly, on demand from the Actions tab, and locally | Over an hour |

Only a demonstrated regression fails either gate; [the pass rule](#the-pass-rule) explains why inconclusive checks do not.
The short gate misses CPU, memory, tail, import, and size regressions, and anything specific to Bun or Node, until the nightly run.
CI runs the short gate as the **Performance gate** check, and releases depend on it.
Branch protection must require **Performance gate** to block merges; workflow configuration cannot enforce that GitHub setting.

## Commands and prerequisites

Install dependencies with `bun install --frozen-lockfile`.
The gate needs Bun, Node, Git, `tar`, and Chromium.
Run `bunx playwright install chromium` locally, or `bunx playwright install --with-deps chromium` on Linux CI.
The harness defaults to Playwright’s matching Chromium build; set `BENCH_CHROMIUM_EXECUTABLE` to explicitly select another executable.
Browser probes launch their own headless browser and temporary profile, never an existing browser session.

| Command | Purpose |
| --- | --- |
| `bun run verify` | Correctness checks and the short performance gate |
| `bun run verify:full` | Correctness checks and the full performance gate |
| `bun run bench:gate` | Short gate: compare uncommitted source against `HEAD` on this machine |
| `bun run bench:full` | Full gate: the same comparison across every runtime and resource |
| `BENCH_BASE_REF=$(git merge-base HEAD origin/main) bun run bench:gate` | Compare committed branch work against the commit it branched from |
| `BENCH_EXTEND=1 BENCH_ROUNDS=25 BENCH_MEMORY_ROUNDS=15 bun run bench:full` | Extend a complete full report with a fixed larger plan, preserving every existing pair |
| `bun run bench:run` | Informational single-revision Bun measurement |
| `bun run bench:quick` | Informational selected workloads, never a gate |
| `bun run bench:check` | Revalidate a saved full report |
| `bun run test:benchmark` | Check deliberate regressions, noise, missing metrics, invalid counters, and failure handling |

Identify the comparison commit before changing source.
The gate archives that commit's source and copies the current source into immutable temporary directories, then drives both with the same current harness and fixtures.
It works when the base predates the harness, does not fetch or switch branches, and never automatically accepts a baseline.
CI's short gate compares a pull request against its base commit, and a push to main against the last release.
Using the last release means a rejected slowdown keeps failing until it is fixed, instead of becoming the next push's base.
The nightly run compares against the newest release whose `src` differs, because the latest tag is usually the current commit.
Small slowdowns spread over several releases can still add up unnoticed, so pass an older release as the base when starting the full run by hand to check for that.
Historical checked-in timing files are not used for decisions.
The full gate's memory cases share bundles serialized by the current source, so it fails if the comparison commit cannot read that format.

## What is measured

The 23 required workloads cover 10k and 100k records, row and columnar queries, filters, ranges, arrays, exclusions, aliases, enrichment, projection, facet counts, build, serialization, JSON and binary loads, nested rows, and sorted-list operations.
Dates and random seeds are fixed.
Assertions check matching IDs, totals, counts, and materialized contents outside measured regions, so incorrect or empty results cannot look like an optimization.

| Dimension | Measurement | Gate |
| --- | --- | --- |
| Wall time and throughput | Nine calibrated batch means per workload; operations/sec derived from median time | 5% slowdown |
| CPU cost | Native process user plus system CPU, or Chromium main-thread task CPU; nine interleaved batches with identical iteration counts | 5% plus 0.1 microseconds/op |
| Individual query tails | 256 to 1,024 individually timed operations, separate from batch means | p95: 20%; p99: 25%; plus max(1 microsecond, two clock ticks) |
| Retained memory | Managed heap plus backing storage after full collection, relative to the prepared input baseline | 5% plus 256 KiB |
| Disposal and release | Collected memory while disposed instances remain referenced, then after dropping instance and result references | 5% plus 256 KiB |
| Native peak resident memory | Process high-water mark across runtime, input preparation, operation, and cleanup | 5% plus 8 MiB |
| Fresh module import | Local file import or browser loopback fetch, parse, and execution in a fresh runtime | 5% plus 5 ms |
| Transfer and library size | Raw UTF-8/binary bytes, gzip level 6, Brotli quality 4 | 5% plus 128 bytes |
| Sampled allocation | V8 allocation sampling at 16 KiB intervals, including collected objects | Diagnostic |
| Garbage collection | Node natural GC duration events and explicit full-collection round trips | Diagnostic |

Budgets are versioned in `tests/bench/resource-policy.ts`; the existing wall-time budget remains exactly 5%, without an absolute floor.
The new absolute floors account for counter resolution and fixed measurement overhead, while query tails allow more variability than batch medians.
A large improvement cannot offset a failing dimension elsewhere.
The report includes budget-excess confidence bounds, not just point estimates.

## Timing protocol

The full gate defaults to fifteen independent timing/profile pairs per runtime, and the short gate to six wall-time pairs, alternating base-first and candidate-first.
Each pair creates fresh processes or browsers, warms workloads for at least 250 ms (one second for construction), and calibrates batches to at least 12 ms.
Batches alternate strictly between revisions after an untimed prime; synchronous operations have no per-call `await`.
Setup, messages, and assertions are outside wall timers; allocations and normal collection during the operation remain included.
In the full gate, all uninstrumented wall measurements finish first, followed by all CPU measurements, then all individual-query tails, and finally allocation and GC profiling.
Heap sampling is never enabled before later CPU or tail measurements, because it can change optimization and allocation paths.
CPU batches are separately calibrated to at least 20 ms and use the same iteration count for both revisions to avoid unequal counter overhead.
Clock resolution is measured and saved for each runtime pair.

Each independent pair contributes a median wall time and resource estimates.
The gate uses an exact distribution-free interval with at least 95% coverage for the median paired excess over the allowed budget.
For fifteen pairs the bounds are the fourth-lowest and fourth-highest observations; for six they are the lowest and highest.
For positive wall times this tests the same 5% threshold as the original ratio comparison.
Resource excess also supports zero retained-memory baselines without dividing by zero.

Run on a quiet machine without concurrent builds or tests.
`BENCH_EXTEND=1` accepts only complete, internally valid evidence with identical source, harness, compiler, and runtime environments.
A run in progress is saved to `.benchmarks/comparison.partial.json` and replaces `comparison.json` only once complete and valid, so an interrupted run or extension leaves the last complete report usable.
A partial report cannot be extended or treated as a pass.
Both planned counts must remain unchanged or increase, and at least one must increase.

## The pass rule

An interval entirely at or below the budget passes, and one entirely above it is a regression.
An interval that crosses the budget is inconclusive.
Regressions fail the gate; inconclusive checks are listed in the output and the job summary but do not fail it.

Inconclusive used to fail too, which made unchanged code fail.
A complete run on October 13 compared identical source and still failed, with 18 of 310 checks inconclusive and none regressed.
With hundreds of checks, ordinary noise nearly always leaves a few undecided, and more pairs did not fix it: resampling that run, unchanged code passed about 20% of the time even at the 99-pair maximum.

This has two costs:

- **The short gate cannot see small slowdowns.** All six pairs must exceed 5%. Resampling the same run, it caught 90% of 10% slowdowns and all 20% slowdowns; one near 5% will usually read as inconclusive.
- **Noise hides regressions instead of inventing them.** A pass on a busy machine proves little, so an unusual number of inconclusive checks means the run should be repeated on a quiet one.

Do not widen budgets or rerun a regression until it passes.
To settle an inconclusive check, run `bun run bench:full`, then extend it with a fixed larger pair plan that keeps the earlier observations.

## Memory protocol and accounting

Nine independent memory pairs per runtime cover construction, JSON and binary loading, first facet queries on row and binary bundles, repeated combined queries, eight load-query-dispose cycles, and nested binary materialization.
Each case starts a fresh native process or isolated browser.
Load workers receive shared compatible serialized inputs prepared once by the coordinator; they never construct the producer's indexes before measuring a consumer load.
Row construction and row-query cases prepare their own source rows.

Snapshots record prepared baseline, live memory before explicit collection, retained memory, disposed-but-referenced memory, and released memory.
Collected snapshots use three explicit full collection cycles outside timed operations.
Inputs remain reachable throughout, so the retained and cleanup gates measure incremental library ownership above the input baseline.
Raw snapshots retain both component and total counters, plus native current and peak resident memory.
Each runtime must first observe a 16 MiB retained ArrayBuffer and its release, or the gate rejects its counters.

Bun's JSC heap size already includes extra memory, so the harness subtracts that component to report managed heap separately and adds it back exactly once.
See [Bun HeapStats](https://bun.sh/reference/bun/jsc/HeapStats).
Node totals use `heapUsed + external`; `arrayBuffers` is a subset of `external` and is reported separately, never added twice.
On macOS, the harness reads current resident memory first and then the kernel high-water counter, normalizing Bun’s raw byte units and Node’s KiB units.
On Linux it reads `/proc/self/status` for the current executable’s `VmRSS` and `VmHWM`, avoiding a parent-process peak inherited across execution.
A second read captures the high-water value after the current snapshot, because counter reads can themselves fault in pages.
See [Node process counters](https://nodejs.org/api/process.html).
Chromium totals use CDP `usedSize + backingStorageSize`, including ArrayBuffer and external-string storage.
See [CDP heap usage](https://chromedevtools.github.io/devtools-protocol/tot/Runtime/#method-getHeapUsage).

Unsupported metrics are explicitly `null`, never a fabricated zero.
Bun sampled allocations, Bun natural GC events, Chromium natural GC events, Chromium whole-browser peak resident memory, and separate Chromium ArrayBuffer totals are unsupported by this harness.
V8 sampled allocation is an estimate, not an exact allocation count; observed Node GC events do not promise that a collection occurs during every batch.
Explicit collection durations include control overhead and are not natural GC pause measurements.
Bun's uncollected heap counter may reflect collector accounting rather than an exact instantaneous allocation census; collected retained and cleanup snapshots are the reliable lifecycle comparisons.
Native peak resident memory includes runtime and required input preparation, so it is not an exact per-operation allocation peak.

## Evidence and remaining limits

The short gate writes its raw samples to `.benchmarks/gate.json` and its summary to `.benchmarks/gate.md`, leaving any full report in place.
For the full gate, `.benchmarks/comparison.json` retains all raw samples, counts, capabilities, counter self-tests, memory phases, source and harness hashes, revisions, environment, compiler, and the exact measurement plan.
It always holds the last complete report; one still in progress has the status `running` and lives in `comparison.partial.json`.
`.benchmarks/comparison.md` contains the complete comparison and profiling diagnostics, also sent to the CI job summary.
CI uploads evidence even after failures.
Missing runtimes, workloads, metrics, pairs, changed provenance, unsupported zero values, malformed counters, and filtered gate runs fail closed.
Legacy latency-only reports cannot satisfy the comprehensive gate.

Cold import records nine fresh-runtime samples per revision in each pair, keeping every sample and gating their median.
One startup outlier cannot decide a pair, and no sample is discarded.
Cold import excludes executable startup and production network latency.
Cold-load workloads create fresh bundles in warmed runtimes.
Chromium main-thread CPU covers these synchronous library workloads, not rendering, frame rate, or a complete application interaction.
Transfer sizes describe deterministic fixtures and the minified full public ESM library, not a consumer's tree-shaken application.
Edge runtimes, concurrent request contention, sustained production soak behavior, and whole-browser process memory remain outside this gate.
Shared CI hardware can still be noisy, so a passing run there is weaker evidence than one on a quiet machine.
