#!/usr/bin/env bun
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { defaultSnaptestConfig } from "./config.ts";
import type { IsolationMode, RunnerKind } from "./schema.ts";
import { makeCoreServicesLayer, makeServerLayer } from "./server.ts";
import { TestOrchestrator } from "./services/orchestrator.ts";

const args = process.argv.slice(2);
const command = args[0] ?? "help";

const flagValue = (name: string): string | undefined => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
};

const hasFlag = (name: string): boolean => args.includes(name);

if (command === "serve") {
  const host = flagValue("--host");
  const portRaw = flagValue("--port");
  const dataDir = flagValue("--data-dir");
  const cfg = defaultSnaptestConfig({
    ...(host ? { host } : {}),
    ...(portRaw ? { port: Number(portRaw) } : {}),
    ...(dataDir ? { dataDir } : {}),
  });

  console.log(
    `[snaptest] listening on http://${cfg.host}:${cfg.port} (MCP: /mcp, OpenAPI: /openapi.json, data: ${cfg.dataDir})`,
  );

  await Effect.runPromise(
    Layer.launch(makeServerLayer(cfg)) as Effect.Effect<never, unknown>,
  );
} else if (command === "upload") {
  const targetDir = args[1];
  if (!targetDir) {
    console.error("Usage: snaptest upload <dir> [--runner <kind>]");
    process.exit(1);
  }
  const runner = flagValue("--runner") as RunnerKind | undefined;
  const program = Effect.gen(function* () {
    const orchestrator = yield* TestOrchestrator;
    return yield* orchestrator.uploadTest({
      sourceDir: Path.resolve(targetDir),
      ...(runner ? { runner } : {}),
    });
  }).pipe(Effect.provide(makeCoreServicesLayer()));

  const res = await Effect.runPromise(program);
  console.log(JSON.stringify(res, null, 2));
} else if (command === "run") {
  const targetDir = args[1];
  if (!targetDir) {
    console.error(
      "Usage: snaptest run <dir> [--shards N] [--runner <kind>] [--isolation process|namespace|firecracker] [--no-cache] [--filter <pattern>]",
    );
    process.exit(1);
  }
  const shardsRaw = flagValue("--shards");
  const runner = flagValue("--runner") as RunnerKind | undefined;
  const isolation = flagValue("--isolation") as IsolationMode | undefined;
  const filter = flagValue("--filter");
  const noCache = hasFlag("--no-cache");

  const program = Effect.gen(function* () {
    const orchestrator = yield* TestOrchestrator;
    const uploaded = yield* orchestrator.uploadTest({
      sourceDir: Path.resolve(targetDir),
      ...(runner ? { runner } : {}),
    });
    const run = yield* orchestrator.runTest({
      workspaceId: uploaded.workspaceId,
      ...(shardsRaw ? { shards: Number(shardsRaw) } : {}),
      ...(runner ? { runner } : {}),
      ...(isolation ? { isolation } : {}),
      ...(filter ? { filter } : {}),
      ...(noCache ? { noCache } : {}),
    });
    return { uploaded, run };
  }).pipe(Effect.provide(makeCoreServicesLayer()));

  const { uploaded, run } = await Effect.runPromise(program);
  console.log(
    JSON.stringify(
      {
        workspaceId: uploaded.workspaceId,
        runner: run.runner,
        ok: run.ok,
        passed: run.passed,
        failed: run.failed,
        skipped: run.skipped,
        shards: run.shards.length,
        cachedShards: run.cachedShards,
        wallTimeMs: run.wallTimeMs,
        summedShardMs: run.summedShardMs,
        speedup:
          run.wallTimeMs > 0
            ? Number((run.summedShardMs / run.wallTimeMs).toFixed(2))
            : 1,
      },
      null,
      2,
    ),
  );
  if (!run.ok) process.exit(1);
} else {
  console.log(`snaptest v0 — fast, sharded, snapshot-cached test API & MCP

Commands:
  snaptest serve [--host 127.0.0.1] [--port 8787] [--data-dir <path>]
  snaptest upload <dir> [--runner <kind>]
  snaptest run <dir> [--shards N] [--runner <kind>] [--no-cache] [--filter <pat>]
`);
}
