import * as Fs from "node:fs";
import * as Path from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { DetectedRunner, RunnerKind } from "../schema.ts";

export interface ShardCommand {
  readonly cmd: ReadonlyArray<string>;
  readonly env: Record<string, string>;
}

export interface ParsedTestCounts {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface RunnerDetectorService {
  readonly detect: (
    rootDir: string,
    override?: RunnerKind,
  ) => Effect.Effect<DetectedRunner>;
  readonly buildShardCommand: (opts: {
    readonly rootDir: string;
    readonly runner: RunnerKind;
    readonly files: ReadonlyArray<string>;
    readonly filter?: string;
    readonly shardIndex: number;
    readonly shardCount: number;
  }) => ShardCommand;
  readonly parseOutput: (
    runner: RunnerKind,
    stdout: string,
    stderr: string,
    exitCode: number,
  ) => ParsedTestCounts;
}

export class RunnerDetector extends Context.Service<
  RunnerDetector,
  RunnerDetectorService
>()("RunnerDetector") {}

const IGNORED_DIRS = new Set([
  ".git",
  ".github",
  "node_modules",
  ".next",
  ".turbo",
  "dist",
  "build",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  ".snaptest",
  "examples",
  "evals",
  "fixtures",
  "__fixtures__",
]);

export const walkFiles = (rootDir: string): Array<string> => {
  const results: Array<string> = [];
  const visit = (absDir: string, relDir: string) => {
    let entries: Array<Fs.Dirent>;
    try {
      entries = Fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = Path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        visit(abs, rel);
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  };
  visit(rootDir, "");
  results.sort();
  return results;
};

interface PackageJsonShape {
  readonly scripts?: Record<string, string>;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
}

const readPackageJson = (rootDir: string): PackageJsonShape | null => {
  const p = Path.join(rootDir, "package.json");
  if (!Fs.existsSync(p)) return null;
  try {
    return JSON.parse(Fs.readFileSync(p, "utf-8")) as PackageJsonShape;
  } catch {
    return null;
  }
};

const hasDep = (pkg: PackageJsonShape | null, name: string): boolean =>
  Boolean(pkg?.dependencies?.[name] ?? pkg?.devDependencies?.[name]);

const isJsTestFile = (rel: string): boolean =>
  /(?:^|\/)(?:__tests__\/.*\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs)|.*\.(?:test|spec)\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs))$/.test(
    rel,
  );

const isPlaywrightTestFile = (rel: string): boolean =>
  /(?:^|\/)(?:e2e|playwright|tests-e2e)\/.*\.(?:spec|test)\.(?:ts|js)$/.test(rel) ||
  /\.e2e\.(?:spec|test)\.(?:ts|js)$/.test(rel);

const isPythonTestFile = (rel: string): boolean =>
  /(?:^|\/)(?:test_.*\.py|.*_test\.py)$/.test(rel);

const isGoTestFile = (rel: string): boolean => /_test\.go$/.test(rel);

const isRustTestFile = (rel: string): boolean =>
  /(?:^|\/)tests\/.*\.rs$/.test(rel) || rel.endsWith(".rs");

const discoverTestsForRunner = (
  allFiles: ReadonlyArray<string>,
  kind: RunnerKind,
): Array<string> => {
  switch (kind) {
    case "playwright": {
      const e2e = allFiles.filter(isPlaywrightTestFile);
      return e2e.length > 0 ? e2e : allFiles.filter(isJsTestFile);
    }
    case "bun":
    case "vitest":
    case "jest":
    case "node-test":
      return allFiles.filter(isJsTestFile);
    case "pytest":
      return allFiles.filter(isPythonTestFile);
    case "go-test": {
      // Go shards cleanly by package directory containing *_test.go
      const pkgDirs = new Set<string>();
      for (const f of allFiles) {
        if (isGoTestFile(f)) {
          const dir = Path.posix.dirname(f);
          pkgDirs.add(dir === "." ? "./" : `./${dir}`);
        }
      }
      return Array.from(pkgDirs).sort();
    }
    case "cargo-nextest":
    case "cargo-test":
      return allFiles.filter(isRustTestFile);
  }
};

