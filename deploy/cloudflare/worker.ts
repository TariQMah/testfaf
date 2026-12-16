/**
 * Deployable Cloudflare Worker + Cloudflare Sandbox SDK runner for `testfaf`.
 *
 * Each `/v0/exec` call wakes or reuses a Firecracker-backed Sandbox Durable Object,
 * writes the minimal shard files into `/work`, executes the test command with timeout,
 * and returns structured `{ exitCode, stdout, stderr, durationMs, timedOut }`.
 *
 * Deploy with:
 *   cd deploy/cloudflare && bun install && bunx wrangler deploy
 * Then point testfaf at it:
 *   TESTFAF_CF_SANDBOX_URL=https://testfaf-sandbox.<account>.workers.dev \
 *   TESTFAF_CF_SANDBOX_TOKEN=<secret> \
 *   TESTFAF_ISOLATION=cloudflare \
 *   bun run serve
 */
import { getSandbox, Sandbox } from "@cloudflare/sandbox";

export { Sandbox };

interface Env {
  Sandbox: DurableObjectNamespace<Sandbox>;
  SANDBOX_TOKEN?: string;
}

interface ExecPayload {
  shardId?: string;
  cmd: Array<string>;
  env?: Record<string, string>;
  timeoutMs?: number;
  files?: Array<{ path: string; contentBase64: string }>;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const shellQuote = (arg: string): string =>
  `'${arg.replace(/'/g, "'\\''")}'`;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return json({ ok: true, backend: "cloudflare-sandbox" });
    }

    if (url.pathname !== "/v0/exec" || request.method !== "POST") {
      return json({ error: "Not found" }, 404);
    }

    if (env.SANDBOX_TOKEN) {
      const auth = request.headers.get("authorization") ?? "";
      if (auth !== `Bearer ${env.SANDBOX_TOKEN}`) {
        return json({ error: "Unauthorized" }, 401);
      }
    }

    let payload: ExecPayload;
    try {
      payload = (await request.json()) as ExecPayload;
    } catch {
      return json({ error: "Invalid JSON payload" }, 400);
    }

    if (!Array.isArray(payload.cmd) || payload.cmd.length === 0) {
      return json({ error: "`cmd` must be a non-empty string array" }, 400);
    }

    const shardId = payload.shardId || crypto.randomUUID();
    const sandbox = getSandbox(env.Sandbox, `shard-${shardId}`);
    const workDir = `/tmp/testfaf-${shardId}`;
    const startedAt = Date.now();

    try {
      await sandbox.exec(`rm -rf ${shellQuote(workDir)} && mkdir -p ${shellQuote(workDir)}`);

      for (const f of payload.files ?? []) {
        if (!f.path || f.path.startsWith("/") || f.path.includes("..")) continue;
        const abs = `${workDir}/${f.path}`;
        const dir = abs.slice(0, abs.lastIndexOf("/"));
        await sandbox.exec(`mkdir -p ${shellQuote(dir)}`);
        const decoded = atob(f.contentBase64);
        await sandbox.writeFile(abs, decoded);
      }

      const envPrefix = Object.entries(payload.env ?? {})
        .map(([k, v]) => `${k}=${shellQuote(v)}`)
        .join(" ");
      const cmdLine = payload.cmd.map(shellQuote).join(" ");
      const fullCmd = `cd ${shellQuote(workDir)} && ${envPrefix ? `${envPrefix} ` : ""}${cmdLine}`;

      const result = await sandbox.exec(fullCmd, {
        timeout: payload.timeoutMs ?? 60000,
      });

      return json({
        exitCode: result.exitCode,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        durationMs: Date.now() - startedAt,
        timedOut: result.exitCode === 124,
      });
    } catch (err) {
      return json(
        {
          exitCode: 1,
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - startedAt,
          timedOut: false,
        },
        200,
      );
    } finally {
      await sandbox.exec(`rm -rf ${shellQuote(workDir)}`).catch(() => {});
    }
  },
};
