// Tests for L0 per-target revalidation (L0 cache-hit quality — Layer 3).
//
// Pure snapshot-only matching: given a cached recipe and a fresh snapshot's interactive elements,
// does the cached selector (or a candidate) still uniquely resolve the locked target?

import { describe, expect, test } from "bun:test";
import type { InteractiveElement } from "../driver/index.ts";
import { makeInteractiveElement } from "../driver/index.ts";
import type { StrategyEntry } from "../lock/types.ts";
import { parseDurableSelector, racePortfolio, revalidateCachedTarget } from "./revalidate.ts";
import type { CachedRecipe } from "./types.ts";

function entry(
  kind: StrategyEntry["kind"],
  selector: string,
  greens = 1,
  over: Partial<StrategyEntry> = {},
): StrategyEntry {
  return { kind, selector, greens, ...over };
}

describe("parseDurableSelector", () => {
  test("role_name → role + name", () => {
    expect(parseDurableSelector("role:button:Save")).toEqual({ role: "button", name: "Save" });
  });
  test("exact name markers and literal suffixes are understood by lock validation", () => {
    expect(parseDurableSelector('role:button:="Save [2]"')).toEqual({
      role: "button",
      name: "Save [2]",
    });
    expect(parseDurableSelector('role:button:="Save"[2]')).toEqual({
      role: "button",
      name: "Save",
      index: 2,
    });
    expect(parseDurableSelector('text:="Save [2]"')).toEqual({ text: "Save [2]" });
    expect(parseDurableSelector('text:"Save"')).toEqual({ text: "Save" });
  });

  test("role-only → role", () => {
    expect(parseDurableSelector("role:button")).toEqual({ role: "button" });
  });
  test("testid → exact attribute key and value", () => {
    expect(parseDurableSelector("[data-testid='save']")).toEqual({
      attr: { key: "data-testid", value: "save" },
    });
    expect(parseDurableSelector("[data-qa=go]")).toEqual({ attr: { key: "data-qa", value: "go" } });
  });
  test("label → aria-label / placeholder attr", () => {
    expect(parseDurableSelector("[aria-label='Close']")).toEqual({
      attr: { key: "aria-label", value: "Close" },
    });
  });
  test("scoped_text → text", () => {
    expect(parseDurableSelector("text:Continue")).toEqual({ text: "Continue" });
  });
  test("fingerprint → role + name", () => {
    expect(parseDurableSelector("fingerprint:role=button;name=Save")).toEqual({
      fingerprint: { role: "button", name: "Save" },
    });
    expect(parseDurableSelector("fingerprint:button|Save|")).toEqual({
      fingerprint: { role: "button", name: "Save" },
    });
  });
  test("native role bracket name → role + name", () => {
    expect(parseDurableSelector('role:button[name="Save"]')).toEqual({
      role: "button",
      name: "Save",
    });
  });
  test("a bare css / unknown selector → undefined (cannot revalidate on it)", () => {
    expect(parseDurableSelector(".btn.primary")).toBeUndefined();
    expect(parseDurableSelector("ref:e1")).toBeUndefined();
  });
});

test("revalidateCachedTarget maps the winner back to the matching recipe candidate", () => {
  const candidate: CachedRecipe = { selector: "[data-testid='save']", strategy: "testid" };
  const recipe: CachedRecipe = {
    selector: "role:button:Old Label", // gone
    strategy: "role_name",
    candidates: [candidate],
  };
  const r = revalidateCachedTarget(recipe, [
    makeInteractiveElement({
      ref: "e9",
      role: "button",
      name: "Save",
      attributes: { "data-testid": "save" },
    }),
  ]);
  expect(r.ok).toBe(true);
  expect(r.element?.ref).toBe("e9");
  expect(r.recipe).toBe(candidate);

  const old = makeInteractiveElement({ ref: "e1", role: "button", name: "Old Label" });
  const headOnly: CachedRecipe = { selector: "role:button:Old Label", strategy: "role_name" };
  expect(revalidateCachedTarget(headOnly, [old]).recipe).toBe(headOnly);
  expect(revalidateCachedTarget(recipe, []).ok).toBe(false);
});