const localBin = (rootDir: string, bin: string): string => {
  const candidate = Path.join(rootDir, "node_modules", ".bin", bin);
  return Fs.existsSync(candidate) ? candidate : bin;
};

const previewCommand = (kind: RunnerKind): string => {
  switch (kind) {
    case "bun":
      return "bun test <shard-files>";
    case "vitest":
      return "vitest run <shard-files>";
    case "playwright":
      return "playwright test <shard-files>";
    case "jest":
      return "jest --runInBand <shard-files>";
    case "node-test":
      return "node --test <shard-files>";
    case "pytest":
      return "pytest -q <shard-files>";
    case "cargo-nextest":
      return "cargo nextest run";
    case "cargo-test":
      return "cargo test";
    case "go-test":
      return "go test <shard-pkgs>";
  }
};

const detectRunnerSync = (
  rootDir: string,
  override?: RunnerKind,
): DetectedRunner => {
  const allFiles = walkFiles(rootDir);
  const fileSet = new Set(allFiles);
  const pkg = readPackageJson(rootDir);

  if (override) {
    return {
      kind: override,
      confidence: 1,
      reason: "Explicit runner override",
      commandPreview: previewCommand(override),
      supportsSharding: override !== "cargo-test",
      testFiles: discoverTestsForRunner(allFiles, override),
    };
  }

  const testScript = pkg?.scripts?.test ?? "";
  const hasRootVitestConfig = allFiles.some((f) =>
    /^vitest\.config\.(ts|js|mts|mjs|cts|cjs)$/.test(f),
  );
  const hasRootJestConfig = allFiles.some((f) =>
    /^jest\.config\.(ts|js|mjs|cjs|json)$/.test(f),
  );
  const hasRootPlaywrightConfig = allFiles.some((f) =>
    /^playwright\.config\.(ts|js|mjs|cjs)$/.test(f),
  );

  // 0. Strongest signal: explicit root `scripts.test`
  if (testScript.includes("vitest")) {
    return {
      kind: "vitest",
      confidence: 0.99,
      reason: "Root package.json scripts.test runs vitest",
      commandPreview: previewCommand("vitest"),
      supportsSharding: true,
      testFiles: discoverTestsForRunner(allFiles, "vitest"),
    };
  }
  if (testScript.includes("jest")) {
    return {
      kind: "jest",
      confidence: 0.99,
      reason: "Root package.json scripts.test runs jest",
      commandPreview: previewCommand("jest"),
      supportsSharding: true,
      testFiles: discoverTestsForRunner(allFiles, "jest"),
    };
  }
  if (testScript.includes("bun test")) {
    return {
      kind: "bun",
      confidence: 0.99,
      reason: "Root package.json scripts.test runs bun test",
      commandPreview: previewCommand("bun"),
      supportsSharding: true,
      testFiles: discoverTestsForRunner(allFiles, "bun"),
    };
  }

  // 1. Playwright (explicit root config + @playwright/test without unit runner)
  if (hasRootPlaywrightConfig && hasDep(pkg, "@playwright/test")) {
    const pwFiles = discoverTestsForRunner(allFiles, "playwright");
    if (pwFiles.length > 0 && !hasRootVitestConfig && !hasRootJestConfig && !hasDep(pkg, "vitest")) {
      return {
        kind: "playwright",
        confidence: 0.96,
        reason: "Found root playwright.config.* and @playwright/test",
        commandPreview: previewCommand("playwright"),
        supportsSharding: true,
        testFiles: pwFiles,
      };
    }
  }

  // 2. Vitest
  if (hasRootVitestConfig || hasDep(pkg, "vitest")) {
    return {
      kind: "vitest",
      confidence: 0.97,
      reason: hasRootVitestConfig
        ? "Found root vitest.config.*"
        : "Found vitest in package.json",
      commandPreview: previewCommand("vitest"),
      supportsSharding: true,
      testFiles: discoverTestsForRunner(allFiles, "vitest"),
    };
  }

  // 3. Bun test (bun.lock / bunfig.toml / imports bun:test)
  const hasBunSignal =
    fileSet.has("bun.lock") ||
    fileSet.has("bun.lockb") ||
    fileSet.has("bunfig.toml") ||
    allFiles.some((f) => {
      if (!isJsTestFile(f)) return false;
      try {
        return Fs.readFileSync(Path.join(rootDir, f), "utf-8").includes("bun:test");
      } catch {
        return false;
      }
    });
  if (hasBunSignal) {
    return {
      kind: "bun",
      confidence: 0.96,
      reason: "Found bun:test / bun.lock / bunfig.toml",
      commandPreview: previewCommand("bun"),
      supportsSharding: true,
      testFiles: discoverTestsForRunner(allFiles, "bun"),
    };
  }

  // 4. Jest
  if (hasRootJestConfig || hasDep(pkg, "jest")) {
    return {
      kind: "jest",
      confidence: 0.94,
      reason: hasRootJestConfig ? "Found root jest.config.*" : "Found jest in package.json",
      commandPreview: previewCommand("jest"),
      supportsSharding: true,
      testFiles: discoverTestsForRunner(allFiles, "jest"),
    };
  }

  // 5. Python / pytest
  const hasPyProject =
    fileSet.has("pyproject.toml") ||
    fileSet.has("pytest.ini") ||
    fileSet.has("conftest.py") ||
    allFiles.some(isPythonTestFile);
  if (hasPyProject) {
    return {
      kind: "pytest",
      confidence: 0.93,
      reason: "Found Python test layout (pyproject.toml / test_*.py)",
      commandPreview: previewCommand("pytest"),
      supportsSharding: true,
      testFiles: discoverTestsForRunner(allFiles, "pytest"),
    };
  }

  // 6. Rust / Cargo
  if (fileSet.has("Cargo.toml")) {
    const hasNextest = Boolean(Bun.which("cargo-nextest"));
    const kind: RunnerKind = hasNextest ? "cargo-nextest" : "cargo-test";
    return {
      kind,
      confidence: 0.95,
      reason: hasNextest
        ? "Found Cargo.toml and cargo-nextest binary"
        : "Found Cargo.toml",
      commandPreview: previewCommand(kind),
      supportsSharding: hasNextest,
      testFiles: discoverTestsForRunner(allFiles, kind),
    };
  }

  // 7. Go
  if (fileSet.has("go.mod") || allFiles.some(isGoTestFile)) {
    return {
      kind: "go-test",
      confidence: 0.95,
      reason: "Found go.mod / *_test.go files",
      commandPreview: previewCommand("go-test"),
      supportsSharding: true,
      testFiles: discoverTestsForRunner(allFiles, "go-test"),
    };
  }

  // 8. Node built-in test runner if explicit
  if (testScript.includes("node --test")) {
    return {
      kind: "node-test",
      confidence: 0.9,
      reason: "Found node --test in package.json scripts",
      commandPreview: previewCommand("node-test"),
      supportsSharding: true,
      testFiles: discoverTestsForRunner(allFiles, "node-test"),
    };
  }

  // Fallback: Bun test handles JS/TS tests out of the box with zero install
  return {
    kind: "bun",
    confidence: 0.7,
    reason: "Defaulting to bun test (zero-config JS/TS runner)",
    commandPreview: previewCommand("bun"),
    supportsSharding: true,
    testFiles: discoverTestsForRunner(allFiles, "bun"),
  };
};

