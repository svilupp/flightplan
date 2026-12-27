// Flightplan — runner vision-BATCHING end-to-end tests (PLAN_v003 §4 v003-3, OFFLINE).
//
// Drive the full `runFlow` with the AI tiers wired via the `aiRuntimeFactory` seam and a scripted
// fake `GenerateFn` (NO network, NO API key, NO SDK; the page boundary is `MockDriver`). These
// exercise the runner's grouping of consecutive same-page `tier_hint = "vision"` targeting steps
// into ONE screenshot + ONE vision call via `resolveVisionBatch` + `resolveBatchL3`, plus the
// safety conditions that SPLIT a group and the per-target fallback.
//
// Coverage:
//   - ≥2 consecutive same-page vision-hinted steps → ONE screenshot + ONE vision call; both act.
//   - a navigation (goto) between two vision-hinted steps → SPLIT (never one batch call).
//   - malformed batch response → per-target fallback (each target resolves via its own vision call).
//   - a lone vision-hinted step → normal single path (no batch call).

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GenerateFn, GenerateRequest } from "../ai/index.ts";
import { createAiRuntime } from "../ai/index.ts";
import { FakeClock } from "../assert/clock.ts";
import type { ConnectConfig, ResolvedConfig } from "../config/index.ts";
import { resolveConfigWithDefaults } from "../config/index.ts";
import {
  MockDriver,
  makeFailureBatch,
  makeInteractiveElement,
  makeRankedCandidate,
  makeSnapshot,
  makeSuccessBatch,
} from "../driver/index.ts";
import { computeSourceHash } from "../flow/index.ts";
import { emptyLock, writeLockFile } from "../lock/index.ts";
import { runFlow } from "./runner.ts";
import type { AiRuntimeFactory, RunOptions } from "./types.ts";

// ---------------------------------------------------------------------------
// Helpers (mirror runner.ai.test.ts)
// ---------------------------------------------------------------------------

const tmpDirs: string[] = [];

async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "fp-runner-vbatch-"));
  tmpDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => rm(d, { recursive: true, force: true })));
});

async function writeFlow(toml: string): Promise<{ flowPath: string; outDir: string }> {
  const dir = await makeTmpDir();
  const flowPath = join(dir, "flow.toml");
  await Bun.write(flowPath, toml);
  return { flowPath, outDir: join(dir, "runs") };
}

