// Flightplan — `LlmChooser`: which model decisions become a pick. Fake generate, no network.

import { describe, expect, test } from "bun:test";
import { BudgetExceededError, BudgetTracker } from "./budget.ts";
import type { ChooseContext } from "./chooser.ts";
import { LlmChooser } from "./chooser-llm.ts";
import { CostAccumulator } from "./cost.ts";
import { resolveRegistry } from "./registry.ts";
import type { CandidatePacketEntry } from "./resolve-common.ts";
import type { GenerateFn } from "./types.ts";

const ctx: ChooseContext = { step: { id: "s1", do: "click" } as never, action: "click" };
// `buildCandidatePacket` drops repeated refs but keeps ranked positions, so indices can skip.
const candidates: CandidatePacketEntry[] = [
  { index: 0, name: "Pay" },
  { index: 2, name: "Cancel" },
].map(({ index, name }) => ({
  index,
  role: "button",
  name,
  score: 0.9,
}));

function choose(decide: () => unknown, budget = new BudgetTracker({})) {
  const generate = (async (req) => ({
    output: decide(),
    model: req.models[0]!,
    usage: { inputTokens: 1, outputTokens: 1 },
  })) as GenerateFn;
  return new LlmChooser({
    generate,
    registry: resolveRegistry({}),
    budget,
    cost: new CostAccumulator(),
    aiWriter: { emitAiCall() {} },
  }).choose("the pay button", candidates, ctx);
}

describe("LlmChooser", () => {
  test("a pick at the 0.5 confidence threshold is returned with its note", async () => {
    const confidence = 0.5;
    expect(
      await choose(() => ({ decision: "pick", index: 2, confidence, note: "second button" })),
    ).toEqual({ kind: "pick", index: 2, confidence, note: "second button" });
  });

  test.each([
    ["just below the threshold", { decision: "pick", index: 0, confidence: 0.49 }],
    ["with no stated confidence", { decision: "pick", index: 0 }],
    ["with no index", { decision: "pick", confidence: 0.9 }],
    ["for an index that was not offered", { decision: "pick", index: 1, confidence: 0.9 }],
    ["withdrawn by give_up", { decision: "give_up", index: 0, confidence: 0.9 }],
  ])("a pick %s abstains", async (_label, decision) => {
    const result = await choose(() => decision);
    expect(result.kind).toBe("abstain");
    expect(result).not.toHaveProperty("escalateTo");
  });

  test("screenshot_needed abstains straight to vision", async () => {
    expect(await choose(() => ({ decision: "screenshot_needed" }))).toMatchObject({
      kind: "abstain",
      escalateTo: "vision",
    });
  });

  test("a failed call is an error result, but an exhausted budget propagates", async () => {
    const fail = () => {
      throw new Error("rate limited");
    };
    expect(await choose(fail)).toMatchObject({
      kind: "error",
      reason: expect.stringContaining("rate limited"),
    });
    await expect(choose(fail, new BudgetTracker({ max_model_calls: 0 }))).rejects.toBeInstanceOf(
      BudgetExceededError,
    );
  });
});
