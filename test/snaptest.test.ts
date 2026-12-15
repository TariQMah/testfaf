import { afterEach, describe, expect, test } from "bun:test";
import * as Crypto from "node:crypto";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { defaultSnaptestConfig, isFirecrackerAvailable } from "../src/config.ts";
import { makeWebHandler } from "../src/server.ts";
import { RunnerDetector, RunnerDetectorLive } from "../src/services/detector.ts";

const tempDirs: Array<string> = [];

const makeTempDir = (prefix: string): string => {
  const dir = Path.join(
    Os.tmpdir(),
    `${prefix}-${Crypto.randomBytes(5).toString("hex")}`,
  );
  Fs.mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("RunnerDetector auto-detection", () => {
  const detect = (files: Record<string, string>) => {
    const dir = makeTempDir("snaptest-detect");
    for (const [rel, content] of Object.entries(files)) {
      const abs = Path.join(dir, rel);
      Fs.mkdirSync(Path.dirname(abs), { recursive: true });
      Fs.writeFileSync(abs, content, "utf-8");
    }
    return Effect.runPromise(
      Effect.gen(function* () {
        const detector = yield* RunnerDetector;
        return yield* detector.detect(dir);
      }).pipe(Effect.provide(RunnerDetectorLive)),
    );
  };

  test("detects vitest", async () => {
    const res = await detect({
      "package.json": JSON.stringify({ devDependencies: { vitest: "^3.0.0" } }),
      "vitest.config.ts": "export default {};",
      "src/math.test.ts": "export {};",
    });
    expect(res.kind).toBe("vitest");
    expect(res.testFiles).toEqual(["src/math.test.ts"]);
  });

  test("detects playwright", async () => {
    const res = await detect({
      "package.json": JSON.stringify({
        devDependencies: { "@playwright/test": "^1.50.0" },
      }),
      "playwright.config.ts": "export default {};",
      "e2e/login.spec.ts": "export {};",
    });
    expect(res.kind).toBe("playwright");
    expect(res.testFiles).toEqual(["e2e/login.spec.ts"]);
  });

  test("detects pytest", async () => {
    const res = await detect({
      "pyproject.toml": "[tool.pytest.ini_options]\n",
      "tests/test_billing.py": "def test_ok(): assert True\n",
    });
    expect(res.kind).toBe("pytest");
    expect(res.testFiles).toEqual(["tests/test_billing.py"]);
  });

  test("detects go-test by package dir", async () => {
    const res = await detect({
      "go.mod": "module example.com/demo\n",
      "pkg/math/add_test.go": "package math\n",
    });
    expect(res.kind).toBe("go-test");
    expect(res.testFiles).toEqual(["./pkg/math"]);
  });

  test("detects bun test", async () => {
    const res = await detect({
      "bunfig.toml": "[test]\n",
      "test/a.test.ts": `import { test, expect } from "bun:test"; test("ok", () => expect(1).toBe(1));`,
    });
    expect(res.kind).toBe("bun");
    expect(res.testFiles).toEqual(["test/a.test.ts"]);
  });
});

describe("snaptest HTTP + MCP end-to-end", () => {
  test("upload_test -> run_test -> shard cache hit -> modify_test (affected) -> patch", async () => {
    const dataDir = makeTempDir("snaptest-e2e");
    const web = makeWebHandler({ dataDir, maxConcurrency: 4 });

    try {
      // 1. Health & OpenAPI
      const healthRes = await web.handler(new Request("http://local/health"));
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; service: string };
      expect(health.ok).toBe(true);
      expect(health.service).toBe("snaptest");

      const openapiRes = await web.handler(
        new Request("http://local/openapi.json"),
      );
      expect(openapiRes.status).toBe(200);

      // 2. Upload inline workspace with 2 independent modules + tests
      const uploadRes = await web.handler(
        new Request("http://local/v0/upload_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "demo-math",
            files: {
              "src/add.ts": "export const add = (a: number, b: number) => a + b;\n",
              "src/mul.ts": "export const mul = (a: number, b: number) => a * b;\n",
              "test/add.test.ts": `import { test, expect } from "bun:test";\nimport { add } from "../src/add.ts";\ntest("adds", () => expect(add(2, 3)).toBe(5));\n`,
              "test/mul.test.ts": `import { test, expect } from "bun:test";\nimport { mul } from "../src/mul.ts";\ntest("multiplies", () => expect(mul(3, 4)).toBe(12));\n`,
            },
          }),
        }),
      );
      expect(uploadRes.status).toBe(200);
      const uploaded = (await uploadRes.json()) as {
        workspaceId: string;
        revisionId: string;
        detected: { kind: string; testFiles: Array<string> };
      };
      expect(uploaded.detected.kind).toBe("bun");
      expect(uploaded.detected.testFiles).toEqual([
        "test/add.test.ts",
        "test/mul.test.ts",
      ]);

      // 3. First run (cold, 2 parallel shards)
      const run1Res = await web.handler(
        new Request("http://local/v0/run_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: uploaded.workspaceId,
            shards: 2,
          }),
        }),
      );
      expect(run1Res.status).toBe(200);
      const run1 = (await run1Res.json()) as {
        ok: boolean;
        passed: number;
        failed: number;
        cachedShards: number;
        executedShards: number;
      };
      expect(run1.ok).toBe(true);
      expect(run1.passed).toBe(2);
      expect(run1.failed).toBe(0);
      expect(run1.cachedShards).toBe(0);
      expect(run1.executedShards).toBe(2);

      // 4. Second run (identical snapshot -> 100% cache hit)
      const run2Res = await web.handler(
        new Request("http://local/v0/run_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: uploaded.workspaceId,
            shards: 2,
          }),
        }),
      );
      const run2 = (await run2Res.json()) as {
        ok: boolean;
        cachedShards: number;
        executedShards: number;
      };
      expect(run2.ok).toBe(true);
      expect(run2.cachedShards).toBe(2);
      expect(run2.executedShards).toBe(0);

      // 5. Modify only src/add.ts to break add -> affected mode runs ONLY test/add.test.ts
      const modRes = await web.handler(
        new Request("http://local/v0/modify_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: uploaded.workspaceId,
            files: {
              "src/add.ts": "export const add = (a: number, b: number) => a - b;\n",
            },
          }),
        }),
      );
      expect(modRes.status).toBe(200);
      const mod = (await modRes.json()) as {
        revisionId: string;
        changedFiles: Array<string>;
      };
      expect(mod.changedFiles).toEqual(["src/add.ts"]);

      const affectedRes = await web.handler(
        new Request("http://local/v0/run_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: uploaded.workspaceId,
            mode: "affected",
          }),
        }),
      );
      const affected = (await affectedRes.json()) as {
        ok: boolean;
        failed: number;
        totalTestsSelected: number;
        totalTestsInRepo: number;
      };
      expect(affected.ok).toBe(false);
      expect(affected.failed).toBeGreaterThanOrEqual(1);
      expect(affected.totalTestsSelected).toBe(1);
      expect(affected.totalTestsInRepo).toBe(2);

      // 6. Fix via unified git diff patch and verify green!
      const fixPatch = [
        "--- a/src/add.ts",
        "+++ b/src/add.ts",
        "@@ -1 +1 @@",
        "-export const add = (a: number, b: number) => a - b;",
        "+export const add = (a: number, b: number) => a + b;",
        "",
      ].join("\n");

      const patchRes = await web.handler(
        new Request("http://local/v0/modify_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: uploaded.workspaceId,
            patch: fixPatch,
          }),
        }),
      );
      expect(patchRes.status).toBe(200);

      const greenRes = await web.handler(
        new Request("http://local/v0/run_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: uploaded.workspaceId,
            mode: "affected",
          }),
        }),
      );
      const green = (await greenRes.json()) as { ok: boolean; passed: number };
      expect(green.ok).toBe(true);
      expect(green.passed).toBe(1);

      // 7. Reject path traversal
      const badPathRes = await web.handler(
        new Request("http://local/v0/modify_test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            workspaceId: uploaded.workspaceId,
            files: { "../escape.txt": "nope" },
          }),
        }),
      );
      expect(badPathRes.status).toBe(400);
    } finally {
      await web.dispose();
    }
  });

  test("parallel sharding runs 4 slow test files concurrently", async () => {
    const dataDir = makeTempDir("snaptest-shard");
    const web = makeWebHandler({ dataDir, maxConcurrency: 4 });

    try {
      const files: Record<string, string> = {};
      for (let i = 1; i <= 4; i++) {
        files[`test/slow_${i}.test.ts`] = `
          import { test, expect } from "bun:test";
          test("slow ${i}", async () => {
            await Bun.sleep(180);
            expect(${i}).toBe(${i});
          });
        `;
      }
      const upload = (await (
        await web.handler(
          new Request("http://local/v0/upload_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "parallel-4", files }),
          }),
        )
      ).json()) as { workspaceId: string };

      const run = (await (
        await web.handler(
          new Request("http://local/v0/run_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              workspaceId: upload.workspaceId,
              shards: 4,
              noCache: true,
            }),
          }),
        )
      ).json()) as {
        ok: boolean;
        passed: number;
        wallTimeMs: number;
        summedShardMs: number;
        shards: Array<unknown>;
      };

      expect(run.ok).toBe(true);
      expect(run.passed).toBe(4);
      expect(run.shards.length).toBe(4);
      // 4 x ~180ms shards should execute in parallel so summedShardMs > wallTimeMs * 1.8
      expect(run.summedShardMs).toBeGreaterThan(run.wallTimeMs * 1.8);
    } finally {
      await web.dispose();
    }
  });

  test("MCP /mcp exposes upload_test, modify_test, and run_test", async () => {
    const dataDir = makeTempDir("snaptest-mcp");
    const web = makeWebHandler({ dataDir, maxConcurrency: 2 });

    try {
      const listRes = (await (
        await web.handler(
          new Request("http://local/mcp", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
            }),
          }),
        )
      ).json()) as { result: { tools: Array<{ name: string }> } };

      expect(listRes.result.tools.map((t) => t.name)).toEqual([
        "upload_test",
        "modify_test",
        "run_test",
      ]);

      const upRes = (await (
        await web.handler(
          new Request("http://local/mcp", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: {
                name: "upload_test",
                arguments: {
                  files: {
                    "t.test.ts": `import { test, expect } from "bun:test"; test("mcp", () => expect(2 + 2).toBe(4));`,
                  },
                },
              },
            }),
          }),
        )
      ).json()) as { result: { structuredContent: { workspaceId: string } } };

      const runRes = (await (
        await web.handler(
          new Request("http://local/mcp", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: {
                name: "run_test",
                arguments: {
                  workspaceId: upRes.result.structuredContent.workspaceId,
                },
              },
            }),
          }),
        )
      ).json()) as {
        result: { structuredContent: { ok: boolean; passed: number } };
      };

      expect(runRes.result.structuredContent.ok).toBe(true);
      expect(runRes.result.structuredContent.passed).toBe(1);
    } finally {
      await web.dispose();
    }
  });

  test("Firecracker KVM snapshot restores parallel isolated microVMs (when /dev/kvm + images exist)", async () => {
    const fcProbe = defaultSnaptestConfig();
    if (!isFirecrackerAvailable(fcProbe)) {
      return;
    }

    const dataDir = Path.resolve(
      import.meta.dir,
      "..",
      ".snaptest",
      "fc-data",
    );
    const web = makeWebHandler({ dataDir, maxConcurrency: 4 });

    try {
      const files: Record<string, string> = {};
      for (let i = 1; i <= 4; i++) {
        files[`test/kvm_${i}.test.ts`] = `
          import { test, expect } from "bun:test";
          import * as Os from "node:os";
          test("kvm shard ${i}", () => {
            expect(Os.release().startsWith("6.1.")).toBe(true);
            expect(${i} * 10).toBe(${i * 10});
          });
        `;
      }

      const up = (await (
        await web.handler(
          new Request("http://local/v0/upload_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "kvm-4-shards", files }),
          }),
        )
      ).json()) as { workspaceId: string };

      const run = (await (
        await web.handler(
          new Request("http://local/v0/run_test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              workspaceId: up.workspaceId,
              shards: 4,
              isolation: "firecracker",
              noCache: true,
            }),
          }),
        )
      ).json()) as {
        ok: boolean;
        isolation: string;
        passed: number;
        failed: number;
        shards: Array<unknown>;
        wallTimeMs: number;
      };

      expect(run.ok).toBe(true);
      expect(run.isolation).toBe("firecracker");
      expect(run.passed).toBe(4);
      expect(run.failed).toBe(0);
      expect(run.shards.length).toBe(4);
      expect(run.wallTimeMs).toBeLessThan(3000);
    } finally {
      await web.dispose();
    }
  });
});
