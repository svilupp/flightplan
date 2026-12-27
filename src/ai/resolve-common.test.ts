// Flightplan — candidate-context tests (P6 plan item #3: gauntlet L2→L3 tier mismatch).
//
// OFFLINE, deterministic: no driver/network involved. Exercises `buildAncestorContextMap` (the
// accessibility-tree walk that derives nearest-heading/landmark context per `ref`) and
// `buildCandidatePacket` (which attaches that context onto the index-numbered packet) directly
// against hand-built `SnapshotNode[]` / `RankedCandidate[]` fixtures — the same shapes
// `gatherCandidates` produces from a real `driver.snapshot()`.

import { describe, expect, test } from "bun:test";
import type { SnapshotNode } from "browser-pilot";
import {
  type BatchStep,
  MockDriver,
  makeInteractiveElement,
  makeRankedCandidate,
  makeSuccessBatch,
} from "../driver/index.ts";
import type { Step } from "../flow/types.ts";
import type { RankedCandidate, ResolveContext } from "../ladder/index.ts";
import { actOnPick, buildAncestorContextMap, buildCandidatePacket } from "./resolve-common.ts";

/** Three near-identical "Save" buttons under three differently-headed panels (the gauntlet shape). */
const GAUNTLET_TREE: SnapshotNode[] = [
  {
    role: "region",
    name: "Billing address",
    ref: "e1",
    children: [{ role: "button", name: "Save", ref: "e2" }],
  },
  {
    role: "region",
    name: "Search filters",
    ref: "e3",
    children: [{ role: "button", name: "Save", ref: "e4" }],
  },
  {
    role: "region",
    name: "Draft message",
    ref: "e5",
    children: [{ role: "button", name: "Save", ref: "e6" }],
  },
  // A button with no named ancestor at all — context should be omitted, not throw.
  { role: "button", name: "Loose Save", ref: "e7" },
];

function rankedFor(ref: string, name = "Save"): RankedCandidate {
  return {
    ref,
    role: "button",
    name,
    selector: `role:button:${name}`,
    strategy: "role_name",
    score: 0.9,
  };
}

describe("buildAncestorContextMap", () => {
  test("maps each ref to its nearest named ancestor", () => {
    const map = buildAncestorContextMap(GAUNTLET_TREE);
    expect(map.get("e2")).toBe("Billing address");
    expect(map.get("e4")).toBe("Search filters");
    expect(map.get("e6")).toBe("Draft message");
  });

  test("omits refs with no named ancestor", () => {
    const map = buildAncestorContextMap(GAUNTLET_TREE);
    expect(map.has("e7")).toBe(false);
  });

  test("indexes a referenced child with context from its ref-less group", () => {
    const group = {
      role: "group",
      name: "Billing address",
      ref: "e1",
      children: [{ role: "button", name: "Save", ref: "e2" }],
    };
    // The locked browser-pilot types require a ref. Newer snapshots can omit it.
    Reflect.deleteProperty(group, "ref");

    expect([...buildAncestorContextMap([group])]).toEqual([["e2", "Billing address"]]);
  });

  test("joins nested named ancestors, nearest-most-specific last, capped at 2", () => {
    const nested: SnapshotNode[] = [
      {
        role: "main",
        name: "Account settings",
        ref: "e1",
        children: [
          {
            role: "region",
            name: "Billing address",
            ref: "e2",
            children: [
              {
                role: "form",
                name: "Address form",
                ref: "e3",
                children: [{ role: "button", name: "Save", ref: "e4" }],
              },
            ],
          },
        ],
      },
    ];
    const map = buildAncestorContextMap(nested);
    // Capped at the 2 nearest named ancestors (outer-first join), not all 3.
    expect(map.get("e4")).toBe("Billing address > Address form");
  });

  test("treats a preceding sibling heading as an implicit section label (real gauntlet DOM shape)", () => {
    // The real `/gauntlet` fixture wraps each "Save" in a plain `<div class="panel">` with no
    // accessible name/role, so browser-pilot's a11y tree flattens heading + button into FLAT
    // SIBLINGS at the root level (no landmark ancestor at all) — verified against a live
    // `driver.snapshot()` of examples/flows/gauntlet.toml's fixture page.
    const flatSiblings: SnapshotNode[] = [
      { role: "heading", name: "Search filters", ref: "e4" },
      { role: "paragraph", name: "", ref: "e5" },
      { role: "button", name: "Save", ref: "e6" },
      { role: "heading", name: "Billing address", ref: "e7" },
      { role: "paragraph", name: "", ref: "e8" },
      { role: "button", name: "Save", ref: "e9" },
      { role: "heading", name: "Draft message", ref: "e10" },
      { role: "paragraph", name: "", ref: "e11" },
      { role: "button", name: "Save", ref: "e12" },
    ];
    const map = buildAncestorContextMap(flatSiblings);
    expect(map.get("e6")).toBe("Search filters");
    expect(map.get("e9")).toBe("Billing address");
    expect(map.get("e12")).toBe("Draft message");
    // A heading is itself a CONTEXT_ROLE, so it maps to its own name (harmless — headings are
    // never candidates), not to whatever preceded it.
    expect(map.get("e4")).toBe("Search filters");
  });
});

