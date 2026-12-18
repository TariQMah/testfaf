# Fail-before / pass-after: proving a new test guards the change

Status: exploration only, no code changed. Written 2026-12-18.

**The idea.** When an agent adds a regression test, run that test against the build *without* the fix as well.
A test that passes on both builds tells you nothing about the fix. A test that fails on the old build for an
unrelated reason (a missing `.refund-banner` selector, an import of a function that doesn't exist yet) proves
nothing either. The useful signal is narrow: **the test fails on the old build, with an assertion about the
behaviour the change touched, and passes on the new one.**

testfaf has most of what this needs. The gaps are per-test results and storing runs.

---

## 1. What already makes this cheap

| Need | What exists | Where |
|---|---|---|
| An immutable "before" build | Every `modify_test` forks a new revision and records `parent_revision_id`. Parents are never mutated: the hardlink is broken before a file is overwritten. | `src/services/snapshot-store.ts:567-582`, `:620-622`, `:648-660` |
| A list of what changed | `changedFiles` is stored on every revision (`changed_files_json`). | `snapshot-store.ts:586-640`, `:27` |
| A cheap "old source + new tests" build | `modifyWorkspace({ baseRevisionId, files })` already builds a hardlink clone of any revision with files laid over it. That is exactly the build to run. | `snapshot-store.ts:554-686`, `cloneDirFast` `:152-240` |
| Telling test files from source files | The detector returns `testFiles` for each runner/suite. | `src/services/detector.ts:194-240`, `src/schema.ts:45-57` |
| Running only certain files | `run_test` with `mode: "files"`. | `src/services/orchestrator.ts:178-179` |
| Rechecks for free | Shard results are keyed by `snapshotHash + linked + runner + files + filter + isolation + allFiles (+ partition)`. The overlay build is content-addressed, so asking again (or another agent asking) hits the cache. Since #13 only passing shards are cached, so a failing before-run is executed again each time. | `src/services/cache.ts:38-54`, `orchestrator.ts:270-292`, `:337-340` |
| Isolation and speed for the extra run | Process, namespace, Firecracker snapshot restore (~10-25 ms) and Cloudflare backends, all behind `sandbox.execute`. | `src/sandbox/backend.ts:38-44`, `src/sandbox/firecracker.ts:294-311` |
| Sending results to the agent | `/mcp` returns `structuredContent` plus text for each tool. | `src/api/mcp.ts:21-142`, `:238-244` |

**Gaps that matter:**

- **No per-test results.** `parseOutput` scrapes pass/fail/skip *counts* from each shard's stdout
  (`detector.ts:785+`), and `buildShardCommand` asks for no structured reporter (`detector.ts:659-694`).
  To classify each test you need test names, failure messages, error types and locations. That means JUnit XML
  or a JSON reporter. Most runners can emit one: `bun --reporter=junit`, vitest/jest `--reporter=junit`,
  `pytest --junitxml`, `go test -json`, nextest JUnit, surefire, `ctest --output-junit`, `--gtest_output=xml`,
  trx, `rspec -f j`, `phpunit --log-junit`. **This is the main cost of the feature.**
- **Output is truncated at 128 KiB** (`backend.ts:49-54`). Any stdout fallback parser has to work within that limit.
- **Runs are not stored.** A `runId` is generated (`orchestrator.ts:160`) but never written anywhere. Only
  `shard_cache` (`snapshot-store.ts:393-397`) and, since #13, `green_runs` (which revisions were proven green, per runner, `:386-391`) exist. A dashboard needs a `runs`/`verdicts` table.
- **`changedFiles` only covers the step from the immediate parent**, and it is empty for the root revision
  (`snapshot-store.ts:532`). ~~Patch parsing reads only `+++` lines, so it misses deletions (`+++ /dev/null`) and the old side of a rename.~~
  Fixed in #13: `pathsInPatch` also reads `---`, `rename from/to` and `diff --git` lines (`:295-307`, used at `:606`). Diffing against an older ancestor means taking the union along the chain, which `changesSinceGreen` already does for `affected` selection (`:709-724`), or diffing the two trees.
- **Every new revision becomes `latest`** (`snapshot-store.ts:662-664`). A synthetic overlay revision must not
  become `latest`, so it needs a flag or a separate path.
- **There is no actor identity and no "PR"** concept. A workspace roughly stands in for a PR or session.

---

## 2. Design

### 2.1 Choosing "before" and "after"

- **after** = the revision being verified (default: latest).
- **before** = the build without the fix. The immediate parent is often wrong: agents go
  edit src → run → edit test → run, so the parent already contains the fix. Order of preference:
  1. an explicit `againstRevisionId` from the caller,
  2. the nearest ancestor where none of the non-test files changed since then are changed yet (the last revision before the agent first touched source),
  3. the workspace root (upload) revision.

  For CI on a PR: upload the merge-base, then `modify_test` with the PR diff. The parent is then exactly the
  merge-base, and option 1 or 3 gives the right answer.

### 2.2 Which tests are new or changed

1. `delta = files changed between before and after`: the union of `changedFiles` along the chain, or a tree diff
   when the chain is long.
2. `testDelta = delta ∩ after.detected.testFiles`, plus **test-support files**: fixtures, `conftest.py`,
   `testdata/`, and `*.helper.*` files under test directories. These belong to the test, not to the fix.
   **Decided:** snapshot files (`__snapshots__`, `*.snap`) are *not* copied over. The old build keeps its own, and a
   snapshot-only failure on the old build is reported as inconclusive. Otherwise almost any snapshot test would "fail correctly".
3. `srcDelta = delta − testDelta`. If `srcDelta` is empty, there is nothing to verify: return `no_source_change`.
4. **Test level, not file level.** Run the *before* build's version of each test file too (when it existed) and
   diff the test IDs (`file::fully.qualified.name`) in the reporter output. New IDs are what get judged. Old IDs
   in a changed file are judged only if their body overlaps the diff hunks (match JUnit `file`/`line`, or the line
   ranges of the test declarations). v1 can stop at new IDs.

### 2.3 Running it

```
overlay = fork(before) + { f: after[f] for f in testDelta }   # hardlink clone, not latest, flagged synthetic
runA    = run(after,   files = testFiles(testDelta), reporter = junit)
runB    = run(overlay, files = testFiles(testDelta), reporter = junit)
```

Both runs go through the normal shard, cache and sandbox path. The extra cost is one run of only the new test
files. Rerun a failing `runB` test once to catch flakiness. Skip the rerun when the result came from the cache.

### 2.4 Classifying each test

| after | before (overlay) | Verdict |
|---|---|---|
| fail | any | `fails_after`: not ready, report it as an ordinary failure |
| pass | pass | **`passes_on_both`**: does not catch the change |
| pass | fail, assertion, right place | **`fails_correctly`** |
| pass | fail, but not an assertion or in the wrong place | **`fails_wrong_reason`** |
| pass | file won't compile or collect, missing import/symbol, setup crash | **`errors_on_before`**: no conclusion |
| pass | fail, then pass when rerun | `flaky_on_before` |

`passes_on_both` is not always bad. Refactors and perf changes *should* produce it. Call it "not a regression
guard" in the UI, and only block when the caller says the change is a fix (`intent: "fix"`).

`errors_on_before` is common for features: the test imports `calcRefund`, which doesn't exist yet. Report the
missing symbol and suggest the agent put a stub on *before* only if it wants proof. Never count it as useless.

### 2.5 What counts as "the right reason"

Use these signals, cheapest first. Each one produces a reason string for the response.

1. **Kind of failure.** Assertion failures (`AssertionError`, `expect(...)` failures, pytest `assert`
   rewrites, Rust `assertion left == right`, Go `t.Errorf` from the test file, JUnit `<failure>` as opposed to
   `<error>`) count as candidates. These are wrong reasons: `TypeError`, `ReferenceError`, `ModuleNotFound`, compile errors,
   timeouts, Playwright `waiting for locator`/selector timeouts, and crashes in `beforeEach`/fixtures. JUnit's
   `<failure>`/`<error>` split already does most of the work.
2. **Where it failed.** The top stack frame in the test file should be on an *assertion line inside the new or changed
   hunk*. A failure in shared setup, or on a line the diff didn't touch, is a wrong reason.
3. **Coupling to the change (optional, cheap).** The failing test's import closure should include at least one
   `srcDelta` file. `collectShardClosure` already computes it (`src/services/graph.ts:355`). If it
   doesn't, the test can't be exercising the fix.
4. **The agent's expected-failure hint (strongest signal).** The agent declares what *should* fail:
   ```json
   { "test": "refund.test.ts::refunds partial amount",
     "kind": "assertion", "messageMatches": "expected 50.*received 100" }
   ```
   A match gives `fails_correctly` with high confidence. A mismatch gives `fails_wrong_reason` and shows the actual message.
   This also makes the agent say what the bug is before it is told the answer.
5. An LLM judge over the before/after failure text: hold this back. It is non-deterministic and costs money, and
   signals 1-4 cover most cases.

Gaming risk: an agent can satisfy rules 1-2 with `expect(NEW_CONSTANT).toBe(3)`. Rule 3 helps a little.
Rule 4, together with a human looking at the side-by-side (§5), is the real defence. Don't sell this as proof.

---

## 3. Using it through MCP

Add a **fourth tool, `verify_tests`**, instead of a `run_test` mode. Its output has a different shape, and the
name tells the agent when to call it: after it has written a test.

Request:
```json
{ "workspaceId": "ws_…", "revisionId": "rev_…", "againstRevisionId": "rev_…",
  "intent": "fix",
  "expect": [{ "test": "test/refund.test.ts::refunds partial amount",
               "kind": "assertion", "messageMatches": "50" }] }
```

What changes an agent's behaviour is **a short text block it reads first, with one instruction per bad test**.
Counts in `structuredContent` don't do it. Agents act on `content[0].text`, so put the verdict and the next step there:

```
VERIFY rev_c3 vs rev_a1 (before fix): 1/3 new tests guard the change. ok=false
✗ PASSES ON BOTH  test/refund.test.ts › "refunds partial amount"
    Passes on rev_a1 too, so it never reaches the changed code in src/refund.ts.
    Next: assert on the value calcRefund() returns for a partial refund.
✗ WRONG REASON    e2e/checkout.spec.ts › "shows refund banner"
    Before: TimeoutError waiting for locator('.refund-banner') (beforeEach, line 12)
    Next: assert on the refunded amount, not on a UI element the fix added.
✓ FAILS CORRECTLY test/refund.test.ts › "rounds down cents"
    Before: expected 4.99, received 5.00 (refund.test.ts:41)
```

`structuredContent` carries the machine-readable form:

```ts
{ ok: boolean, before: string, after: string, overlayRevisionId: string,
  summary: { fails_correctly, passes_on_both, fails_wrong_reason, errors_on_before, fails_after, flaky },
  tests: Array<{ id, file, verdict, confidence: "high"|"medium"|"low",
                 before: { status, kind, message, location } | null,
                 after:  { status },
                 reason: string, next: string }> }
```

Design choices:
- **`ok` is false** if `intent: "fix"` and no test is `fails_correctly`. Agents already treat `ok` as the gate,
  so this is what actually stops them declaring done.
- **Only a short excerpt of the failure** (message + location, ~300 chars) goes in each row. No stdout dumps.
  Return `overlayRevisionId` so the agent can call `run_test` on it if it wants the full log.
- **`next` is an imperative sentence**, generated from the verdict and the `srcDelta` file names.
- Tell agents to call it in `AGENT.md` §2: "after writing a regression test, call `verify_tests`; fix every ✗ before finishing".

---

## 4. Relation to mutation testing

Yes. It is mutation testing with **one mutant, and the mutant is real**: reverting the fix is the mutation, and
only the new tests are asked to kill it.

| | Mutation testing | Fail-before/pass-after |
|---|---|---|
| Mutants | Many synthetic ones (flip `<`, drop a call) | One: the actual pre-fix source |
| Tests run | The whole suite against each mutant | Only the new/changed tests, once |
| Question | "Is the suite adequate?" | "Does *this* test guard *this* change?" |
| Cost | N mutants × suite | about 1× a few test files, cached |
| Equivalent-mutant problem | Mutants that change nothing | Refactors, which pass on both by design (handled by `intent`) |

The natural next step is **diff-scoped mutation**: for tests that `pass_on_both`, or to make `fails_correctly`
stronger, generate a few mutants of *only the `srcDelta` lines* and check whether the new tests kill them. This
reuses the same overlay-and-run machinery. Mutants that change the same lines usually yield identical trees or
small deltas, so the cache helps. Leave it until v2.

---

## 5. Dashboard

A precondition for every panel: store runs and verdicts (`runs`, `test_verdicts`, plus `actor` on requests).
Nothing on a dashboard is possible today, because runs are thrown away.

| Panel | Question it answers | Who looks | Build? |
|---|---|---|---|
| **Verdict badge per revision/PR** ("2/3 tests guard the fix") | Do the new tests prove anything? | Human reviewer at merge time | **Yes, first, as a GitHub check run** (decided). A testfaf page comes later. |
| **Per-test verdict list** (the agent's text block, as rows) | Which tests are vacuous and why? | Reviewer; the agent already gets it via MCP | **Yes**, as the check run's summary and annotations on test lines. |
| **Side-by-side failure, before vs after** (message, kind, location, diff of expected/actual) | Is the failure the *right* one? | Reviewer checking `fails_correctly` / `fails_wrong_reason` | **Yes, collapsed by default.** This is the evidence a human uses to overrule the heuristics, and it is the defence against gaming. |
| Rate of useless tests per agent / prompt / model | Which agent setup writes vacuous tests? | Platform team tuning prompts | **Later.** Needs `actor` and volume. Use it for agents and prompts, not to rank people. |
| Breakdown of wrong-reason types (selector, import, setup, timeout) | Where do the heuristics misfire, and what mistakes do agents make? | testfaf maintainers | Later, as an internal tuning view. |
| `errors_on_before` list | Which tests can't be checked? | Rarely anyone | **No.** Fold it into the badge as "n inconclusive". |
| Extra cost (seconds spent on before-runs, cache hit rate) | Is it worth running on every revision? | Operator | Cheap: one number on `/health`, not a panel. |
| Trend over time | "Are we getting better?" | Managers | **No**, until the per-agent rate shows something worth tracking. |

---

## 6. Recommended first slice

Scope: **bun, vitest/jest and pytest only, file plus test-case level, no dashboard.**

1. Structured results: add a JUnit reporter flag for those runners in `buildShardCommand`, and parse each test's
   `{id, status, failureKind (failure|error), message, file, line}` into an optional `ShardResult.tests`.
   (Bump the cache key `v` in `cache.ts:42`.)
2. Overlay: a `SnapshotStore.forkOverlay(base, files)` that does not bump `latest_revision_id` and marks the revision synthetic.
3. Orchestrator `verifyTests`: choose before/after (§2.1), build `testDelta`, build the overlay, run both, classify (§2.4) using
   signals 1, 2 and 4 from §2.5.
4. MCP `verify_tests` with the text block and structured result from §3, plus a line in `AGENT.md`.
5. Write each verdict to a `test_verdicts` table so the badge and list (§5) can be added later without migrating data.

Measure success on ~20 real agent fix sessions: what share of agent-written regression tests are `passes_on_both`
or `fails_wrong_reason`, and how often the agent fixes them after reading the response.

---

## 7. Open questions for you

1. **What is "before" by default?** The immediate parent, the last revision before the first source edit, or the upload root?
   (My recommendation is the last revision before the first source edit, with an override.)
2. **Should it block or warn?** Should `ok=false` on `passes_on_both` apply only when `intent: "fix"`, or always?
3. ~~Test-support files in the overlay?~~ **Decided:** fixtures, conftest, testdata and helpers yes; snapshot files no.
4. **Should the hint be required?** Should `verify_tests` insist on `expect` for `intent: "fix"`? It is the strongest signal, but it adds friction.
5. ~~Where should the dashboard live?~~ **Decided:** a GitHub check run first, a testfaf page later.
6. **Actor identity:** add an `actor` field to every request, or derive one from the bearer token?
7. **Should it run automatically?** Should `run_test mode:"all"` trigger `verify_tests` when a revision adds tests, or only on explicit calls?
