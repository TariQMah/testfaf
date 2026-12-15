import * as Os from "node:os";
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import { SnaptestApi } from "./api/http-api.ts";
import { McpRoutesLive } from "./api/mcp.ts";
import {
  isFirecrackerAvailable,
  makeSnaptestConfigLayer,
  SnaptestConfig,
  type SnaptestConfigData,
} from "./config.ts";
import { SandboxBackendLive } from "./sandbox/backend.ts";
import { SqliteResultCacheLive } from "./services/cache.ts";
import { RunnerDetectorLive } from "./services/detector.ts";
import { DependencyGraphLive } from "./services/graph.ts";
import {
  TestOrchestrator,
  TestOrchestratorLive,
} from "./services/orchestrator.ts";
import {
  LocalSnapshotStoreLive,
  SnapshotStore,
  SnaptestDbLive,
} from "./services/snapshot-store.ts";
import { ResultCache } from "./services/cache.ts";

export const SnaptestHandlersLive = HttpApiBuilder.group(
  SnaptestApi,
  "Snaptest",
  (handlers) =>
    handlers
      .handle("health", () =>
        Effect.gen(function* () {
          const cfg = yield* SnaptestConfig;
          const store = yield* SnapshotStore;
          const cache = yield* ResultCache;
          const [workspaceCount, cachedShardCount] = yield* Effect.all([
            store.countWorkspaces(),
            cache.count(),
          ]);
          return {
            ok: true,
            service: "snaptest",
            version: "0.1.0",
            runtime: `bun-${Bun.version}`,
            cpus: Os.cpus().length,
            defaultIsolation: cfg.defaultIsolation,
            firecrackerAvailable: isFirecrackerAvailable(cfg),
            workspaceCount,
            cachedShardCount,
          };
        }),
      )
      .handle("uploadTest", ({ payload }) =>
        Effect.gen(function* () {
          const orchestrator = yield* TestOrchestrator;
          return yield* orchestrator.uploadTest(payload).pipe(
            Effect.catchTags({
              InvalidInputError: () =>
                Effect.fail(new HttpApiError.BadRequest()),
              InvalidPathError: () =>
                Effect.fail(new HttpApiError.BadRequest()),
              SnapshotStoreError: () =>
                Effect.fail(new HttpApiError.InternalServerError()),
            }),
          );
        }),
      )
      .handle("modifyTest", ({ payload }) =>
        Effect.gen(function* () {
          const orchestrator = yield* TestOrchestrator;
          return yield* orchestrator.modifyTest(payload).pipe(
            Effect.catchTags({
              WorkspaceNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              RevisionNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              InvalidInputError: () =>
                Effect.fail(new HttpApiError.BadRequest()),
              InvalidPathError: () =>
                Effect.fail(new HttpApiError.BadRequest()),
              PatchApplyError: () => Effect.fail(new HttpApiError.BadRequest()),
              SnapshotStoreError: () =>
                Effect.fail(new HttpApiError.InternalServerError()),
            }),
          );
        }),
      )
      .handle("runTest", ({ payload }) =>
        Effect.gen(function* () {
          const orchestrator = yield* TestOrchestrator;
          return yield* orchestrator.runTest(payload).pipe(
            Effect.catchTags({
              WorkspaceNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              RevisionNotFound: () => Effect.fail(new HttpApiError.NotFound()),
              SandboxError: () =>
                Effect.fail(new HttpApiError.InternalServerError()),
            }),
          );
        }),
      )
      .handle("getWorkspace", ({ params }) =>
        Effect.gen(function* () {
          const store = yield* SnapshotStore;
          return yield* store.getWorkspaceSummary(params.workspaceId).pipe(
            Effect.catchTag("WorkspaceNotFound", () =>
              Effect.fail(new HttpApiError.NotFound()),
            ),
          );
        }),
      ),
);

export const makeCoreServicesLayer = (
  overrides?: Partial<SnaptestConfigData>,
) => {
  const configLayer = makeSnaptestConfigLayer(overrides);
  const dbLayer = SnaptestDbLive.pipe(Layer.provide(configLayer));
  const detectorLayer = RunnerDetectorLive;
  const graphLayer = DependencyGraphLive;
  const cacheLayer = SqliteResultCacheLive.pipe(Layer.provide(dbLayer));
  const sandboxLayer = SandboxBackendLive.pipe(Layer.provide(configLayer));
  const storeLayer = LocalSnapshotStoreLive.pipe(
    Layer.provide(Layer.mergeAll(configLayer, dbLayer, detectorLayer)),
  );
  const orchestratorLayer = TestOrchestratorLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        configLayer,
        storeLayer,
        detectorLayer,
        graphLayer,
        cacheLayer,
        sandboxLayer,
      ),
    ),
  );

  return Layer.mergeAll(
    configLayer,
    dbLayer,
    detectorLayer,
    graphLayer,
    cacheLayer,
    sandboxLayer,
    storeLayer,
    orchestratorLayer,
  );
};

export const makeAppRoutesLayer = (overrides?: Partial<SnaptestConfigData>) => {
  const core = makeCoreServicesLayer(overrides);
  const apiLayer = HttpApiBuilder.layer(SnaptestApi, {
    openapiPath: "/openapi.json",
  }).pipe(Layer.provide(SnaptestHandlersLive));

  return Layer.mergeAll(apiLayer, McpRoutesLive).pipe(
    HttpRouter.provideRequest(core),
    Layer.provide(core),
  );
};

export const makeWebHandler = (overrides?: Partial<SnaptestConfigData>) => {
  const core = makeCoreServicesLayer(overrides);
  return HttpRouter.toWebHandler(
    makeAppRoutesLayer(overrides).pipe(
      Layer.provide(Layer.mergeAll(core, BunHttpServer.layerHttpServices)),
    ),
    { disableLogger: true },
  );
};

export const makeServerLayer = (overrides?: Partial<SnaptestConfigData>) => {
  const host = overrides?.host ?? process.env.SNAPTEST_HOST ?? "127.0.0.1";
  const port = overrides?.port ?? Number(process.env.SNAPTEST_PORT ?? "8787");
  return HttpRouter.serve(makeAppRoutesLayer(overrides)).pipe(
    Layer.provide(
      BunHttpServer.layer({
        hostname: host,
        port,
        idleTimeout: 120,
      }),
    ),
  );
};
