# snaptest

Fast, sharded, snapshot-cached test execution API & MCP server for coding agents — built with **Effect v4 + TypeScript (Bun)** and real **Firecracker KVM microVM snapshots**.

## 3-Verb Agent API & MCP

- `POST /v0/upload_test` — snapshot inline `files`, `sourceDir`, or `gitUrl`; auto-detects runner (`bun`, `vitest`, `playwright`, `jest`, `node-test`, `pytest`, `cargo-nextest`, `cargo-test`, `go-test`) and discovers test files.
- `POST /v0/modify_test` — fork an immutable revision with updated `files`, `deletePaths`, or unified git `patch` (works for both app code and tests).
- `POST /v0/run_test` — execute `all`, `affected` (reverse import-graph selection), or explicit `files` across parallel shards with content-addressed SQLite shard caching and pluggable isolation (`process`, `namespace`, `firecracker`).
- `POST /mcp` — Streamable HTTP JSON-RPC MCP endpoint exposing `upload_test`, `modify_test`, and `run_test`.
- `GET /health` & `GET /openapi.json`.

See [AGENT.md](./AGENT.md) for copy-paste coding-agent & MCP instructions.

## Quickstart

```bash
bun install
bun run typecheck
bun test
bun run serve
```

## Firecracker KVM MicroVMs (Linux `/dev/kvm`, zero sudo)

1. Download `firecracker` (`x86_64`) and a Firecracker `vmlinux` kernel into `.snaptest/firecracker/bin/firecracker` and `.snaptest/firecracker/images/vmlinux`.
2. Build the read-only Alpine + Bun + static `AF_VSOCK` PID 1 guest image:
   ```bash
   bash scripts/build-firecracker-rootfs.sh
   ```
3. Run tests with `"isolation": "firecracker"` — the first run captures a base RAM+vCPU snapshot, and subsequent parallel shards restore via CoW `mmap` + `virtio-vsock` in ~100–250ms.

## License

MIT