const buildShardCommandImpl: RunnerDetectorService["buildShardCommand"] = ({
  rootDir,
  runner,
  files,
  filter,
  shardIndex,
  shardCount,
}) => {
  const env: Record<string, string> = {
    CI: "1",
    SNAPTEST_SHARD_INDEX: String(shardIndex),
    SNAPTEST_SHARD_COUNT: String(shardCount),
  };

  switch (runner) {
    case "bun": {
      const cmd = ["bun", "test", ...files];
      if (filter) cmd.push("-t", filter);
      return { cmd, env };
    }
    case "vitest": {
      const cmd = [localBin(rootDir, "vitest"), "run", ...files];
      if (filter) cmd.push("-t", filter);
      return { cmd, env };
    }
    case "playwright": {
      const cmd = [localBin(rootDir, "playwright"), "test", ...files];
      if (filter) cmd.push("-g", filter);
      return { cmd, env };
    }
    case "jest": {
      const cmd = [localBin(rootDir, "jest"), "--runInBand", ...files];
      if (filter) cmd.push("-t", filter);
      return { cmd, env };
    }
    case "node-test": {
      const cmd = ["node", "--test", ...files];
      if (filter) cmd.push(`--test-name-pattern=${filter}`);
      return { cmd, env };
    }
    case "pytest": {
      const cmd = ["pytest", "-q", ...files];
      if (filter) cmd.push("-k", filter);
      return { cmd, env };
    }
    case "cargo-nextest": {
      const cmd = [
        "cargo",
        "nextest",
        "run",
        "--partition",
        `count:${shardIndex + 1}/${shardCount}`,
      ];
      if (filter) cmd.push(filter);
      return { cmd, env };
    }
    case "cargo-test": {
      const cmd = ["cargo", "test"];
      if (filter) cmd.push(filter);
      return { cmd, env };
    }
    case "go-test": {
      const cmd = ["go", "test", "-v", ...(files.length > 0 ? files : ["./..."])];
      if (filter) cmd.push("-run", filter);
      return { cmd, env };
    }
  }
};

