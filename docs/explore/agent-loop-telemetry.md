# Agent-loop telemetry and the top-level dashboard

Status: exploration only, no code changed. Goal: back up the claim that an agent iterating on a fix needs fast, deterministic feedback with numbers like "the agent ran 14 times and 6 of those were flaky reruns".

## 1. What testfaf observes today

**Per run** (`RunTestResponse`, `src/schema.ts:153-174`, built in `src/services/orchestrator.ts:157-391`):

| Signal | Where | Notes |
|---|---|---|
| `runId` | `orchestrator.ts:160` | Random. Never stored. |
| `mode`, `isolation`, `runner` | `orchestrator.ts:168-171` | `isolation` falls back to the config default. |
| `totalTestsSelected` / `totalTestsInRepo` | `orchestrator.ts:383-384` | Counts test **files**, not test cases. |
| Selection reason | `graph.ts:205-284` | Computed, then **dropped**: the orchestrator keeps only `.selected` (`orchestrator.ts:189`). |
| `cachedShards` / `executedShards`, per-shard `cached` + `cacheKey` | `orchestrator.ts:282-290, 350-351` | A cache hit sets `durationMs: 0` (`:289`), so the time it saved is lost. |
| `wallTimeMs`, `summedShardMs`, shard `durationMs` | `orchestrator.ts:387`, `backend.ts:62-93`, `cloudflare.ts:126-150`, `firecracker.ts:256` | One number per shard. Startup and test time are mixed together: Firecracker takes `max(guest, host)` and Cloudflare includes the network round trip. |
| `passed/failed/skipped`, `exitCode`, `timedOut` | `detector.ts:785` (`parseOutputImpl`), `backend.ts:35` | Counts only, with no failing test **names**. `timedOut` is not copied into `ShardResult`. |

