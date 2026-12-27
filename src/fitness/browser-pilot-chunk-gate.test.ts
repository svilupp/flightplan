// Check the installed portable core and Workers adapter graphs, including relative
// lazy chunks. The native root is intentionally outside this host contract.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const require = createRequire(import.meta.url);

/** `child_process`, or a bundler `__require("x")` wrapper, which the import scan does not see. */
const HIDDEN_LOAD_RE = /\bchild_process\b|require\(\s*["'][^."']/;
/** Bare `process.` token, not part of a longer identifier and not `globalThis.process.`. */
const PROCESS_RE = /(?<![.\w])process\.\w+|getBuiltinModule/;

function resolveEntryPoint(subpath = "./core"): string {
  const pkgPath = require.resolve("browser-pilot/package.json");
  const pkgDir = dirname(pkgPath);
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    exports?: Record<string, { import?: string }>;
    module?: string;
  };
  const rootExport = pkg.exports?.[subpath]?.import;
  if (!rootExport) {
    throw new Error(
      "browser-pilot package.json has no requested subpath import — update this gate's resolution logic.",
    );
  }
  return resolve(pkgDir, rootExport);
}

/** Every relative chunk reachable from `entries`, plus any package or built-in they load. */
function walkChunks(entries: string[]): { chunks: string[]; packages: string[] } {
  const transpiler = new Bun.Transpiler({ loader: "js" });
  const visited = new Set<string>();
  const packages: string[] = [];
  const stack = [...entries];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    for (const { path } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      if (path.startsWith(".")) stack.push(resolve(dirname(file), path));
      else packages.push(`${file}: ${path}`);
    }
  }
  return { chunks: [...visited], packages };
}

/** Lines in the reached chunks that match `pattern`. */
function linesMatching(files: string[], pattern: RegExp): string[] {
  return files.flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .flatMap((text, i) => (pattern.test(text) ? [`${file}:${i + 1}: ${text.trim()}`] : [])),
  );
}

describe("browser-pilot dist chunk gate", () => {
  const { chunks, packages } = walkChunks([
    resolveEntryPoint(),
    resolveEntryPoint("./adapters/workers"),
  ]);

  test("resolves a non-trivial chunk graph from the package's own exports map", () => {
    // Sanity bound: an empty walk, or a sudden explosion of chunks, should be a deliberate change.
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.length).toBeLessThan(50);
  });

  test("the reached graph loads no Node built-in or third-party package", () => {
    // Covers static, multi-line, unprefixed, dynamic and `require` forms.
    expect(packages).toEqual([]);
    expect(linesMatching(chunks, HIDDEN_LOAD_RE)).toEqual([]);
  });

  test("the reached graph never touches process or getBuiltinModule", () => {
    // Before allowing a guarded use here, assess it as workers-slice-2 §4 describes.
    expect(linesMatching(chunks, PROCESS_RE)).toEqual([]);
  });
});