const parseOutputImpl: RunnerDetectorService["parseOutput"] = (
  runner,
  stdout,
  stderr,
  exitCode,
) => {
  const combined = `${stdout}\n${stderr}`;

  if (runner === "bun") {
    const passMatch = combined.match(/(\d+)\s+pass\b/);
    const failMatch = combined.match(/(\d+)\s+fail\b/);
    const skipMatch = combined.match(/(\d+)\s+skip\b/);
    const passed = passMatch ? Number(passMatch[1]) : 0;
    const failed = failMatch ? Number(failMatch[1]) : exitCode === 0 ? 0 : 1;
    const skipped = skipMatch ? Number(skipMatch[1]) : 0;
    return { passed, failed, skipped };
  }

  if (runner === "vitest" || runner === "jest") {
    const testsLine =
      combined.match(/Tests?\s+([^\n]+)/i)?.[1] ?? combined;
    const passed = Number(testsLine.match(/(\d+)\s+passed/i)?.[1] ?? 0);
    const failed = Number(testsLine.match(/(\d+)\s+failed/i)?.[1] ?? 0);
    const skipped = Number(
      testsLine.match(/(\d+)\s+(?:skipped|pending|todo)/i)?.[1] ?? 0,
    );
    return {
      passed,
      failed: failed || (exitCode === 0 ? 0 : 1),
      skipped,
    };
  }

  if (runner === "pytest") {
    const passed = Number(combined.match(/(\d+)\s+passed/i)?.[1] ?? 0);
    const failed = Number(combined.match(/(\d+)\s+(?:failed|error)/i)?.[1] ?? 0);
    const skipped = Number(combined.match(/(\d+)\s+skipped/i)?.[1] ?? 0);
    return {
      passed,
      failed: failed || (exitCode === 0 ? 0 : 1),
      skipped,
    };
  }

  if (runner === "go-test") {
    const passed = (combined.match(/--- PASS:/g) ?? []).length;
    const failed = (combined.match(/--- FAIL:/g) ?? []).length;
    const skipped = (combined.match(/--- SKIP:/g) ?? []).length;
    return {
      passed,
      failed: failed || (exitCode === 0 ? 0 : 1),
      skipped,
    };
  }

  // Generic parser for playwright, node-test, cargo
  const passed = Number(
    combined.match(/(\d+)\s+(?:passed|ok)\b/i)?.[1] ?? (exitCode === 0 ? 1 : 0),
  );
  const failed = Number(
    combined.match(/(\d+)\s+failed\b/i)?.[1] ?? (exitCode === 0 ? 0 : 1),
  );
  const skipped = Number(combined.match(/(\d+)\s+skipped\b/i)?.[1] ?? 0);
  return { passed, failed, skipped };
};

export const RunnerDetectorLive = Layer.succeed(RunnerDetector, {
  detect: (rootDir, override) =>
    Effect.sync(() => detectRunnerSync(rootDir, override)),
  buildShardCommand: buildShardCommandImpl,
  parseOutput: parseOutputImpl,
});
