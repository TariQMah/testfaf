import * as Fs from "node:fs";
import * as Path from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { walkFiles } from "./detector.ts";

export interface DependencyGraphService {
  /**
   * Select only the subset of `allTests` transitively impacted by `changedFiles`.
   * Falls back to `allTests` when a global config/lockfile changed (e.g. package.json).
   */
  readonly selectAffectedTests: (opts: {
    readonly rootDir: string;
    readonly allTests: ReadonlyArray<string>;
    readonly changedFiles: ReadonlyArray<string>;
  }) => Effect.Effect<{
    readonly selected: Array<string>;
    readonly reason: string;
  }>;
}

export class DependencyGraph extends Context.Service<
  DependencyGraph,
  DependencyGraphService
>()("DependencyGraph") {}

const GLOBAL_INVALIDATORS = new Set([
  "package.json",
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "package-lock.json",
  "tsconfig.json",
  "vitest.config.ts",
  "vitest.config.js",
  "playwright.config.ts",
  "jest.config.ts",
  "jest.config.js",
  "pyproject.toml",
  "conftest.py",
  "Cargo.toml",
  "Cargo.lock",
  "go.mod",
  "go.sum",
]);

const EXT_CANDIDATES = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".mjs",
  ".py",
  "/index.ts",
  "/index.tsx",
  "/index.js",
];

const extractImports = (relFile: string, content: string): Array<string> => {
  const specs: Array<string> = [];

  if (/\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs)$/.test(relFile)) {
    const jsRe =
      /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\)|import\(\s*["']([^"']+)["']\s*\)/g;
    for (const m of content.matchAll(jsRe)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (spec && spec.startsWith(".")) specs.push(spec);
    }
  } else if (relFile.endsWith(".py")) {
    const pyRe = /^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm;
    for (const m of content.matchAll(pyRe)) {
      const mod = m[1] ?? m[2];
      if (mod) specs.push(mod);
    }
  }

  return specs;
};

const resolveSpec = (
  fromRel: string,
  spec: string,
  allFileSet: ReadonlySet<string>,
): string | null => {
  const fromDir = Path.posix.dirname(fromRel);

  if (fromRel.endsWith(".py")) {
    const normalized = spec.replace(/^\.+/, "").replace(/\./g, "/");
    for (const cand of [
      `${normalized}.py`,
      `${normalized}/__init__.py`,
      Path.posix.normalize(Path.posix.join(fromDir, `${normalized}.py`)),
    ]) {
      if (allFileSet.has(cand)) return cand;
    }
    return null;
  }

  const stripped = spec.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
  const bases = [
    Path.posix.normalize(Path.posix.join(fromDir, spec)),
    Path.posix.normalize(Path.posix.join(fromDir, stripped)),
  ];
  for (const base of bases) {
    for (const ext of EXT_CANDIDATES) {
      const cand = `${base}${ext}`;
      if (allFileSet.has(cand)) return cand;
    }
  }
  return null;
};

const importParseCache = new Map<string, ReadonlyArray<string>>();
const MAX_IMPORT_CACHE_ENTRIES = 120_000;

const cachedExtractImports = (
  absPath: string,
  relFile: string,
): ReadonlyArray<string> => {
  try {
    const st = Fs.statSync(absPath);
    const key = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
    const hit = importParseCache.get(key);
    if (hit !== undefined) return hit;
    const content = Fs.readFileSync(absPath, "utf-8");
    const parsed = extractImports(relFile, content);
    if (importParseCache.size >= MAX_IMPORT_CACHE_ENTRIES) {
      importParseCache.clear();
    }
    importParseCache.set(key, parsed);
    return parsed;
  } catch {
    return [];
  }
};

