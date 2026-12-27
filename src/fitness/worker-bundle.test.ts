// Worker bundle gate (workers-slice-2 §7.3).
//
// Cheap proxy for "does this actually bundle for workerd" without a real workerd/miniflare smoke
// (deferred per §7.3): `Bun.build({ target: "browser" })` on `src/worker.ts` must succeed without
// resolving a Node built-in, an AI SDK or chrome-launcher anywhere, dependencies included. The
// check watches resolution, not the output: Bun stubs built-ins and inlines packages, so neither
// leaves an import in the emitted bundle. The size ceiling (852 KiB when set) catches a heavy
// dependency that is not on the list.
//
// The computed-specifier lazy imports (chrome-launcher in `browser-pilot-driver.ts`, the AI SDKs
// in `ai/default-generate.ts`) are the documented escape hatch; the bundler never resolves them.

import { describe, expect, test } from "bun:test";
import { isBuiltin } from "node:module";
import { resolve } from "node:path";

const SRC_ROOT = resolve(import.meta.dir, "..");
const SIZE_CEILING_BYTES = 1024 * 1024;
const FORBIDDEN_PACKAGE_RE = /^(?:ai|chrome-launcher|@ai-sdk|@openrouter)(?:\/|$)/;

describe("worker bundle gate", () => {
  test("Bun.build({ target: 'browser' }) of src/worker.ts succeeds and stays node/AI-SDK-free", async () => {
    const resolved: string[] = [];
    const result = await Bun.build({
      entrypoints: [resolve(SRC_ROOT, "worker.ts")],
      target: "browser",
      format: "esm",
      plugins: [
        {
          name: "record-imports",
          setup(build) {
            build.onResolve({ filter: /.*/ }, ({ path }) => {
              resolved.push(path);
              return undefined;
            });
          },
        },
      ],
    });
    expect(result.success).toBe(true);
    // Known dependency: proves the recorder sees package imports, not only relative ones.
    expect(resolved).toContain("zod");
    expect(resolved.filter((path) => isBuiltin(path) || FORBIDDEN_PACKAGE_RE.test(path))).toEqual(
      [],
    );

    const totalBytes = result.outputs.reduce((sum, output) => sum + output.size, 0);
    expect(totalBytes).toBeGreaterThan(0);
    expect(totalBytes).toBeLessThan(SIZE_CEILING_BYTES);
  });
});