describe("racePortfolio (DESIGN §3.2)", () => {
  const NOW = 0;

  test("ALL AGREE: multiple strategies resolve the SAME element → high confidence, all agreed", () => {
    const els: InteractiveElement[] = [
      makeInteractiveElement({
        ref: "e1",
        role: "button",
        name: "Save",
        attributes: { "data-testid": "save", "aria-label": "Save" },
      }),
      makeInteractiveElement({ ref: "e2", role: "button", name: "Cancel" }),
    ];
    const race = racePortfolio(
      [
        entry("testid", "[data-testid='save']"),
        entry("role_name", "role:button:Save"),
        entry("label", "[aria-label='Save']"),
      ],
      els,
      NOW,
    );
    expect(race.ok).toBe(true);
    expect(race.element?.ref).toBe("e1");
    expect(race.agreed).toHaveLength(3); // all three point at e1
    expect(race.drifted).toHaveLength(0);
    expect(race.agreement).toBe("3/3");
  });

  test("PARTIAL AGREEMENT: two weak backers beat one strategy with a better record", () => {
    const els: InteractiveElement[] = [
      makeInteractiveElement({ ref: "e2", role: "button", name: "Wrong" }),
      makeInteractiveElement({
        ref: "e1",
        role: "button",
        name: "Save",
        attributes: { "data-testid": "save", "aria-label": "Save" },
      }),
    ];
    const race = racePortfolio(
      [
        entry("role_name", "role:button:Wrong", 20, { last_ok: new Date(NOW).toISOString() }),
        entry("testid", "[data-testid='save']"),
        entry("label", "[aria-label='Save']"),
      ],
      els,
      NOW,
    );
    expect(race.element?.ref).toBe("e1");
    expect(race.winner?.selector).toBe("[data-testid='save']");
    expect(race.drifted.map((d) => d.selector)).toEqual(["role:button:Wrong"]);
    expect(race.agreement).toBe("2/3");
  });

  test("SINGLE RESOLVE: exactly one strategy resolves → act (lower confidence)", () => {
    const els: InteractiveElement[] = [
      makeInteractiveElement({
        ref: "e1",
        role: "button",
        name: "Save",
        attributes: { "data-testid": "save" },
      }),
    ];
    const race = racePortfolio(
      [
        entry("role_name", "role:button:Gone"), // absent
        entry("testid", "[data-testid='save']"), // resolves
      ],
      els,
      NOW,
    );
    expect(race.ok).toBe(true);
    expect(race.winner?.selector).toBe("[data-testid='save']");
    expect(race.agreement).toBe("1/2");
  });

  test("NONE resolve → clean miss", () => {
    const els: InteractiveElement[] = [
      makeInteractiveElement({ ref: "e1", role: "button", name: "Totally Different" }),
    ];
    const race = racePortfolio([entry("role_name", "role:button:Save")], els, NOW);
    expect(race.ok).toBe(false);
    expect(race.agreement).toBe("0/1");
  });

  test("an identity shared by two elements does not resolve", () => {
    const els = ["e1", "e2"].map((ref) =>
      makeInteractiveElement({ ref, role: "button", name: "Save" }),
    );
    expect(racePortfolio([entry("role_name", "role:button:Save")], els, NOW).ok).toBe(false);
  });

  test("DISAGREEMENT (no majority): prefer the best recency-weighted track record", () => {
    // Two strategies each resolve a DIFFERENT element (1 backer each) → tie on count. The one with
    // the better track record wins; the other drifts.
    const els: InteractiveElement[] = [
      makeInteractiveElement({ ref: "e1", role: "button", name: "Alpha" }),
      makeInteractiveElement({ ref: "e2", role: "button", name: "Beta" }),
    ];
    const race = racePortfolio(
      [
        entry("role_name", "role:button:Beta", 1, { last_ok: new Date(NOW).toISOString() }),
        entry("role_name", "role:button:Alpha", 20, { last_ok: new Date(NOW).toISOString() }),
      ],
      els,
      NOW,
    );
    expect(race.ok).toBe(true);
    expect(race.winner?.selector).toBe("role:button:Alpha"); // higher greens → higher score
    expect(race.drifted.map((d) => d.selector)).toContain("role:button:Beta");
  });
});