const selectAffectedSync = (
  rootDir: string,
  allTests: ReadonlyArray<string>,
  changedFiles: ReadonlyArray<string>,
): { selected: Array<string>; reason: string } => {
  if (changedFiles.length === 0) {
    return { selected: [...allTests], reason: "No changed files recorded; running all tests" };
  }

  for (const file of changedFiles) {
    const base = Path.posix.basename(file);
    if (GLOBAL_INVALIDATORS.has(file) || GLOBAL_INVALIDATORS.has(base)) {
      return {
        selected: [...allTests],
        reason: `Global config/dependency file changed (${file}); running all tests`,
      };
    }
  }

  const allFiles = walkFiles(rootDir);
  const allFileSet = new Set(allFiles);
  const testSet = new Set(allTests);

  // Build reverse dependency map: targetFile -> Set<importers>
  const reverseDeps = new Map<string, Set<string>>();
  for (const rel of allFiles) {
    if (!/\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs|py)$/.test(rel)) continue;
    for (const spec of cachedExtractImports(Path.join(rootDir, rel), rel)) {
      const resolved = resolveSpec(rel, spec, allFileSet);
      if (!resolved) continue;
      let set = reverseDeps.get(resolved);
      if (!set) {
        set = new Set<string>();
        reverseDeps.set(resolved, set);
      }
      set.add(rel);
    }
  }

  // BFS from changedFiles through reverse dependencies
  const visited = new Set<string>(changedFiles);
  const queue = [...changedFiles];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const importers = reverseDeps.get(cur);
    if (!importers) continue;
    for (const imp of importers) {
      if (!visited.has(imp)) {
        visited.add(imp);
        queue.push(imp);
      }
    }
  }

  const affected = allTests.filter((t) => visited.has(t));

  // Go package-dir match fallback
  if (affected.length === 0) {
    const changedDirs = new Set(
      changedFiles.map((f) => {
        const d = Path.posix.dirname(f);
        return d === "." ? "./" : `./${d}`;
      }),
    );
    const dirMatched = allTests.filter(
      (t) => changedDirs.has(t) || testSet.has(t) && changedFiles.includes(t),
    );
    if (dirMatched.length > 0) {
      return {
        selected: dirMatched,
        reason: `Matched ${dirMatched.length} package test target(s) from changed directories`,
      };
    }
  }

  return {
    selected: affected,
    reason: `Selected ${affected.length}/${allTests.length} tests via reverse import graph from ${changedFiles.length} changed file(s)`,
  };
};

const resolveSpecOnDisk = (
  rootDir: string,
  fromRel: string,
  spec: string,
): string | null => {
  const fromDir = Path.posix.dirname(fromRel);

  if (fromRel.endsWith(".py")) {
    const normalized = spec.replace(/^\.+/, "").replace(/\./g, "/");
    for (const cand of [
      `${normalized}.py`,
      `${normalized}/__init__.py`,
      Path.posix.normalize(Path.posix.join(fromDir, `${normalized}.py`)),
    ]) {
      if (Fs.existsSync(Path.join(rootDir, cand))) return cand;
    }
    return null;
  }

  const stripped = spec.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
  const bases = [
    Path.posix.normalize(Path.posix.join(fromDir, spec)),
    Path.posix.normalize(Path.posix.join(fromDir, stripped)),
  ];
  for (const base of bases) {
    if (base.startsWith("..")) continue;
    for (const ext of EXT_CANDIDATES) {
      const cand = `${base}${ext}`;
      const abs = Path.join(rootDir, cand);
      try {
        if (Fs.existsSync(abs) && Fs.statSync(abs).isFile()) return cand;
      } catch {
        // ignore
      }
    }
  }
  return null;
};

/**
 * Computes the minimal transitive import closure for a set of shard test files
 * (plus root config files) without walking tens of thousands of unrelated files.
 */
export const collectShardClosure = (
  rootDir: string,
  seedFiles: ReadonlyArray<string>,
): Array<string> => {
  const visited = new Set<string>();
  const queue: Array<string> = [];

  for (const cfg of ["package.json", "tsconfig.json", "bunfig.toml", "pyproject.toml"]) {
    if (Fs.existsSync(Path.join(rootDir, cfg))) {
      visited.add(cfg);
    }
  }

  for (const f of seedFiles) {
    const norm = Path.posix.normalize(f.replace(/\\/g, "/"));
    if (!visited.has(norm) && Fs.existsSync(Path.join(rootDir, norm))) {
      visited.add(norm);
      queue.push(norm);
    }
  }

  while (queue.length > 0) {
    const rel = queue.shift()!;
    if (!/\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs|py)$/.test(rel)) continue;
    let content: string;
    try {
      content = Fs.readFileSync(Path.join(rootDir, rel), "utf-8");
    } catch {
      continue;
    }
    for (const spec of extractImports(rel, content)) {
      const resolved = resolveSpecOnDisk(rootDir, rel, spec);
      if (resolved && !visited.has(resolved)) {
        visited.add(resolved);
        queue.push(resolved);
      }
    }
  }

  return Array.from(visited).sort();
};

export const DependencyGraphLive = Layer.succeed(DependencyGraph, {
  selectAffectedTests: ({ rootDir, allTests, changedFiles }) =>
    Effect.sync(() => selectAffectedSync(rootDir, allTests, changedFiles)),
});