**Per revision** (`snapshot-store.ts:372-381`): `parent_revision_id`, `snapshot_hash`, `changed_files_json`, `created_at`. This is the only telemetry that **is** stored, apart from `green_runs` (`snapshot-store.ts:386-391`, added in #13), which records which revisions an unfiltered run proved green for a runner, but not the run itself. `changedFiles` holds only the change from the direct parent (`snapshot-store.ts:640`); `affected` selection unions it back to the last green run (`changesSinceGreen`, `snapshot-store.ts:709-724`).

**Missing before runs can be grouped into a session or a fix attempt:**

1. **Runs are never stored.** No `runs` table exists (`snapshot-store.ts:364-397`), and `shard_cache` keeps the last result for each key (only passing results since #13), not a history. Every metric below needs a `runs` and a `shard_runs` table first.
2. **No session identity.** MCP ignores `Mcp-Session-Id` and has no client info past `initialize` (`mcp.ts:209-215`). HTTP has a single bearer token (`server.ts:162-181`). A **workspace** is the closest thing to a session we have today (one `upload_test`, then a chain of `modify_test` + `run_test` calls). That's a usable proxy, but it can't tell two agents on one workspace apart or one agent working across several workspaces.
3. **No fix-attempt boundary.** Proposal: a *fix attempt* is a maximal run of runs on one revision lineage that starts at the first red run and ends at the first green run with the same selection, or when the session is abandoned. This can be derived and needs no new API. An optional `attemptLabel`/`intent` on `run_test` would let agents state it.
4. **No per-test identity.** Without failing test names we can't detect flakes (same snapshot hash + same test → different outcome), tell red→green per test apart from red→green per run, or do fail-before/pass-after.
5. **No timing split.** `ExecuteResult` needs `queueMs` (wait for a concurrency slot or a warm container), `startupMs` (VM restore, container cold start, runner boot), and `testMs`. Cache hits should record `savedMs` (the `durationMs` of the original result).
6. **No caller timestamps** between runs. Agent "think time" (the gap between run N finishing and modify N+1 arriving) can be worked out from `revisions.created_at` once run start and end times are stored.

## 2. Metrics that matter

Define these over a session (workspace) and over a fix attempt:

| Metric | Definition | Needs |
|---|---|---|
| **Iterations to green** | Count of `run_test` calls from the first red to the first green within an attempt. | runs table |
| **Time per iteration** | Wall time per run, split into queue / startup / test / cache-saved. Also agent think time between runs. | timing split (gap 5) |
| **Cache hit rate** | Cached shards / all shards, plus **ms saved**. | `savedMs` |
| **Selection ratio** | `totalTestsSelected / totalTestsInRepo`, with the selection reason (all / global-config / package / import-graph). | persist `sel.reason` |
| **Red→green transitions** | Per run, and per test once names exist. Also count green→red, which shows a regression the agent introduced. | per-test results |
| **Wasted runs** | (a) **identical-revision rerun**: same `snapshotHash` + selection as an earlier run, (b) **flaky**: same cache key, different outcome on a `noCache` rerun, (c) **timeout**. Show both a count and a share of time. | runs table; per-test for (b) |
| **Test-file churn** | Per iteration, `changedFiles ∩ testFiles` vs. source files. A share of edits to tests that keeps rising feeds test-weakening detection. | already in `revisions` |

The headline sentence that can be produced for any session: *"Agent ran N times; K were wasted (F flaky, R identical reruns); green after I iterations; median iteration X s, of which Y% startup."*

## 3. Top-level dashboard

**Headline numbers (5):**

1. **Median iterations to green** (across attempts that converged), plus the **% of attempts that never converged**.
2. **Wasted-run rate**: the share of runs that were flaky, identical reruns, or timeouts. This is the Reddit number.
3. **p50/p95 time per iteration** as a stacked bar: queue / startup / test, with cache-saved shown as negative space.
4. **Cache hit rate** and **total time saved**.
5. **Selection ratio**: the median share of tests run, with a count of "affected → missed failure" escapes.

**Drill-downs:**

- **Sessions list**: one row per workspace showing runs, attempts, wasted runs, time, and outcome.
- **Session timeline**: one column per run (red/green, selection ratio, cache hits, timing bar), with the files changed between runs, tests vs. source highlighted.
- **Run detail**: the shards, each with its files, cached/executed status, timing split, and stdout tail.

**Links out to the other threads' docs** (in `docs/explore/`):

| Signal on this dashboard | Links to |
|---|---|
| Selection-ratio escapes (affected run green, later full run red) | E2E selection gaps |
| Shard timing skew in run detail (max/median shard ms) | Shard balancing |
| Red→green test pairs in a fix attempt | Fail-before/pass-after |
| Test-file churn spike, or fewer tests/assertions while turning green | Test-weakening detection |
| Flaky wasted runs listed by test | Flake quarantine |

The dashboard should own the **run/session store and the IDs**. The other views read from it, so every link is just `?session=&run=&test=`.

## 4. Where it lives

- **`src/server.ts` page (recommended for v1).** The data is in local SQLite (`TestfafDb`). A `GET /dashboard` (static HTML) plus `GET /v0/telemetry/*` JSON routes in the same HttpApi group would use the existing bearer auth (`server.ts:162`) and need no new infra. It works for local and self-hosted use.
- **Cloudflare Worker: not now.** `deploy/cloudflare/worker.ts` is only an exec backend (`/v0/exec`, `/v0/bench`) with no access to the orchestrator's DB. It only makes sense if the orchestrator itself moves to Workers/D1.
- **Published artifact: for evidence, not operations.** Run a snapshot export (`GET /v0/telemetry/export`) through a static report page and publish it as the shareable proof for the Reddit thread or the README/BENCHMARKS. It's good for one-off "here's a real session", but wrong as the live dashboard.
- **MCP compact view: yes.** Two parts:
  - Add a small `loop` block to every `run_test` result: `{ iteration, attemptRunsSoFar, identicalToRunId?, flakySuspects[], selection: {ratio, reason}, cacheSavedMs }`. Agents act on this directly, e.g. "you already ran this exact revision". It's cheap and it's where the "stop mocking around failures" behaviour gets nudged.
  - Add a `session_summary` tool that returns the five headline numbers for the current workspace as about 10 lines of text. Don't return raw stdout through it.

## 5. Recommended first slice

1. Add `runs` and `shard_runs` tables: run id, workspace, revision, snapshotHash, mode, selection reason and ratio, isolation, ok, counts, start/end timestamps, and per shard cached / savedMs / timedOut / durationMs.
2. Stop dropping `sel.reason` (`orchestrator.ts:189`) and the original duration on cache hits (`:289`).
3. Derive **identical-revision reruns** and **iterations to green** at the workspace level. Both are possible from step 1 alone.
4. Add the `loop` block to `run_test` and an HTML page at `/dashboard` showing the five headline numbers and the session timeline.
5. Second slice: failing test names from `parseOutputImpl` (start with bun, vitest, pytest, and go-test, which have structured reporters), then the flake and red→green per test, and the queue/startup/test split in each sandbox backend.

## Open questions

1. **Session identity**: is workspace = session good enough, or should `run_test`/`modify_test` take an optional `sessionId` (or should we honour `Mcp-Session-Id`)?
2. **Flake detection cost**: should testfaf automatically rerun a failing shard once with `noCache` to classify flakes? That spends compute to get the "6 were flaky" number.
3. **Retention**: keep stdout per run or only tails? It matters for disk and for the workspace GC.
4. **Privacy**: if the dashboard is published as an artifact, should file paths and test names be redacted by default?
5. **Benchmark harness**: do we want a scripted "agent replay" in `bench/` so the Reddit numbers come from a reproducible scenario rather than anecdotal sessions?
