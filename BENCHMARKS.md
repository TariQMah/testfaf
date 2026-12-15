# `testfaf` Multi-Language Benchmarks

Real numbers measured on bare-metal **Dell PowerEdge R630** (`rmeh-r630`, 56 vCPU Xeon, 125 GB RAM) using `bun run bench:langs --shards 16 --files 16` (16 test files/packages with 150ms work per file unless noted; 8 for Maven & Playwright).

## 1. All 11 Languages & Runners on `rmeh-r630` (11/11 Passing)

| Language / Runner | Auto-Detected | Files / Passed | 1-Shard Baseline | Parallel Sharded | Speedup | Warm Cache |
|---|---|---:|---:|---:|---:|---:|
| **Go (`go test`)** | `go-test` | 16 / 16 | 7,410 ms | **455 ms** (16 shards) | **16.3x** | **1 ms** |
| **C/C++ (`ctest` / CMake)** | `ctest` | 16 / 16 | 2,502 ms | **176 ms** (16 shards) | **14.2x** | **1 ms** |
| **JS/TS (`bun test`)** | `bun` | 16 / 16 | 2,503 ms | **191 ms** (16 shards) | **13.1x** | **3 ms** |
| **Python (`pytest`)** | `pytest` | 16 / 16 | 3,283 ms | **494 ms** (16 shards) | **6.7x** | **1 ms** |
| **TS (`vitest`)** | `vitest` | 16 / 16 | 8,670 ms | **1,348 ms** (16 shards) | **6.4x** | **1 ms** |
| **JS (`jest`)** | `jest` | 16 / 16 | 4,647 ms | **1,405 ms** (16 shards) | **3.3x** | **1 ms** |
| **JS (`node --test`)** | `node-test` | 16 / 16 | 700 ms | **333 ms** (16 shards) | **2.1x** | **1 ms** |
| **Java (`mvn` JUnit 5)** | `maven` | 8 / 8 | 8,409 ms | **4,110 ms** (8 shards) | **2.1x** | **0 ms** |
| **E2E (`playwright` Chromium)** | `playwright` | 8 / 8 | 3,976 ms | **2,855 ms** (8 shards) | **1.4x** | **1 ms** |
| **Rust (`cargo-nextest`)** | `cargo-nextest` | 16 / 16 | 577 ms* | **682 ms** (8 shards) | 0.9x* | **1 ms** |
| **Zig (`zig build test`)** | `zig-test` | 16 / 16 | 17,818 ms (cold compile) | **69 ms** (warm) | — | **0 ms** |

*\*`cargo-nextest` already runs all 16 pre-archived test binaries concurrently across all 56 cores even on 1 shard; multi-shard partitioning pays off once suites span multiple hosts or Firecracker VMs.*

### Key Engineering Findings from Running on 56 Cores
- **Vitest worker explosion fixed:** without `--maxWorkers=1`, 16 shards on a 56-core host spawned 800+ nested Vite worker processes (`6.1s`); capping per-shard workers dropped it to **`1.35s` (6.4x speedup)**.
- **Cargo `target/` lock eliminated:** `cargo nextest archive --archive-file target/nextest.tar.zst` lets parallel Rust shards run lock-free.
- **JVM & Chromium cold starts dominate Java & Playwright:** Java Maven (4.1s) and Playwright Chromium (2.9s) spend ~80% of wall time booting the JVM / headless browser — confirming why **pre-warmed Firecracker RAM snapshots** are the highest-leverage next step.

## 2. Firecracker v1.18.0 KVM MicroVM Snapshots (`precision-3660`, `/dev/kvm`)

| Workload | Isolation | Parallel VMs | Wall Time | Speedup | Cached |
|---|---|---:|---:|---:|---:|
| 16-file Bun suite | Firecracker KVM (`6.1.155+`) | **16 VMs** | **157 ms** | **9.1x** | **0 ms** |
| `cal.com` 16-file sample | Firecracker KVM (`6.1.155+`) | **8 VMs** | **249 ms** | **5.2x** | **17 ms** |
| `next.js` 16-file sample | Firecracker KVM (`6.1.155+`) | **8 VMs** | **208 ms** | **2.6x** | **94 ms** |
| `posthog` 16-file sample | Firecracker KVM (`6.1.155+`) | **8 VMs** | **125 ms** | **3.7x** | **1 ms** |

*(Note: to run Firecracker KVM on `rmeh-r630` as `jhs`, grant `/dev/kvm` access via `sudo usermod -aG kvm jhs`.)*