describe("buildCandidatePacket", () => {
  test("attaches context by ref when a context map is provided", () => {
    const ranked = [rankedFor("e2"), rankedFor("e4"), rankedFor("e6")];
    const contextByRef = buildAncestorContextMap(GAUNTLET_TREE);
    const packet = buildCandidatePacket(ranked, contextByRef);

    expect(packet).toEqual([
      { index: 0, role: "button", name: "Save", score: 0.9, context: "Billing address" },
      { index: 1, role: "button", name: "Save", score: 0.9, context: "Search filters" },
      { index: 2, role: "button", name: "Save", score: 0.9, context: "Draft message" },
    ]);
  });

  test("omits context field (not just undefined) when no context is found or no map given", () => {
    const ranked = [rankedFor("e7")];
    const contextByRef = buildAncestorContextMap(GAUNTLET_TREE);
    const withMap = buildCandidatePacket(ranked, contextByRef);
    const withoutMap = buildCandidatePacket(ranked);

    expect("context" in withMap[0]!).toBe(false);
    expect("context" in withoutMap[0]!).toBe(false);
  });

  test("candidates with no ref (e.g. synthetic) never get a context lookup", () => {
    const noRef: RankedCandidate = {
      role: "button",
      name: "Save",
      selector: "text:Save",
      strategy: "css",
      score: 0.5,
    };
    const contextByRef = buildAncestorContextMap(GAUNTLET_TREE);
    const packet = buildCandidatePacket([noRef], contextByRef);
    expect("context" in packet[0]!).toBe(false);
  });

  // B3: native ranking (`Driver.resolveAll`) legitimately returns MULTIPLE strategy matches for
  // the SAME physical element (e.g. role_name + label + scoped_text all resolving the same
  // `ref`) — a genuine fallback-selector diversity for lock seeding, but an AI-facing decoy that
  // dilutes probability mass / skews a top-two-gap check. `buildCandidatePacket` must collapse
  // same-`ref` duplicates to ONE packet entry while leaving `ranked` itself untouched.
  test("de-duplicates multiple strategy matches for the SAME ref into one packet entry", () => {
    const ranked: RankedCandidate[] = [
      {
        ref: "e2",
        role: "button",
        name: "Save",
        selector: "role:button:Save",
        strategy: "role_name",
        score: 0.9,
      },
      {
        ref: "e4",
        role: "button",
        name: "Save",
        selector: "role:button:Save",
        strategy: "role_name",
        score: 0.7,
      },
      // Same physical element as the first (e2), matched via a DIFFERENT strategy — the
      // real-world shape observed in the gauntlet fixture (role_name + label + scoped_text,
      // all ref:e2).
      {
        ref: "e2",
        role: "button",
        name: "Save",
        selector: '[aria-label="Save"]',
        strategy: "label",
        score: 0.86,
      },
      {
        ref: "e2",
        role: "button",
        name: "Save",
        selector: 'text:"Save"',
        strategy: "scoped_text",
        score: 0.8,
      },
    ];
    const contextByRef = buildAncestorContextMap(GAUNTLET_TREE);
    const packet = buildCandidatePacket(ranked, contextByRef);

    // Only TWO distinct physical elements (e2, e4) survive, not four.
    expect(packet).toHaveLength(2);
    // The FIRST (highest-scored, since `ranked` is sorted best-first) occurrence per ref wins —
    // `index` stays the ORIGINAL position in `ranked` (0 and 1), NOT renumbered/compacted.
    expect(packet[0]).toEqual({
      index: 0,
      role: "button",
      name: "Save",
      score: 0.9,
      context: "Billing address",
    });
    expect(packet[1]).toEqual({
      index: 1,
      role: "button",
      name: "Save",
      score: 0.7,
      context: "Search filters",
    });
    // `ranked` itself is untouched — the fallback-selector diversity survives for lock seeding.
    expect(ranked).toHaveLength(4);
  });

  test("ref-less duplicates are NOT collapsed by buildCandidatePacket (no unambiguous identity signal)", () => {
    const noRef: RankedCandidate = {
      role: "button",
      name: "Save",
      selector: "text:Save",
      strategy: "css",
      score: 0.5,
    };
    const packet = buildCandidatePacket([noRef, { ...noRef }]);
    expect(packet).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// actOnPick — AI-tier pick candidate ORDERING (the ref-first handoff)
// ---------------------------------------------------------------------------
//
// The AI tier's contract: the model chose THIS specific element by index off a FRESH snapshot
// (page unchanged), so its `ref` is authoritative and non-stale. For a NAMELESS icon element the
// native-ranked `chosen.selector` is the bare, NON-UNIQUE `role:<role>` — ordering that first would
// let browser-pilot's order-honoring `findElement` resolve the FIRST same-role element before the
// ref is ever tried (the candidate-ordering bug). So the action array MUST lead with `ref:eN`.

const clickStep = (id: string, target: string): Step => ({ id, do: "click", target });

function ctxFor(driver: MockDriver): ResolveContext {
  return { driver, now: () => 0 };
}

/** The ordered selector array the (single) batch step was built with. */
function batchSelectors(driver: MockDriver): string[] {
  const call = driver.callsTo("batch")[0];
  const steps = call?.args[0] as BatchStep[] | undefined;
  const selector = steps?.[0]?.selector;
  return Array.isArray(selector) ? selector : selector ? [selector] : [];
}

describe("actOnPick — AI-tier pick candidate ordering", () => {
  test("nameless icon pick leads with ref:<chosen>, not the bare non-unique role selector", async () => {
    // Two NAMELESS icon buttons; native ranking gives each the bare, non-unique `role:button`.
    // The model chose index 1 (e2 — the trash icon), so the action must target e2's ref FIRST.
    const elements = [
      makeInteractiveElement({
        ref: "e1",
        role: "button",
        name: "",
        attributes: { "data-testid": "save" },
      }),
      makeInteractiveElement({
        ref: "e2",
        role: "button",
        name: "",
        attributes: { "data-testid": "trash" },
      }),
    ];
    const ranked: RankedCandidate[] = [
      makeRankedCandidate({
        ref: "e1",
        role: "button",
        name: "",
        selector: "role:button",
        score: 0.3,
      }),
      makeRankedCandidate({
        ref: "e2",
        role: "button",
        name: "",
        selector: "role:button",
        score: 0.3,
      }),
    ];

    const d = new MockDriver();
    // browser-pilot honors ORDER: with ref-first it resolves e2 via the ref and reports `ref:e2`.
    d.enqueueBatchResult(makeSuccessBatch("ref:e2"));

    const exec = await actOnPick(clickStep("s1", "trash icon"), ctxFor(d), {
      tier: "L3",
      chosen: ranked[1]!,
      elements,
      ranked,
      signatureBasis: { sig: "sig", url: "http://x/icons" },
      intentText: "trash icon",
      action: "click",
    });

    // (1) The action array leads with the authoritative ref — NOT the bare `role:button`.
    const selectors = batchSelectors(d);
    expect(selectors[0]).toBe("ref:e2");
    expect(selectors).toEqual(["ref:e2"]);

    // (2) Lock learning re-derives a DURABLE selector from the CHOSEN element (e2's testid), because
    // `selectorUsedToStrategy("ref:e2")` is null. It must be e2's testid, never the bare `role:button`.
    expect(exec.ok).toBe(true);
    expect(exec.tier).toBe("L3");
    expect(exec.strategy).toBe("testid");
    expect(exec.durableSelector).toBe("[data-testid='trash']");
    expect(exec.durableSelector).not.toBe("role:button");
    expect(exec.pinnedLabel).toBeUndefined(); // nameless → no pinned label
  });

  test("nameless icon with NO testid persists a DISCRIMINATING positional selector (cold→warm L0 replay)", async () => {
    // Two NAMELESS icon buttons, NO testid/label/text — native ranking gives each the bare,
    // non-unique `role:button`. Before the wire, the persisted recipe would be that bare
    // `role:button` (non-discriminating → L0 replay gate skips it → warm run re-runs vision). With
    // the sibling context passed to `durableSelectorForElement`, the chosen element persists the
    // discriminating POSITIONAL `role:button[2]`, so a warm run replays deterministically at L0.
    const elements = [
      makeInteractiveElement({ ref: "e1", role: "button", name: "", attributes: {} }),
      makeInteractiveElement({ ref: "e2", role: "button", name: "", attributes: {} }),
    ];
    const ranked: RankedCandidate[] = [
      makeRankedCandidate({
        ref: "e1",
        role: "button",
        name: "",
        selector: "role:button",
        score: 0.3,
      }),
      makeRankedCandidate({
        ref: "e2",
        role: "button",
        name: "",
        selector: "role:button",
        score: 0.3,
      }),
    ];

    const d = new MockDriver();
    // Resolves via the authoritative ref → `selectorUsedToStrategy("ref:e2")` is null → the durable
    // selector is RE-DERIVED from the chosen element (now WITH sibling context).
    d.enqueueBatchResult(makeSuccessBatch("ref:e2"));

    const exec = await actOnPick(clickStep("s1", "trash icon"), ctxFor(d), {
      tier: "L3",
      chosen: ranked[1]!,
      elements,
      ranked,
      signatureBasis: { sig: "sig", url: "http://x/icons" },
      intentText: "trash icon",
      action: "click",
    });

    expect(exec.ok).toBe(true);
    // Discriminating positional selector (e2 is the 2nd button among same-role siblings), NOT bare.
    expect(exec.durableSelector).toBe("role:button[2]");
    expect(exec.durableSelector).not.toBe("role:button");
    expect(exec.strategy).toBe("role_name");
  });

  test("Fix 1: nameless icon with a UNIQUE `[resolve] attributes` hook persists `[data-cmd=…]` (preferred over positional)", async () => {
    // The icon-editor shape: nameless icon buttons carrying only a site-specific `data-cmd` hook.
    // With `ctx.resolveAttributes = ["data-cmd"]` threaded from `[resolve] attributes`, the chosen
    // element persists the DISCRIMINATING, UNIQUE attribute selector `[data-cmd="c2"]` — PREFERRED
    // over the fragile positional `role:button[2]` — so a warm run replays it at L0 (zero vision).
    const elements = [
      makeInteractiveElement({
        ref: "e1",
        role: "button",
        name: "",
        attributes: { "data-cmd": "c1" },
      }),
      makeInteractiveElement({
        ref: "e2",
        role: "button",
        name: "",
        attributes: { "data-cmd": "c2" },
      }),
    ];
    const ranked: RankedCandidate[] = [
      makeRankedCandidate({
        ref: "e1",
        role: "button",
        name: "",
        selector: "role:button",
        score: 0.3,
      }),
      makeRankedCandidate({
        ref: "e2",
        role: "button",
        name: "",
        selector: "role:button",
        score: 0.3,
      }),
    ];

    const d = new MockDriver();
    // Resolves via the authoritative ref → strategy(ref) is null → durable selector re-derived from
    // the chosen element WITH sibling + attribute-name context.
    d.enqueueBatchResult(makeSuccessBatch("ref:e2"));

    const ctx: ResolveContext = { driver: d, now: () => 0, resolveAttributes: ["data-cmd"] };
    const exec = await actOnPick(clickStep("s1", "bold icon"), ctx, {
      tier: "L3",
      chosen: ranked[1]!,
      elements,
      ranked,
      signatureBasis: { sig: "sig", url: "http://x/icon-editor" },
      intentText: "bold icon",
      action: "click",
    });

    expect(exec.ok).toBe(true);
    // Unique attribute hook wins over positional — the robust, L0-replayable selector.
    expect(exec.durableSelector).toBe('[data-cmd="c2"]');
    expect(exec.durableSelector).not.toBe("role:button[2]");
    expect(exec.durableSelector).not.toBe("role:button");
    // A `[data-*=…]` hook rides the cheap deterministic `testid` tier.
    expect(exec.strategy).toBe("testid");
  });

  test("Fix 1: a NON-UNIQUE attribute value falls back to positional (never a mis-resolving hook)", async () => {
    // Both buttons share `data-cmd="dup"` → the value is NOT unique on the page, so it is not a
    // discriminating hook. `durableSelectorForElement` must skip it and fall back to positional.
    const elements = [
      makeInteractiveElement({
        ref: "e1",
        role: "button",
        name: "",
        attributes: { "data-cmd": "dup" },
      }),
      makeInteractiveElement({
        ref: "e2",
        role: "button",
        name: "",
        attributes: { "data-cmd": "dup" },
      }),
    ];
    const ranked: RankedCandidate[] = [
      makeRankedCandidate({
        ref: "e1",
        role: "button",
        name: "",
        selector: "role:button",
        score: 0.3,
      }),
      makeRankedCandidate({
        ref: "e2",
        role: "button",
        name: "",
        selector: "role:button",
        score: 0.3,
      }),
    ];
    const d = new MockDriver();
    d.enqueueBatchResult(makeSuccessBatch("ref:e2"));

    const ctx: ResolveContext = { driver: d, now: () => 0, resolveAttributes: ["data-cmd"] };
    const exec = await actOnPick(clickStep("s1", "second icon"), ctx, {
      tier: "L3",
      chosen: ranked[1]!,
      elements,
      ranked,
      signatureBasis: { sig: "sig", url: "http://x/icon-editor" },
      intentText: "second icon",
      action: "click",
    });

    expect(exec.ok).toBe(true);
    expect(exec.durableSelector).toBe("role:button[2]"); // non-unique hook skipped → positional
    expect(exec.durableSelector).not.toBe('[data-cmd="dup"]');
  });

  test.each([false, true])(
    "ref-less ranking requires a unique snapshot ref (%s)",
    async (resolved) => {
      const chosen = makeRankedCandidate({
        role: "button",
        name: "Save",
        selector: "role:button:Save",
      });
      const d = new MockDriver();
      d.enqueueBatchResult(makeSuccessBatch("ref:e2"));

      const exec = await actOnPick(clickStep("s1", "save"), ctxFor(d), {
        tier: "L2",
        chosen,
        elements: resolved
          ? [makeInteractiveElement({ ref: "e2", role: "button", name: "Save" })]
          : [],
        ranked: [chosen],
        signatureBasis: { sig: "sig", url: "http://x" },
        intentText: "save",
        action: "click",
      });

      expect(exec.ok).toBe(resolved);
      expect(d.callsTo("batch")).toHaveLength(resolved ? 1 : 0);
      if (resolved) {
        expect(batchSelectors(d)).toEqual(["ref:e2"]);
        expect(exec.durableSelector).toBe("role:button:=Save");
      } else {
        expect(exec.dispatchState).toBe("not_dispatched");
      }
    },
  );
});
