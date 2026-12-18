# Flake detection & quarantine — exploration

Status: design only, no code changed. Date: 2026-12-18.

**The problem.** testfaf exists to give agents a fast, *deterministic* signal. A flaky test teaches an agent that "red" is negotiable. Once it learns that, it reruns until green, adds skips, or stops trusting real failures. Today testfaf makes this worse in two ways: it caches a lucky pass of a flaky test (since #13 it no longer caches failures), and it gives the agent no way to tell "known flake" from "you broke it".

---

## 1. What testfaf records today

| What | Where | Granularity |
|---|---|---|
| Shard result: `files[]`, `ok`, `exitCode`, `passed/failed/skipped` counts, `durationMs`, full `stdout/stderr` | `src/schema.ts:135-151` | **per shard (a set of files)** |
| Counts come from regexes over the runner's text summary. Fallback: `failed = exitCode≠0 ? 1 : 0` | `src/services/detector.ts:785-958` | per shard, counts only, **no test names** |
| Run response (`runId`, totals, `shards[]`) | `src/schema.ts:153-174`, built at `src/services/orchestrator.ts:362-390` | per run, **returned but never stored** |
| `shard_cache(cache_key, result_json, created_at)` | `src/services/snapshot-store.ts:393-397` | one row per (content hash, linked-folder fingerprint, runner, sorted files, filter, isolation, allFiles, nextest partition); passing results only since #13 |
| Cache key | `src/services/cache.ts:38-53` | includes shard index and count only for nextest (`partition`, added in #13) |
| `workspaces`, `revisions` (with `snapshot_hash`, `changed_files_json`) | `src/services/snapshot-store.ts:364-384` | per revision |

**Gaps**
- **No per-test-case identity.** A failure is "shard 3 had 1 failure among `a.test.ts, b.test.ts`". Neither flakes nor quarantine can be keyed on that. No runner is run with a structured reporter (JUnit/JSON) (`detector.ts:643+`).
- **No history.** `runId` is random (`orchestrator.ts:160`) and nothing is written to the database except the latest cache row, which `INSERT OR REPLACE` overwrites (`cache.ts:67-70`), and, since #13, a `green_runs` row when an unfiltered run passes (`snapshot-store.ts:726-731`). It is impossible to ask "how often has this passed on this hash".
- **Crash, timeout and assertion failure look alike** apart from the exitCode 124 convention (`sandbox/backend.ts:88`).
- **No record of which files shared a shard with which**, beyond the transient `files[]`. That record is needed for isolation-flake detection.

**Cache interaction (the important part)**
- ~~testfaf cached **failures as well as passes**. Only timeouts were skipped. So one unlucky run of a flaky test was **pinned red** for that content hash until someone passed `noCache`.~~ Fixed in #13: `orchestrator.ts:337-340` caches only passing, non-timed-out shards, so a flaky failure clears on the next run. One lucky run is still **pinned green** and hides the flake. The cache still turns a probabilistic pass into a permanent one, and that is exactly the wrong lesson for an agent.
- The cache key includes the *sorted file set* (`cache.ts:46`), so changing shard composition (a different `shards` value) gives a miss. That is good for detection, but it means a pass in one grouping says nothing about another grouping.
- `snapshotHash` covers file contents, executable bits and in-project links (`fingerprint.ts:42-70`), and since #13 the cache key adds a fingerprint of linked folders such as `node_modules` (`fingerprint.ts:79-156`). It does not cover the rest of the environment (runtime version, image, time). The cache treats "same content" as "same outcome", and that equivalence is the thing flakes violate.
- Side bug found while reading (fixed in #13): for `cargo-nextest` every bucket gets the full file list (`orchestrator.ts:251-254`) and partitions by `--partition count:i/n` (`detector.ts:703-704`). The cache key ignored `shardIndex/shardCount`, so **all nextest shards shared one cache key** and a warm run returned the same shard result N times. `computeKey` now includes `partition` (`orchestrator.ts:278`, `cache.ts:50`).
- `AGENT.md:86` already tells agents to use `noCache` "when diagnosing flaky tests". So the workaround is documented and the feature is not.

---

## 2. Detection

All detection needs a **`test_outcomes` history table**: `(test_id, snapshot_hash, runner, isolation, shard_peers_hash, attempt, outcome, duration_ms, run_id, ts)`, where `test_id = runner + file + case name`. Until per-case parsing exists, fall back to `test_id = file`.

| Signal | How | Confidence | Cost |
|---|---|---|---|
| **Same hash, different outcome** | Same `test_id` + `snapshot_hash` + env shows both pass and fail in history | Very high. This is the *definition* of a flake | Free once history exists |
| **Auto-rerun on failure** | When a shard fails and was not cached, rerun only the failing tests (or files) **N=2** times in a fresh sandbox. fail→pass ⇒ `flaky`, fail→fail→fail ⇒ `failed` | High. Catches flakes the first time they happen | 1–2 extra executions only on red |
| **Isolation-sensitive** | On a confirmed fail, rerun the failing file **alone** (shard of 1). Fails together but passes alone ⇒ `order/isolation-dependent`. Record `shard_peers_hash` so the culprit peer can be bisected later | High for "it's the peers", low for *which* peer without bisection | 1 extra execution; bisection is opt-in |
| **Timing-sensitive** | Track per-test duration distribution. Flag when failures cluster near the timeout (`timedOut`) or at p95+ duration, or when the test passes with `timeoutMs×2` | Medium. Correlation, not proof | Free (durations already measured per shard) |
| **Isolation-backend-sensitive** | Same hash passes under `process` and fails under `firecracker`/`cloudflare` (isolation is already in the cache key) | Medium. Often a real env bug, not a flake | Free from history |

**Cache rules for flake-awareness**
1. **Never cache a failure that a rerun turned green.** Store the shard as `flaky` with both attempts, not as `ok`.
2. **Never cache a failure, even a confirmed one.** Decided 2026-12-18: cache oracle LAW 3 ("always rerun failures", `oracles/cache.oracle.ts`) wins, and the code caches only passing, non-timed-out shards. A confirmed red costs its full time on every rerun; reruns of a red revision are what `flakeStatus` history is built from.
3. **A cache hit on a test known to be flaky is annotated.** It still returns, but it says "cached pass, this test is flaky at 12% on recent hashes", so a lucky pass does not silently hide the flake.
4. Optional background **"flake sweep"**: re-execute cached green shards of quarantined tests off the critical path, so detection does not depend on cache misses.

---

## 3. Quarantine policy

- **Who quarantines**
  - **Automatic (system):** a test that shows pass+fail on the same hash, or flips under the auto-rerun ≥ K times in a window (start with K=2 over 7 days), is quarantined automatically, with a reason and the evidence `run_id`s.
  - **Humans** can quarantine or unquarantine through the API or CLI, and must give a reason.
  - **Agents can *propose* quarantine, never apply it.** An agent that can quarantine its own red test has a built-in "make it green" button. That is the exact failure mode from Reddit.
- **How quarantined tests still run:** they run in their normal shard. Their outcome is recorded in history and reported under `quarantined[]`, but it is **excluded from `ok`**. They are never skipped. Skipping stops evidence from accumulating, and then the test can never leave quarantine.
- **Leaving quarantine:** automatic after **M consecutive passes across ≥ D distinct hashes** (e.g. 30 passes over ≥ 5 hashes), or manual by a human after a fix. If a test flips again within 14 days of leaving, it is re-quarantined with a higher bar.
- **Avoiding a graveyard**
  - Every entry has an **owner** (from CODEOWNERS, or whoever quarantined it) and an **age**.
  - **Hard TTL** (e.g. 30 days). On expiry the test must be fixed, deleted, or re-quarantined by a human with a new reason. It never renews silently.
  - **Budget:** cap quarantine at X% of tests, or N tests per workspace. Over budget, the run reports a top-level warning.
  - A test that *always* fails in quarantine is not flaky, it is broken. After 20 straight fails, eject it to "failing" so it shows up as a real red.

---

## 4. What the agent gets through MCP

Add a per-failure **classification** to `run_test` results. The agent should never have to infer it from counts:

```jsonc
"failures": [
  { "test": "api/user.test.ts > creates user", "flakeStatus": "regression",
    "evidence": "passed on parent revision rev_abc (same test, 3/3)", "attempts": ["fail","fail","fail"] },
  { "test": "ws/reconnect.test.ts > retries", "flakeStatus": "known_flake",
    "quarantined": true, "flakeRate": 0.14, "attempts": ["fail","pass"], "blocking": false },
  { "test": "db/pool.test.ts", "flakeStatus": "new_flake", "attempts": ["fail","pass"], "blocking": false,
    "note": "first observed flip; not your change — proposed for quarantine" },
  { "test": "cache/lru.test.ts", "flakeStatus": "order_dependent", "attempts": ["fail","pass(alone)"], "blocking": true }
],
"ok": false,          // computed over blocking entries only
"blockingFailures": 1
```

Flake statuses (`flakeStatus`): `regression` (fails now, passed on the parent revision), `failed` (consistently fails, no baseline), `known_flake`, `new_flake`, `order_dependent`, `timeout`, `infra` (crash or sandbox error).

Rules for the agent:
- `ok` means **"you broke nothing"**. The agent never reruns to get green. testfaf has already done the reruns.
- Add **`regression` vs. parent revision**. testfaf already tracks `parent_revision_id`, so "this passed before your edit" is the strongest signal an agent can get. A cheap version: on failure, look up history or the cache for the same test on the parent hash.
- New tools: `flake_status(workspaceId, test?)` (read-only) and `propose_quarantine(test, reason)` (creates a pending item for a human, does not change `ok`).
- Update `AGENT.md:86`: remove "use `noCache` for flaky tests" and replace it with "trust `flakeStatus`; do not rerun".

---

## 5. Dashboard panels

| Panel | Question it answers | Audience | Build? |
|---|---|---|---|
| **Quarantine list with age, owner, TTL, flake rate, last flip** | "What are we ignoring, for how long, and who owns it?" | Human (team lead / owner) | **Yes, first.** This is the anti-graveyard tool |
| **Flake leaderboard** (flips per test over 7/30d, ranked by *cost* = flips × rerun seconds) | "Which flakes hurt most; what should we fix first?" | Human | **Yes.** Rank by cost, not raw rate |
| **Agent reruns wasted** (extra executions and seconds spent on reruns that flipped; agent-initiated `noCache` reruns of the same hash) | "How much compute and agent time do flakes burn?" | Human (justifies fixing) | **Yes, cheap.** It is the ROI number. Also tracks whether agents still rerun manually |
| **Pass rate per test across reruns/hashes** (sparkline per test) | "Is this test getting better or worse; did the fix work?" | Human, on drill-down | Yes, but as the **detail view** of a leaderboard row, not its own panel |
| **Flaky only when sharded** (passes alone, fails with peers; peer-set co-occurrence) | "Which tests leak state into each other?" | Human (infra/test owner) | **Later.** High value per hit but rare. Needs per-test identity plus bisection first |
| **Timing-sensitivity** (duration distribution vs. timeout, failures overlaid) | "Is this flake a slow-environment problem?" | Human | Later. Fold into the test detail view |
| **Isolation-backend matrix** (pass rate by process/firecracker/cloudflare) | "Is this a backend/env bug, not a flake?" | Human (testfaf operators) | Maybe. Useful for testfaf itself, less for users |
| **Verdict mix per run** (regression / flake / infra share) | "Is the signal trustworthy right now?" | Human, and an agent-readable aggregate | Yes as one headline number: "% of red runs that were real" |

The agent should not read a dashboard. Everything it needs goes in the `run_test` response (§4). The dashboard is for the humans who own quarantine.

---

## 6. Recommended first slice

1. ~~**Stop caching unconfirmed failures**, and fix the nextest cache-key bug.~~ Done in #13: only passes are cached, and the cache key includes the nextest `partition`. The "pinned red" problem is gone; "pinned green" (cache rule 3) is not.
2. **Auto-rerun failing shards ×2** (whole shard, still file-level) and add `flakeStatus: failed | flaky | timeout` per shard. Still no per-test parsing.
3. **`runs` + `shard_runs` history tables** (append-only, keyed on snapshot hash + file set + isolation).
4. **File-level quarantine** (human-applied through the API, auto-proposed by the system). Excluded from `ok`, still executed.
5. **One dashboard page**: quarantine list with age plus a leaderboard plus the wasted-reruns counter, all from tables 3 and 4.

Next: per-test-case identity through structured reporters (vitest/jest/bun JSON, pytest/go JUnit, nextest libtest-json). Then `regression` vs. parent revision, isolation bisection, and auto-quarantine.

## Open questions

1. **Unit of quarantine:** is file-level acceptable for v1? It over-quarantines (one flaky case hides its siblings). Or should per-case parsing come first, at least for vitest/jest/pytest/go?
2. **Rerun budget:** should reruns ×2 on every red be on by default? It costs latency on real failures, which are the common case for an agent mid-edit. Alternative: rerun only tests with prior flake history and new failures with no parent-revision baseline.
3. **Who is "human"?** testfaf has bearer auth but no identities. Quarantine authority needs at least an admin token vs. an agent token.
4. **Where does history live** for the Cloudflare deployment? Is local SQLite per server acceptable, or does history need to be shared (D1/R2) so flake rates span machines?
5. **Is quarantine scoped to a workspace or global** by repo? Workspaces are ephemeral and GC'd, so flake history keyed on workspace dies with it. It probably needs a stable repo identity, which testfaf does not have today.
6. **Thresholds:** K flips to auto-quarantine, M/D to exit, TTL, budget. Should these be config defaults or per-repo settings?
7. Should a `known_flake` failure ever **block**, e.g. when the agent's diff touches the flaky test's own file or its import closure (the graph in `src/services/graph.ts` can answer that)? I lean yes: an agent's edit could be what makes the flake worse.
