# Using `snaptest` (Agent & MCP Instructions)

Drop this file into your coding agent’s instructions (`AGENTS.md`, `CLAUDE.md`, or a custom skill) to give it sub-second, Firecracker-isolated test execution.

## 1. Start & Connect

Start the server once:
```bash
bun run serve
# Listening on http://127.0.0.1:8787
# MCP: http://127.0.0.1:8787/mcp | OpenAPI: http://127.0.0.1:8787/openapi.json
```

Register the Streamable HTTP MCP server in your agent client:
```json
{
  "mcpServers": {
    "snaptest": {
      "url": "http://127.0.0.1:8787/mcp"
    }
  }
}
```

## 2. The 3-Tool Agent Loop

Only 3 tools exist — **never guess test runner flags or shell out to slow CI**:

1. **`upload_test`** *(once per repo/session)* — Snapshots the repo and auto-detects the runner (`bun`, `vitest`, `playwright`, `jest`, `pytest`, `go-test`, `cargo-nextest`) + all test files. Save the returned `workspaceId`.
2. **`modify_test`** *(after each edit)* — Sends only your changed `files`, `deletePaths`, or unified git `patch` (works for both **app code** and **tests**). Forks an immutable `revisionId` without touching the base snapshot.
3. **`run_test`** *(tight loop + final gate)* — Runs parallel shards with content-addressed caching:
   - During iteration: pass `mode: "affected"` (runs only tests impacted by your edit).
   - Before finishing / PR: pass `mode: "all"` (full sharded suite).
   - Pass `isolation: "firecracker"` for real KVM microVM isolation (or `"process"` for local host speed).

## 3. Exact Payloads (MCP `tools/call` or HTTP `POST /v0/<tool>`)

### Upload a local repo or inline files
```json
// POST /v0/upload_test  (or MCP tool: upload_test)
{
  "name": "my-app",
  "sourceDir": "/abs/path/to/repo"
}
```
*(Or pass `"files": { "src/add.ts": "...", "test/add.test.ts": "..." }` or `"gitUrl": "https://..."`.)*

### Apply edits (code and/or tests)
```json
// POST /v0/modify_test  (or MCP tool: modify_test)
{
  "workspaceId": "ws_abc123",
  "files": {
    "src/add.ts": "export const add = (a: number, b: number) => a + b;\n"
  }
}
```
*(Or pass `"patch": "<unified git diff>"` and/or `"deletePaths": ["old.test.ts"]`.)*

### Run tests fast
```json
// POST /v0/run_test  (or MCP tool: run_test)
{
  "workspaceId": "ws_abc123",
  "mode": "affected",
  "isolation": "firecracker",
  "shards": 8
}
```

## 4. Agent Rules of Thumb
- **Upload once, reuse `workspaceId`:** never re-upload the whole repo between edits; always use `modify_test`.
- **Iterate with `mode: "affected"`:** skips 95–99% of untouched tests via reverse import graph.
- **Keep caching on:** omit `noCache` so unchanged shards return in ~1ms (`cached: true`); only set `noCache: true` when diagnosing flaky tests.
- **Read structured failures:** inspect `shards[].ok`, `shards[].failed`, and `shards[].stderr` to fix failing assertions, then loop `modify_test` → `run_test`.