async function readJsonl(path: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(path, "utf8");
  return text
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function readAiCalls(runDir: string): Promise<Array<Record<string, unknown>>> {
  try {
    return await readJsonl(join(runDir, "ai.jsonl"));
  } catch {
    return [];
  }
}

function defaultConfig(overrides: Partial<ResolvedConfig["run"]> = {}): ResolvedConfig {
  return resolveConfigWithDefaults([{ ai: { enabled: true } }, { run: { ...overrides } }]);
}

interface FakeResponse {
  output: unknown;
  usage?: { inputTokens: number; outputTokens: number; cost?: number };
}

/** A scripted fake GenerateFn: returns `responses` in order (last response repeats). */
function makeFakeGenerate(responses: FakeResponse[]): { fn: GenerateFn; calls: GenerateRequest[] } {
  const calls: GenerateRequest[] = [];
  let i = 0;
  const fn: GenerateFn = async (req) => {
    calls.push(req);
    const r = responses[Math.min(i, responses.length - 1)] ?? { output: {} };
    i += 1;
    return {
      output: r.output,
      model: req.models[0]!,
      usage: r.usage ?? { inputTokens: 10, outputTokens: 5 },
    };
  };
  return { fn, calls };
}

function aiFactory(fn: GenerateFn): AiRuntimeFactory {
  return (deps) => createAiRuntime({ ...deps, generate: fn });
}

function optsFor(
  flowPath: string,
  outDir: string,
  driver: MockDriver,
  config: ResolvedConfig,
  extra: Partial<RunOptions> = {},
): RunOptions {
  return {
    flowPath,
    config,
    out: outDir,
    driverFactory: (_cfg: ConnectConfig) => driver,
    clock: new FakeClock(),
    runId: "vbatch-testrun-0001",
    env: {}, // hermetic: NO API key anywhere → only the injected factory wires AI
    ...extra,
  };
}

const ICONS_URL = "http://localhost:3000/icons";

/** A page with two unlabeled icon buttons (Delete + Edit) the vision tier picks by index. */
function iconsSnapshot() {
  return makeSnapshot({
    url: ICONS_URL,
    interactiveElements: [
      makeInteractiveElement({ ref: "e1", role: "button", name: "Delete" }),
      makeInteractiveElement({ ref: "e2", role: "button", name: "Edit" }),
    ],
  });
}

/** Ranked-candidate list per intent: each vision target sees its own single-candidate packet at
 * index 0 so a `{ index: 0 }` pick maps to a concrete element. Falls back to Delete for any intent. */
function candidateForIntent(intent: string) {
  if (/edit|pencil/i.test(intent)) {
    return [makeRankedCandidate({ ref: "e2", role: "button", name: "Edit", score: 0.3 })];
  }
  return [makeRankedCandidate({ ref: "e1", role: "button", name: "Delete", score: 0.3 })];
}

/** The `purpose` field of an ai.jsonl event as a string (`""` when absent/non-string). */
function purposeOf(call: Record<string, unknown>): string {
  return typeof call.purpose === "string" ? call.purpose : "";
}

/** ai.jsonl calls whose purpose marks the ONE shared batch vision call (`vision-batch:<ids>`). */
function batchCalls(aiCalls: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return aiCalls.filter((c) => purposeOf(c).startsWith("vision-batch:"));
}

// ---------------------------------------------------------------------------
// ≥2 consecutive same-page vision-hinted steps → ONE screenshot + ONE vision call
// ---------------------------------------------------------------------------

describe("runFlow vision batching — group ≥2 same-page vision targets into one call", () => {
  const TWO_HINT_FLOW = `
version = 1
kind = "flow"
id = "vbatch.two"
description = "two vision targets on one page"

[[steps]]
id = "trash"
do = "click"
target = "trash icon"
tier_hint = "vision"

[[steps]]
id = "edit"
do = "click"
target = "edit icon"
tier_hint = "vision"
`;

  test("two consecutive vision-hinted clicks → 1 screenshot, 1 vision call; both act at L3", async () => {
    const { flowPath, outDir } = await writeFlow(TWO_HINT_FLOW);
    const d = new MockDriver();
    d.setSnapshot(iconsSnapshot());
    d.onResolveAll((intent) => candidateForIntent(intent));
    d.setSignature(`${ICONS_URL}|sig`);
    d.setScreenshot("BATCHSHOT"); // the one shared screenshot
    d.setBatchResult(makeSuccessBatch("role:button:Delete")); // each target's act succeeds

    // The ONE batch vision call answers both keys (the step ids `trash` + `edit`).
    const { fn, calls } = makeFakeGenerate([
      {
        output: {
          picks: [
            { key: "trash", decision: "pick", index: 0, confidence: 0.92 },
            { key: "edit", decision: "pick", index: 0, confidence: 0.9 },
          ],
        },
      },
    ]);

    const result = await runFlow(
      optsFor(flowPath, outDir, d, defaultConfig(), { aiRuntimeFactory: aiFactory(fn) }),
    );

    expect(result.summary.verdict).toBe("passed");
    // ONE screenshot serves the whole batch (NOT one per target).
    expect(d.callsTo("screenshot")).toHaveLength(1);
    // Exactly ONE vision model call was made (the shared batch), and it was the batch purpose.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.modelRole).toBe("vision");
    const aiCalls = await readAiCalls(result.runDir);
    expect(batchCalls(aiCalls)).toHaveLength(1);
    expect(purposeOf(batchCalls(aiCalls)[0]!)).toBe("vision-batch:trash,edit");
    // Both steps resolved (at L3) and each acted (two driver.batch acts).
    expect(result.summary.steps.map((s) => s.tier)).toEqual(["L3", "L3"]);
    expect(result.summary.steps.every((s) => s.ok)).toBe(true);
    expect(d.callsTo("batch")).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// A page-mutating step between two vision-hinted steps SPLITS the batch
// ---------------------------------------------------------------------------

describe("runFlow vision batching — a navigation step splits the group", () => {
  const SPLIT_FLOW = `
version = 1
kind = "flow"
id = "vbatch.split"
description = "vision targets split by a goto"

[[steps]]
id = "trash"
do = "click"
target = "Delete"
tier_hint = "vision"

[[steps]]
id = "nav"
do = "goto"
url = "http://localhost:3000/next"

[[steps]]
id = "edit"
do = "click"
target = "Edit"
tier_hint = "vision"
`;

  test("goto between two vision-hinted clicks → no batch call (each is a lone step)", async () => {
    const { flowPath, outDir } = await writeFlow(SPLIT_FLOW);
    const d = new MockDriver();
    d.setSnapshot(iconsSnapshot());
    // Each target has an exact name and resolves at L1 (no AI needed) — the point is that the
    // two vision-hinted steps were NOT collapsed into one batch across the intervening navigation.
    d.onResolveAll((intent) => [
      makeRankedCandidate({
        ref: /edit/i.test(intent) ? "e2" : "e1",
        role: "button",
        name: /edit/i.test(intent) ? "Edit" : "Delete",
        score: 0.9,
      }),
    ]);
    d.setSignature(`${ICONS_URL}|sig`);
    d.setBatchResult(makeSuccessBatch("role:button:Delete"));

    const { fn, calls } = makeFakeGenerate([{ output: { picks: [] } }]);

    const result = await runFlow(
      optsFor(flowPath, outDir, d, defaultConfig(), { aiRuntimeFactory: aiFactory(fn) }),
    );

    expect(result.summary.verdict).toBe("passed");
    // NO shared batch vision call was ever made — the goto split the two targets across pages.
    const aiCalls = await readAiCalls(result.runDir);
    expect(batchCalls(aiCalls)).toHaveLength(0);
    expect(calls).toHaveLength(0); // both lone steps resolved deterministically at L1
    expect(result.summary.steps.map((s) => s.tier)).toEqual(["L1", undefined, "L1"]);
  });
});

// ---------------------------------------------------------------------------
// Malformed batch response → per-target fallback (each target its own vision call)
// ---------------------------------------------------------------------------

describe("runFlow vision batching — malformed batch falls back per-target", () => {
  const TWO_HINT_FLOW = `
version = 1
kind = "flow"
id = "vbatch.fallback"
description = "malformed batch falls back"

[[steps]]
id = "trash"
do = "click"
target = "trash icon"
tier_hint = "vision"

[[steps]]
id = "edit"
do = "click"
target = "pencil icon"
tier_hint = "vision"
`;

  test("garbage batch output → each target resolves via its own single vision call, both act", async () => {
    const { flowPath, outDir } = await writeFlow(TWO_HINT_FLOW);
    const d = new MockDriver();
    d.setSnapshot(iconsSnapshot());
    d.onResolveAll((intent) => candidateForIntent(intent));
    d.setSignature(`${ICONS_URL}|sig`);
    d.setScreenshot("SHOT"); // shared batch shot + one per fallback target
    d.setBatchResult(makeSuccessBatch("role:button:Delete"));

    // 1st response: a malformed batch (fails BatchVisionSchema.strict → aiCall throws → fallback).
    // Following responses: valid single-target picks the per-target `resolveL3` fallbacks consume.
    const { fn, calls } = makeFakeGenerate([
      { output: { not_picks: "garbage" } }, // batch call → strict-parse failure
      { output: { decision: "pick", index: 0, confidence: 0.9 } }, // fallback resolveL3(trash)
      { output: { decision: "pick", index: 0, confidence: 0.9 } }, // fallback resolveL3(edit)
    ]);

    const result = await runFlow(
      optsFor(flowPath, outDir, d, defaultConfig(), { aiRuntimeFactory: aiFactory(fn) }),
    );

    expect(result.summary.verdict).toBe("passed");
    // 3 vision model calls were ATTEMPTED: 1 (the batch, whose garbage output fails strict-parse) +
    // 2 (the per-target fallbacks). All on the vision model.
    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.modelRole === "vision")).toBe(true);
    // A strict-parse failure on the batch emits no `ai_call` event, so ai.jsonl carries only the two
    // successful per-target fallback calls (`vision:trash` / `vision:edit`) — proving the batch was
    // attempted and each target then fell back to its own single vision call.
    const aiCalls = await readAiCalls(result.runDir);
    expect(batchCalls(aiCalls)).toHaveLength(0); // the failed batch parse logs nothing
    const singleVision = aiCalls.filter((c) => /^vision:/.test(purposeOf(c)));
    expect(singleVision.map(purposeOf).sort((a, b) => a.localeCompare(b))).toEqual([
      "vision:edit",
      "vision:trash",
    ]);
    // 3 screenshots: 1 shared (batch) + 1 per fallback target.
    expect(d.callsTo("screenshot")).toHaveLength(3);
    // Both steps still resolved (at L3) and acted.
    expect(result.summary.steps.map((s) => s.tier)).toEqual(["L3", "L3"]);
    expect(result.summary.steps.every((s) => s.ok)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// A lone vision-hinted step degrades to the normal single path
// ---------------------------------------------------------------------------

describe("runFlow vision batching — a lone vision-hinted step uses the single path", () => {
  const ONE_HINT_FLOW = `
version = 1
kind = "flow"
id = "vbatch.one"
description = "single vision target"

[[steps]]
id = "trash"
do = "click"
target = "Delete"
tier_hint = "vision"
`;

  test("single vision-hinted step → no batch call (normal per-step ladder)", async () => {
    const { flowPath, outDir } = await writeFlow(ONE_HINT_FLOW);
    const d = new MockDriver();
    d.setSnapshot(iconsSnapshot());
    // The lone step has an exact name and resolves deterministically — the point is only that no
    // batch call was made (run length 1 never enters the batch path).
    d.onResolveAll(() => [
      makeRankedCandidate({ ref: "e1", role: "button", name: "Delete", score: 0.9 }),
    ]);
    d.setSignature(`${ICONS_URL}|sig`);
    d.setBatchResult(makeSuccessBatch("role:button:Delete"));

    const { fn, calls } = makeFakeGenerate([{ output: { picks: [] } }]);

    const result = await runFlow(
      optsFor(flowPath, outDir, d, defaultConfig(), { aiRuntimeFactory: aiFactory(fn) }),
    );

    expect(result.summary.verdict).toBe("passed");
    const aiCalls = await readAiCalls(result.runDir);
    expect(batchCalls(aiCalls)).toHaveLength(0); // never batched a run of length 1
    expect(calls).toHaveLength(0); // resolved at L1 via the normal single path
    expect(result.summary.steps[0]?.tier).toBe("L1");
    expect(result.summary.steps[0]?.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The batch acts on later targets only while every earlier target is confirmed
// ---------------------------------------------------------------------------

describe("runFlow vision batching: write safety", () => {
  const flow = (options: { effect?: string; first?: string; second?: string } = {}) => `
version = 1
kind = "flow"
id = "vbatch.safety"
description = "two writes on one page"
${["trash", "edit"]
  .map(
    (id, index) => `
[[steps]]
id = "${id}"
do = "click"
target = "${id === "edit" ? "pencil" : "bin"} icon"
tier_hint = "vision"
effect = "${options.effect ?? "idempotent"}"
${(index === 0 ? options.first : options.second) ?? ""}`,
  )
  .join("\n")}
`;
  const single: FakeResponse = { output: { decision: "pick", index: 0, confidence: 0.9 } };
  const pick = (key: string) => ({ key, decision: "pick", index: 0, confidence: 0.9 });
  const both: FakeResponse = {
    output: {
      picks: ["trash", "edit"].map(pick),
    },
  };

  const isBatch = (req: GenerateRequest) => JSON.stringify(req.messages).includes("Target key=");

  /** Runs the flow and logs each clicked ref; `click` returns the page's answer to that click. */
  async function runTwo(options: {
    toml?: string;
    click?: (d: MockDriver, index: number) => ReturnType<typeof makeSuccessBatch>;
    responses?: FakeResponse[];
    run?: Partial<ResolvedConfig["run"]>;
    record?: boolean;
    /** Give the second step a recorded recipe whose page signature no longer matches. */
    staleLock?: boolean;
    onRuntime?: (runtime: ReturnType<AiRuntimeFactory>) => void;
  }) {
    const toml = options.toml ?? flow();
    const { flowPath, outDir } = await writeFlow(toml);
    if (options.staleLock) {
      const lock = emptyLock("flow.toml", computeSourceHash(toml));
      lock.targets.push({
        step: "edit",
        target: "pencil icon",
        match: { url_glob: ICONS_URL, sig: "text:stale|a;struct:/|b" },
        strategies: [{ kind: "role_name", selector: "role:button:=Edit", greens: 1 }],
      });
      await writeLockFile(flowPath.replace(/\.toml$/, ".lock.toml"), lock);
    }
    const d = new MockDriver();
    d.setSnapshot(iconsSnapshot());
    // Neither icon intent names its button, so both steps need the vision tier.
    d.onResolveAll((intent, opts) =>
      (opts?.snapshot?.interactiveElements ?? [])
        .filter(({ name }) => (name === "Delete") !== intent.includes("pencil"))
        .map(({ ref, role, name }) => makeRankedCandidate({ ref, role, name, score: 0.3 })),
    );
    d.setSignature(`${ICONS_URL}|sig`);
    const clicked: string[] = [];
    d.onBatch((steps) => {
      clicked.push(String(steps[0]!.selector));
      return options.click?.(d, clicked.length - 1) ?? makeSuccessBatch(String(steps[0]!.selector));
    });
    // By default the model answers whatever it is asked: a batch prompt or a single one.
    const fn: GenerateFn = options.responses
      ? makeFakeGenerate(options.responses).fn
      : (req) => makeFakeGenerate([isBatch(req) ? both : single]).fn(req);
    const config = defaultConfig(options.run);
    if (options.staleLock) config.plan = { ...config.plan, enabled: true };
    if (options.record) config.browser = { ...config.browser, record: true };
    const result = await runFlow(
      optsFor(flowPath, outDir, d, config, {
        aiRuntimeFactory: (deps) => {
          const runtime = aiFactory(fn)(deps);
          options.onRuntime?.(runtime);
          return runtime;
        },
      }),
    );
    return { result, d, clicked, aiCalls: await readAiCalls(result.runDir) };
  }

  for (const [effect, dispatchState, verdict] of [
    ["idempotent", "not_dispatched", "failed"],
    ["idempotent", "uncertain", "failed"],
    ["at_most_once", "uncertain", "inconclusive"],
  ] as const) {
    test(`first ${effect} click ${dispatchState}: the second is never sent`, async () => {
      const { result, clicked, aiCalls } = await runTwo({
        toml: flow({ effect }),
        click: () => makeFailureBatch("timeout", { dispatchState, retrySafe: false }),
      });
      expect(clicked).toEqual(["ref:e1"]);
      expect(result.summary.verdict).toBe(verdict);
      expect(result.summary.steps).toMatchObject([{ stepId: "trash", ok: false }]);
      // One vision call in total: shared for a batch, its own for an at_most_once step.
      expect(aiCalls.map(purposeOf).filter((purpose) => purpose.startsWith("vision"))).toEqual([
        effect === "at_most_once" ? "vision:trash" : "vision-batch:trash,edit",
      ]);
    });
  }

  test("deferred mode continues after a failed click by resolving the second step on its own", async () => {
    const { result, clicked, aiCalls } = await runTwo({
      run: { assertions: "deferred" },
      click: (_d, index) =>
        index === 0
          ? makeFailureBatch("timeout", { dispatchState: "uncertain" })
          : makeSuccessBatch("ref:e2"),
    });
    expect(clicked).toEqual(["ref:e1", "ref:e2"]);
    expect(result.summary.verdict).toBe("failed");
    expect(result.summary.steps.map((s) => [s.stepId, s.ok])).toEqual([
      ["trash", false],
      ["edit", true],
    ]);
    expect(aiCalls.map(purposeOf)).toContain("vision:edit");
  });

  const elsewhere = { ...iconsSnapshot(), url: "http://localhost:3000/next" };
  const edited = {
    ...iconsSnapshot(),
    accessibilityTree: [{ role: "heading", name: "Item deleted", ref: "n1" }],
  };
  const replaced = makeSnapshot({
    url: ICONS_URL,
    interactiveElements: [makeInteractiveElement({ ref: "e9", role: "button", name: "Edit" })],
  });
  const renamed = makeSnapshot({
    url: ICONS_URL,
    interactiveElements: [
      makeInteractiveElement({ ref: "e2", role: "button", name: "Discard edits" }),
    ],
  });
  for (const [change, snapshot, reused] of [
    ["renamed the target", renamed, false],
    ["replaced the target", replaced, false],
    ["opened another URL", elsewhere, false],
    ["changed other content", edited, true],
  ] as const) {
    test(`first click ${change}: the pick is ${reused ? "reused" : "resolved again"}`, async () => {
      const { clicked, aiCalls } = await runTwo({
        click: (d) => {
          d.setSnapshot(snapshot);
          return makeSuccessBatch("ref:e1");
        },
        // A fresh look at the changed page declines the second target.
        responses: [both, { output: { decision: "give_up", reason: "gone" } }],
      });
      expect(clicked).toEqual(reused ? ["ref:e1", "ref:e2"] : ["ref:e1"]);
      expect(aiCalls.map(purposeOf).includes("vision:edit")).toBe(!reused);
    });
  }

  test("max_steps stops the batch before a step the run may not start", async () => {
    const { result, clicked } = await runTwo({ run: { max_steps: 1 } });
    expect(clicked).toEqual(["ref:e1"]);
    expect(result.summary.steps.map((s) => s.stepId)).toEqual(["trash"]);
  });

  for (const [stop, options, verdict] of [
    [
      "budget",
      { responses: [{ output: { not_picks: true } }, single], run: { max_screenshots: 2 } },
      "inconclusive",
    ],
    [
      "advisor budget",
      {
        responses: [
          { output: { picks: [pick("trash"), { key: "edit", decision: "give_up" }] } },
          { output: { decision: "give_up" } },
        ],
        run: { max_model_calls: 2 },
      },
      "inconclusive",
    ],
    [
      "driver error",
      {
        click: (_d: MockDriver, index: number) => {
          if (index === 1) throw new Error("browser lost");
          return makeSuccessBatch("ref:e1");
        },
      },
      "failed",
    ],
  ] as const) {
    test(`a ${stop} at the second step keeps the first click's evidence`, async () => {
      const { result, clicked } = await runTwo(options as unknown as Parameters<typeof runTwo>[0]);
      expect(clicked).toEqual(stop === "driver error" ? ["ref:e1", "ref:e2"] : ["ref:e1"]);
      expect(result.summary.verdict).toBe(verdict);
      expect(result.summary.steps).toMatchObject([
        { stepId: "trash", ok: true, dispatchState: "dispatched" },
        { stepId: "edit", ok: false },
      ]);
    });
  }

  test("an unsent failure at the second step is reported, not tried again", async () => {
    const { result, clicked } = await runTwo({
      click: (_d, index) =>
        index === 0
          ? makeSuccessBatch("ref:e1")
          : makeFailureBatch("timeout", { dispatchState: "not_dispatched", retrySafe: false }),
    });
    expect(clicked).toEqual(["ref:e1", "ref:e2"]);
    expect(result.summary.verdict).toBe("failed");
    expect(result.summary.steps).toMatchObject([
      { stepId: "trash", ok: true },
      { stepId: "edit", ok: false, dispatchState: "not_dispatched" },
    ]);
  });

  test("two steps that end up with the same id are not batched together", async () => {
    const { result, clicked } = await runTwo({
      toml: flow().replace('id = "edit"', 'id = "trash"'),
    });
    expect(clicked).toHaveLength(2);
    expect(result.summary.steps).toHaveLength(2);
  });

  test("a browser lost after two observe clicks still reports both", async () => {
    const { result, clicked } = await runTwo({
      toml: flow({ effect: "observe" }),
      click: (d, index) => {
        if (index === 1)
          d.setDialogPolicy = () => {
            throw new Error("browser lost");
          };
        return makeSuccessBatch(`ref:e${index + 1}`);
      },
    });
    expect(clicked).toEqual(["ref:e1", "ref:e2"]);
    expect(result.summary.steps.map((s) => [s.stepId, s.dispatchState])).toEqual([
      ["trash", "dispatched"],
      ["edit", "dispatched"],
    ]);
  });

  test("a driver error during the first batched click is reported as uncertain", async () => {
    const { result, clicked } = await runTwo({
      click: () => {
        throw new Error("browser lost");
      },
    });
    expect(clicked).toEqual(["ref:e1"]);
    expect(result.summary.steps).toMatchObject([
      { stepId: "trash", ok: false, dispatchState: "uncertain", retrySafe: false },
    ]);
  });

  test("a custom batch resolver cannot act twice on steps that share an id", async () => {
    const asked: string[][] = [];
    const { result, clicked } = await runTwo({
      toml: flow()
        .replace("[[steps]]", '[inputs.name]\ntype = "string"\ndefault = "trash"\n\n[[steps]]')
        .replace('id = "edit"', 'id = "${inputs.name}"'),
      responses: [single],
      onRuntime: (runtime) => {
        runtime.hooks.resolveBatchL3 = async (steps) => {
          asked.push(steps.map((step) => step.id));
          return [];
        };
      },
    });
    expect(asked).toEqual([]);
    expect(clicked).toHaveLength(2);
    expect(result.summary.steps).toHaveLength(2);
  });

  const secretFill = flow({ first: "secret = true" }).replace(
    'do = "click"\ntarget = "bin icon"',
    'do = "fill"\nvalue = "hunter2-secret"\ntarget = "bin icon"',
  );
  const quoteSecret = (): never => {
    throw new Error("could not type hunter2-secret");
  };
  for (const [name, options] of [
    ["a batched step", { toml: secretFill, click: quoteSecret }],
    [
      "a step the batch left to a single vision call",
      {
        toml: secretFill,
        click: quoteSecret,
        responses: [{ output: { picks: [] } }, single],
      },
    ],
    [
      "a retry reason",
      {
        toml: secretFill,
        click: () =>
          makeFailureBatch("timeout", {
            dispatchState: "uncertain",
            retrySafe: false,
            retryReason: "could not type hunter2-secret",
          }),
      },
    ],
    [
      "a later step that never got its turn",
      {
        toml: `${flow()}\n[[steps]]\nid = "again"\ndo = "fill"\nvalue = "hunter2-secret"\nsecret = true\ntarget = "pencil icon"\ntier_hint = "vision"\neffect = "idempotent"\n`,
        responses: [{ output: { picks: ["trash", "edit", "again"].map(pick) } }],
        click: (d: MockDriver, index: number) => {
          if (index < 2) return makeSuccessBatch(`ref:e${index + 1}`);
          d.setDialogPolicy = () => {
            throw new Error("browser lost");
          };
          return quoteSecret();
        },
      },
    ],
  ] as const) {
    test(`a driver error that quotes a secret is redacted: ${name}`, async () => {
      const { result } = await runTwo(options as unknown as Parameters<typeof runTwo>[0]);
      const files = await Promise.all(
        ["run.jsonl", "trace.jsonl", "summary.json"].map((file) =>
          readFile(join(result.runDir, file), "utf8"),
        ),
      );
      expect(files.join()).toContain("could not type");
      expect(files.join()).not.toContain("hunter2-secret");
    });
  }

  test("a browser lost after three clicks still reports the third click", async () => {
    const toml = `${flow()}\n[[steps]]\nid = "again"\ndo = "click"\ntarget = "pencil icon"\ntier_hint = "vision"\neffect = "idempotent"\n`;
    const { result, clicked } = await runTwo({
      toml,
      responses: [{ output: { picks: ["trash", "edit", "again"].map(pick) } }],
      click: (d, index) => {
        if (index === 2)
          d.setDialogPolicy = () => {
            throw new Error("browser lost");
          };
        return makeSuccessBatch(index === 0 ? "ref:e1" : "ref:e2");
      },
    });
    expect(clicked).toHaveLength(3);
    expect(result.summary.verdict).not.toBe("passed");
    expect(result.summary.steps.map((s) => [s.stepId, s.dispatchState])).toEqual([
      ["trash", "dispatched"],
      ["edit", "dispatched"],
      ["again", "dispatched"],
    ]);
  });

  test("a browser lost after both clicks still reports the second click", async () => {
    const { result } = await runTwo({
      click: (d, index) => {
        if (index === 1) {
          let turns = 0;
          d.setDialogPolicy = () => {
            if (++turns === 1) throw new Error("browser lost");
          };
        }
        return makeSuccessBatch(`ref:e${index + 1}`);
      },
    });
    expect(result.summary.steps).toMatchObject([
      { stepId: "trash", ok: true },
      { stepId: "edit", ok: false, dispatchState: "dispatched" },
    ]);
  });

  test("recording saves each step's frame before the next click", async () => {
    const { d } = await runTwo({ record: true });
    const order = d.calls.map((call) => call.method);
    expect(order.filter((method) => method === "batch" || method === "saveScreenshot")).toEqual([
      "batch",
      "saveScreenshot",
      "batch",
      "saveScreenshot",
    ]);
  });

  test("the planner does not check a step the batch already ran", async () => {
    const { result, clicked, aiCalls } = await runTwo({ staleLock: true, run: { max_replans: 0 } });
    expect(clicked).toEqual(["ref:e1", "ref:e2"]);
    expect(result.summary.verdict).toBe("passed");
    expect(aiCalls.map(purposeOf)).toEqual(["vision-batch:trash,edit"]);
  });

  test("a step whose text comes from a runtime capture is not batched", async () => {
    const { d, result } = await runTwo({
      toml: flow({ second: "" })
        .replace(
          "[[steps]]",
          '[[steps]]\nid = "read"\ndo = "wait"\nms = 0\ncapture = { name = "icon", type = "url" }\n\n[[steps]]',
        )
        .replace("pencil icon", "pencil ${capture.icon}"),
    });
    expect(result.summary.verdict).toBe("passed");
    expect(JSON.stringify(d.callsTo("resolveAll"))).not.toContain("${capture");
  });

  test("a step's capture is read before the next click", async () => {
    const { clicked } = await runTwo({
      toml: flow({ first: 'capture = { name = "after", type = "url" }' }),
      click: (d) => {
        d.currentUrl = () => Promise.reject(new Error("page lost"));
        return makeSuccessBatch("ref:e1");
      },
    });
    expect(clicked).toEqual(["ref:e1"]);
  });

  test("a step's dialog policy is set before its own click", async () => {
    const { d } = await runTwo({
      toml: flow({ second: 'dialog = "accept"' }),
    });
    const order = d.calls
      .filter((call) => call.method === "batch" || call.method === "setDialogPolicy")
      .map((call) => (call.method === "batch" ? "click" : call.args[0]));
    expect(order.slice(-3)).toEqual(["click", "accept", "click"]);
  });
});
