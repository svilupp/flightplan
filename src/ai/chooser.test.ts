// Flightplan — `resolveChooserChain` matrix + `HeuristicChooser` unit tests.

import { describe, expect, test } from "bun:test";
import type { CandidateChooser } from "./chooser.ts";
import { ClassifierConfigError, HeuristicChooser, resolveChooserChain } from "./chooser.ts";
import type { CandidatePacketEntry } from "./resolve-common.ts";

function fakeChooser(kind: "jev" | "llm"): CandidateChooser {
  return {
    kind,
    choose: () => Promise.resolve({ kind: "abstain", reason: "fake" }),
  };
}

describe("resolveChooserChain", () => {
  const chainFor = (
    classifier: "auto" | "heuristic" | "jev" | "llm",
    jevAvailable: boolean,
    llmAvailable: boolean,
  ) =>
    resolveChooserChain({
      classifier,
      jevAvailable,
      jevKeyEnv: "TYPESAFE_API_KEY",
      llmAvailable,
      makeJev: () => fakeChooser("jev"),
      makeLlm: () => fakeChooser("llm"),
    });

  test.each([
    { classifier: "auto", jev: true, llm: true, chain: ["jev", "llm", "heuristic"] },
    { classifier: "auto", jev: true, llm: false, chain: ["jev", "heuristic"] },
    { classifier: "auto", jev: false, llm: true, chain: ["llm", "heuristic"] },
    { classifier: "auto", jev: false, llm: false, chain: ["heuristic"] },
    // An explicit classifier is exactly that chooser, whatever other keys are present.
    { classifier: "heuristic", jev: true, llm: true, chain: ["heuristic"] },
    { classifier: "jev", jev: true, llm: true, chain: ["jev"] },
    { classifier: "llm", jev: false, llm: true, chain: ["llm"] },
  ] as const)(
    "$classifier with jev=$jev llm=$llm gives $chain",
    ({ classifier, jev, llm, chain }) => {
      expect(chainFor(classifier, jev, llm).map((c) => c.kind)).toEqual([...chain]);
    },
  );

  test('explicit "jev" without its key names the env NAME, never a value', () => {
    expect(() => chainFor("jev", false, true)).toThrow(ClassifierConfigError);
    expect(() => chainFor("jev", false, true)).toThrow("TYPESAFE_API_KEY");
    expect(() => chainFor("jev", false, true)).not.toThrow(/sk-|Bearer/i);
  });

  test('explicit "llm" with no generative provider throws ClassifierConfigError', () => {
    expect(() => chainFor("llm", true, false)).toThrow(ClassifierConfigError);
  });
});

describe("HeuristicChooser", () => {
  const chooser = new HeuristicChooser();

  test("picks index 0 when score clears the threshold and the top-two gap is wide", async () => {
    const candidates: CandidatePacketEntry[] = [
      { index: 0, role: "button", name: "Save", score: 0.9 },
      { index: 1, role: "button", name: "Cancel", score: 0.3 },
    ];
    const result = await chooser.choose("save it", candidates, {
      step: { id: "s1", do: "click" } as never,
      action: "click",
    });
    expect(result).toMatchObject({ kind: "pick", index: 0, confidence: 0.9 });
  });

  test("abstains on an empty packet", async () => {
    const result = await chooser.choose("save it", [], {
      step: { id: "s1", do: "click" } as never,
      action: "click",
    });
    expect(result.kind).toBe("abstain");
  });

  test("abstains when the top score is below the threshold", async () => {
    const candidates: CandidatePacketEntry[] = [
      { index: 0, role: "button", name: "Save", score: 0.2 },
    ];
    const result = await chooser.choose("save it", candidates, {
      step: { id: "s1", do: "click" } as never,
      action: "click",
    });
    expect(result.kind).toBe("abstain");
  });

  test("abstains when the top-two gap is too narrow (ambiguity shape)", async () => {
    const candidates: CandidatePacketEntry[] = [
      { index: 0, role: "button", name: "Save", score: 0.6 },
      { index: 1, role: "button", name: "Save", score: 0.55 },
    ];
    const result = await chooser.choose("save it", candidates, {
      step: { id: "s1", do: "click" } as never,
      action: "click",
    });
    expect(result.kind).toBe("abstain");
  });
});
