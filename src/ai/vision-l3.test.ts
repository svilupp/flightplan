// Flightplan — L3 vision BATCHING tests (PLAN_v003 §4 v003-3; OFFLINE + deterministic).
//
// NO network, NO AI SDK: every model call goes through a FAKE `GenerateFn` returning canned
// `{ output, usage }`, and the page boundary is `MockDriver`. Covers the batch spine:
//   (a) ≥2 same-page vision targets resolve in ONE screenshot + ONE vision call.
//   (b) a malformed / partial batch response cleanly falls back to single-call-per-target.
// Plus the orchestrator `resolveVisionBatch` wiring (attempts recorded; L4 fall-through).

import { describe, expect, test } from "bun:test";
import type { AiCallEvent } from "../artifacts/events.ts";
import {
  MockDriver,
  makeInteractiveElement,
  makeRankedCandidate,
  makeSnapshot,
  makeSuccessBatch,
} from "../driver/index.ts";
import type { Step } from "../flow/types.ts";
import type { ResolveContext, StepExecution } from "../ladder/index.ts";
import { resolveVisionBatch } from "../ladder/orchestrator.ts";
import { createAiRuntime } from "./runtime.ts";
import type { AiCallSink, GenerateFn, GenerateRequest } from "./types.ts";
import { resolveBatchL3, type VisionRuntime } from "./vision-l3.ts";

// ---------------------------------------------------------------------------
// Test doubles (mirrors ai.test.ts)
// ---------------------------------------------------------------------------

class RecordingSink implements AiCallSink {
  readonly events: Array<Omit<AiCallEvent, "ts" | "type">> = [];
  emitAiCall(p: Omit<AiCallEvent, "ts" | "type">): void {
    this.events.push(p);
  }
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

/** Build a VisionRuntime + the shared runtime (for hooks) from a fake generate + sink. */
function buildVisionRuntime(generate: GenerateFn, sink: AiCallSink) {
  const ai = createAiRuntime({ config: {}, generate, aiWriter: sink });
  const rt: VisionRuntime = {
    registry: ai.registry,
    budget: ai.budget,
    cost: ai.cost,
    generate: ai.generate!,
    aiWriter: ai.aiWriter,
  };
  return { rt, ai };
}

const clickStep = (id: string, target: string): Step => ({ id, do: "click", target });

function ctxFor(driver: MockDriver, ai?: ResolveContext["ai"]): ResolveContext {
  return { driver, ...(ai ? { ai } : {}), now: () => 0 };
}

/**
 * A MockDriver whose native ranking answers per-target by intent: the `save` intent surfaces the
 * "Save" button, the `trash`/`delete` intent surfaces the "Delete" button — so each batched target
 * has its OWN distinct candidate and index 0 maps back to a different element.
 */
function twoIconPage(): MockDriver {
  const d = new MockDriver();
  d.setSnapshot(
    makeSnapshot({
      interactiveElements: [
        makeInteractiveElement({ ref: "e1", role: "button", name: "Save" }),
        makeInteractiveElement({ ref: "e2", role: "button", name: "Delete" }),
      ],
    }),
  );
  d.setSignature("http://x/icons|sig");
  d.onResolveAll((intent) => {
    if (/save|disk|floppy/i.test(intent)) {
      return [makeRankedCandidate({ ref: "e1", role: "button", name: "Save", score: 0.3 })];
    }
    return [makeRankedCandidate({ ref: "e2", role: "button", name: "Delete", score: 0.3 })];
  });
  return d;
}

// ---------------------------------------------------------------------------
// (a) Batch happy path — ≥2 targets, ONE screenshot, ONE vision call
// ---------------------------------------------------------------------------

describe("resolveBatchL3 — ≥2 same-page vision targets resolve in a single call", () => {
  test("one screenshot + one vision call answers both targets, each acts", async () => {
    const d = twoIconPage();
    d.enqueueScreenshot("BATCHSHOT"); // the ONE shared screenshot
    d.enqueueBatchResult(makeSuccessBatch("role:button:Save")); // target A acts
    d.enqueueBatchResult(makeSuccessBatch("role:button:Delete")); // target B acts

    const sink = new RecordingSink();
    const { fn, calls } = makeFakeGenerate([
      {
        output: {
          picks: [
            { key: "s1", decision: "pick", index: 0, confidence: 0.95 },
            { key: "s2", decision: "pick", index: 0, confidence: 0.9 },
          ],
        },
      },
    ]);
    const { rt } = buildVisionRuntime(fn, sink);

    const execs = await resolveBatchL3(
      rt,
      [clickStep("s1", "save disk icon"), clickStep("s2", "trash icon")],
      ctxFor(d),
    );

    expect(execs).toHaveLength(2);
    expect(execs.every((e) => e.ok && e.tier === "L3")).toBe(true);
    expect(execs[0]!.pinnedLabel).toBe("Save");
    expect(execs[1]!.pinnedLabel).toBe("Delete");

    // ONE screenshot for the whole batch; exactly ONE model call (a batch, not N singles).
    expect(d.callsTo("screenshot")).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.modelRole).toBe("vision");
    expect(sink.events.filter((e) => e.role === "vision")).toHaveLength(1);
    expect(sink.events[0]!.purpose).toBe("vision-batch:s1,s2");
    // The batch prompt is keyed per target.
    const promptText = calls[0]!.messages?.[0]?.content.find((c) => c.type === "text")?.text ?? "";
    expect(promptText).toContain('key="s1"');
    expect(promptText).toContain('key="s2"');
  });
});

// ---------------------------------------------------------------------------
// (b) Malformed / partial batch → per-target fallback to single-call-per-target
// ---------------------------------------------------------------------------

describe("resolveBatchL3 — a malformed / partial batch never acts on an unanswered target", () => {
  const good = { key: "s1", decision: "pick", index: 0, confidence: 0.95 };
  const fallback = { output: { decision: "pick", index: 0, confidence: 0.9 } };

  for (const [name, output, purposes] of [
    ["malformed response: the first target uses its own call", { totally: "wrong" }, ["vision:s1"]],
    ["missing second key", { picks: [good] }, ["vision-batch:s1,s2"]],
    [
      "off-contract second pick",
      { picks: [good, { key: "s2", decision: "not-a-valid-decision", index: 0 }] },
      ["vision-batch:s1,s2"],
    ],
    [
      "second target given up",
      { picks: [good, { key: "s2", decision: "give_up", reason: "no match" }] },
      ["vision-batch:s1,s2"],
    ],
  ] as const) {
    test(`${name}; the second is left for its own turn`, async () => {
      const d = twoIconPage();
      d.setBatchResult(makeSuccessBatch("role:button:Save"));
      const sink = new RecordingSink();
      const { rt } = buildVisionRuntime(makeFakeGenerate([{ output }, fallback]).fn, sink);

      const execs = await resolveBatchL3(
        rt,
        [clickStep("s1", "save disk icon"), clickStep("s2", "trash icon")],
        ctxFor(d),
      );

      expect(execs).toHaveLength(1);
      expect(execs[0]).toMatchObject({ ok: true, tier: "L3", pinnedLabel: "Save" });
      expect(d.callsTo("batch")).toHaveLength(1);
      expect(sink.events.map((event) => event.purpose)).toEqual([...purposes]);
    });
  }

  test("a duplicated key is treated as unanswered and falls back", async () => {
    const d = twoIconPage();
    d.setScreenshot("SHOT");
    d.enqueueBatchResult(makeSuccessBatch("role:button:Delete")); // s2 acts from the batch pick
    d.enqueueBatchResult(makeSuccessBatch("role:button:Save")); // s1 fallback single

    const sink = new RecordingSink();
    // s1 appears twice (ambiguous) → dropped → fallback. s2 answered once → used from the batch.
    const { fn, calls } = makeFakeGenerate([
      {
        output: {
          picks: [
            { key: "s1", decision: "pick", index: 0, confidence: 0.9 },
            { key: "s1", decision: "pick", index: 0, confidence: 0.8 },
            { key: "s2", decision: "pick", index: 0, confidence: 0.9 },
          ],
        },
      },
      { output: { decision: "pick", index: 0, confidence: 0.9 } }, // s1 fallback single
    ]);
    const { rt } = buildVisionRuntime(fn, sink);

    const execs = await resolveBatchL3(
      rt,
      [clickStep("s1", "save disk icon"), clickStep("s2", "trash icon")],
      ctxFor(d),
    );

    expect(execs.every((e) => e.ok)).toBe(true);
    expect(calls).toHaveLength(2); // batch + 1 fallback (s1 only)
    const purposes = sink.events.map((e) => e.purpose);
    expect(purposes).toContain("vision:s1");
    expect(purposes).not.toContain("vision:s2");
  });
});

// ---------------------------------------------------------------------------
// Degenerate + escalation cases
// ---------------------------------------------------------------------------

describe("resolveBatchL3 — degrade + escalate", () => {
  test("an at_most_once first step is resolved alone", async () => {
    const d = twoIconPage();
    const { fn, calls } = makeFakeGenerate([
      { output: { decision: "pick", index: 0, confidence: 0.9 } },
    ]);
    const { rt } = buildVisionRuntime(fn, new RecordingSink());
    const first = { ...clickStep("s1", "save disk icon"), effect: "at_most_once" } as Step;
    const execs = await resolveBatchL3(rt, [first, clickStep("s2", "trash icon")], ctxFor(d));
    expect(execs).toHaveLength(1);
    expect(d.callsTo("batch")).toHaveLength(1);
    expect(calls).toHaveLength(1); // no shared call was made for the group
  });

  const rows = (...refs: string[]) =>
    refs.map((ref) => makeRankedCandidate({ ref, role: "button", name: "Save" }));

  test("a later pick is checked against the candidates the model was shown", async () => {
    const d = twoIconPage();
    d.setSnapshot(
      makeSnapshot({
        interactiveElements: ["e1", "e2", "e3"].map((ref) =>
          makeInteractiveElement({ ref, role: "button", name: "Save" }),
        ),
      }),
    );
    d.onBatch((steps) => makeSuccessBatch(String(steps[0]!.selector)));
    // Number 1 was a hidden repeat of e2 when the model answered, and is offered only afterwards.
    d.onResolveAll(() =>
      d.callsTo("batch").length === 0 ? rows("e2", "e2", "e1") : rows("e3", "e2", "e1"),
    );
    const { fn } = makeFakeGenerate([
      {
        output: {
          picks: [
            { key: "s1", decision: "pick", index: 0, confidence: 0.9 },
            { key: "s2", decision: "pick", index: 1, confidence: 0.9 },
          ],
        },
      },
    ]);
    const { rt } = buildVisionRuntime(fn, new RecordingSink());
    const steps = [clickStep("s1", "save disk icon"), clickStep("s2", "save icon")];
    expect(await resolveBatchL3(rt, steps, ctxFor(d))).toHaveLength(1);
    expect(d.callsTo("batch")).toHaveLength(1);
  });

  test("a number the model was not offered is refused", async () => {
    const d = twoIconPage();
    // Two rows for e1: the packet offers 0 and 2 only.
    d.onResolveAll(() =>
      ["e1", "e1", "e2"].map((ref) => makeRankedCandidate({ ref, role: "button", name: ref })),
    );
    const { fn } = makeFakeGenerate([{ output: { decision: "pick", index: 1, confidence: 0.9 } }]);
    const { rt } = buildVisionRuntime(fn, new RecordingSink());
    const [exec] = await resolveBatchL3(rt, [clickStep("s1", "save disk icon")], ctxFor(d));
    expect(exec).toMatchObject({ ok: false, escalate: true });
    expect(d.callsTo("batch")).toHaveLength(0);
  });

  test("a single-step group degrades to one single-target vision call", async () => {
    const d = twoIconPage();
    d.setScreenshot("SHOT");
    d.enqueueBatchResult(makeSuccessBatch("role:button:Save"));

    const sink = new RecordingSink();
    const { fn, calls } = makeFakeGenerate([
      { output: { decision: "pick", index: 0, confidence: 0.9 } },
    ]);
    const { rt } = buildVisionRuntime(fn, sink);

    const execs = await resolveBatchL3(rt, [clickStep("s1", "save disk icon")], ctxFor(d));

    expect(execs).toHaveLength(1);
    expect(execs[0]!.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(sink.events[0]!.purpose).toBe("vision:s1"); // single, not batch
  });

  const weak = { decision: "pick", index: 0, confidence: 0.3 };

  for (const [name, ids, output] of [
    ["single", ["s1"], weak],
    [
      "batch",
      ["s1", "s2"],
      {
        picks: [
          { key: "s1", decision: "pick", index: 0, confidence: 0.95 },
          { key: "s2", ...weak },
        ],
      },
    ],
  ] as const) {
    test(`a ${name} pick below the confidence threshold never acts`, async () => {
      const d = twoIconPage();
      d.setBatchResult(makeSuccessBatch("role:button:Save"));
      const { rt } = buildVisionRuntime(makeFakeGenerate([{ output }]).fn, new RecordingSink());

      const execs = await resolveBatchL3(
        rt,
        ids.map((id) => clickStep(id, id === "s1" ? "save disk icon" : "trash icon")),
        ctxFor(d),
      );

      // The first target escalates. A later one is left for its own turn.
      expect(execs).toHaveLength(1);
      expect(execs[0]!.ok).toBe(ids.length > 1);
      if (ids.length === 1) {
        expect(execs[0]).toMatchObject({ escalate: true, dispatchState: "not_dispatched" });
        expect(execs[0]!.error).toContain("confidence 0.3");
      }
      expect(d.callsTo("batch")).toHaveLength(ids.length - 1);
    });
  }
});

// ---------------------------------------------------------------------------
// Orchestrator wiring — resolveVisionBatch records attempts + L4 fall-through
// ---------------------------------------------------------------------------

describe("resolveVisionBatch (orchestrator) — one L3 attempt per target + L4 fall-through", () => {
  test("records one L3 attempt per target and returns one LadderResult each", async () => {
    const d = twoIconPage();
    d.enqueueScreenshot("SHOT");
    d.enqueueBatchResult(makeSuccessBatch("role:button:Save"));
    d.enqueueBatchResult(makeSuccessBatch("role:button:Delete"));

    const sink = new RecordingSink();
    const { fn } = makeFakeGenerate([
      {
        output: {
          picks: [
            { key: "s1", decision: "pick", index: 0, confidence: 0.95 },
            { key: "s2", decision: "pick", index: 0, confidence: 0.9 },
          ],
        },
      },
    ]);
    const { rt } = buildVisionRuntime(fn, sink);

    const steps = [clickStep("s1", "save disk icon"), clickStep("s2", "trash icon")];
    const results = await resolveVisionBatch(steps, ctxFor(d), (ss, c) =>
      resolveBatchL3(rt, ss, c),
    );

    expect(results).toHaveLength(2);
    for (const r of results) {
      expect(r.execution.ok).toBe(true);
      expect(r.attempts).toHaveLength(1);
      expect(r.attempts[0]!.tier).toBe("L3");
    }
  });

  test("an escalating batched target climbs to the L4 advisor when wired", async () => {
    const d = twoIconPage();
    d.enqueueScreenshot("SHOT");

    const sink = new RecordingSink();
    // s1 gives up in the batch → escalates → the wired classifyL4 stub classifies it.
    const { fn } = makeFakeGenerate([
      {
        output: {
          picks: [{ key: "s1", decision: "give_up", reason: "no match" }],
        },
      },
    ]);
    const { rt } = buildVisionRuntime(fn, sink);

    let l4Calls = 0;
    const classifyL4 = async (
      _step: Step,
      _prior: StepExecution,
      _ctx: ResolveContext,
    ): Promise<StepExecution> => {
      l4Calls += 1;
      return { ok: false, tier: "L4", escalate: false, advisory: { kind: "flake", reason: "x" } };
    };

    // s2 was never sent, so it gets neither a result nor an advisor call.
    const results = await resolveVisionBatch(
      [clickStep("s1", "save disk icon"), clickStep("s2", "trash icon")],
      ctxFor(d, { classifyL4 }),
      (ss, c) => resolveBatchL3(rt, ss, c),
    );

    expect(results).toHaveLength(1);
    expect(l4Calls).toBe(1);
    expect(results[0]!.attempts.map((a) => a.tier)).toEqual(["L3", "L4"]);
    expect(results[0]!.execution.tier).toBe("L4");
    expect(d.callsTo("batch")).toHaveLength(0);
  });
});
