import { expect, test } from "bun:test";
import {
  MockDriver,
  makeFailureBatch,
  makeInteractiveElement,
  makeRankedCandidate,
  makeSnapshot,
  makeSuccessBatch,
} from "../driver/index.ts";
import { resolveL1 } from "./l1.ts";
import { resolveStep } from "./orchestrator.ts";
import { matchTarget } from "./target-matcher.ts";

function targetPage(name: string, options: { text?: string; url?: string; role?: string } = {}) {
  const role = options.role ?? "button";
  return new MockDriver()
    .setSnapshot(
      makeSnapshot({
        ...(options.text !== undefined ? { text: options.text } : {}),
        ...(options.url !== undefined ? { url: options.url } : {}),
        interactiveElements: [makeInteractiveElement({ ref: "e1", role, name })],
      }),
    )
    .setResolveAll([makeRankedCandidate({ ref: "e1", role, name, score: 0.9 })])
    .setBatchResult(makeSuccessBatch("ref:e1"));
}

for (const role of ["row", "listitem", "article"] as const) {
  test(`target qualifiers belong to the nearest ${role}`, () => {
    const wrong = makeInteractiveElement({ ref: "e1", role: "button", name: "Delete" });
    const right = makeInteractiveElement({ ref: "e2", role: "button", name: "Delete" });
    const snapshot = makeSnapshot({
      url: "https://fixture.test/D1235",
      text: "Alice D1235 Bob D1236",
      interactiveElements: [wrong, right],
      accessibilityTree: [
        {
          role,
          children: [
            { role: "StaticText", name: "Alice D1235" },
            { role, children: [{ role: "StaticText", name: "Bob D1236" }, wrong] },
            right,
          ],
        },
      ],
    });
    for (const target of ["the Delete button for D1235", "the Delete button of Alice"]) {
      expect(matchTarget(target, "click", snapshot).matches).toEqual([right]);
    }
    expect(
      matchTarget("the Delete button in the consent banner", "click", snapshot).matches,
    ).toEqual([wrong, right]);
  });
}

for (const [target, row, matched] of [
  ["the Delete button for Bank of America", "Bank of America", true],
  ["the Delete button for Bank of America", "Bank of Ireland", false],
  ["the Delete button for draft D1235", "D1235", true],
  ["the Delete button for draft D1235", "Draft D1236", false],
  ["the Delete button for the user Alice in the team list", "Alice", true],
  ["the Delete button for Alice's account", "Alice", true],
  ["the Delete button for Alice's account", "Bob", false],
  ["the Delete button for the newsletter", "Weekly news", true],
] as const) {
  test(`"${target}" ${matched ? "matches" : "refuses"} the row "${row}"`, () => {
    const button = makeInteractiveElement({ ref: "e1", role: "button", name: "Delete" });
    const snapshot = makeSnapshot({
      interactiveElements: [button],
      accessibilityTree: [{ role: "row", children: [{ role: "StaticText", name: row }, button] }],
    });
    expect(matchTarget(target, "click", snapshot).matches).toEqual(matched ? [button] : []);
  });
}

test("whole names and meaningful symbols survive role and article parsing", () => {
  const pairs = [
    ["button", "Copy link to clipboard"],
    ["link", "Copy"],
    ["switch", "Switch to dark mode"],
    ["link", "Link to GitHub"],
    ["button", "+1"],
    ["button", "-1"],
    ["button", "C++"],
    ["button", "C#"],
    ["button", "Zoom +"],
    ["button", "Zoom -"],
    ["button", "The"],
  ] as const;
  const elements = pairs.map(([role, name], index) =>
    makeInteractiveElement({ ref: `e${index + 1}`, role, name }),
  );
  const snapshot = makeSnapshot({ interactiveElements: elements });
  for (const [target, index] of [
    ["the Copy link to clipboard button", 0],
    ["Switch to dark mode", 2],
    ["Link to GitHub", 3],
    ["the +1 button", 4],
    ["the C++ button", 6],
    ["the Zoom + button", 8],
    ['the "The" button', 10],
  ] as const) {
    expect(matchTarget(target, "click", snapshot).matches).toEqual([elements[index]!]);
  }
});

test("test ids match the full name, and fields can match their name attribute", () => {
  const elements = [
    makeInteractiveElement({
      ref: "e1",
      role: "button",
      name: "",
      attributes: { "data-testid": "trash-icon" },
    }),
    makeInteractiveElement({
      ref: "e2",
      role: "button",
      name: "",
      attributes: { "data-testid": "save-btn" },
    }),
    makeInteractiveElement({ ref: "e3", role: "textbox", name: "", attributes: { name: "email" } }),
    makeInteractiveElement({
      ref: "e4",
      role: "button",
      name: "",
      attributes: { "data-testid": "trash" },
    }),
  ];
  const snapshot = makeSnapshot({ interactiveElements: elements });
  expect(matchTarget("the trash icon", "click", snapshot).matches).toEqual([elements[0]!]);
  expect(matchTarget("the Save button", "click", snapshot).matches).toEqual([elements[1]!]);
  expect(matchTarget("the Email field", "fill", snapshot).matches).toEqual([elements[2]!]);
  expect(matchTarget("the Email field", "click", snapshot).matches).toEqual([elements[2]!]);
});

test("inferred actions dispatch a ref alone and an authored selector keeps its text", async () => {
  const element = makeInteractiveElement({
    ref: "e1",
    role: "button",
    name: "Save",
    attributes: { "data-testid": "primary" },
  });
  const driver = targetPage("Save").setSnapshot(makeSnapshot({ interactiveElements: [element] }));
  await resolveL1({ id: "act", do: "click", target: "the Save button" }, { driver });
  await resolveL1({ id: "authored", do: "click", target: "role:button:Save" }, { driver });
  expect(driver.callsTo("batch").map(({ args }) => args[0])).toEqual([
    [expect.objectContaining({ selector: ["ref:e1"] })],
    [expect.objectContaining({ selector: ["role:button:Save"] })],
  ]);
});

test("a selected frame never consults the parent's candidates or lock", async () => {
  const driver = targetPage("Pay").setSnapshot(
    makeSnapshot({
      interactiveElements: [
        makeInteractiveElement({
          ref: "e1",
          role: "button",
          name: "Pay",
          attributes: { "data-testid": "submit" },
        }),
      ],
    }),
  );
  await driver.switchToFrame("#payment");
  driver.onBatch((steps) => {
    const selectors = steps[0]!.selector as string[];
    return selectors.includes("[data-testid='pay']")
      ? makeFailureBatch("missing")
      : makeSuccessBatch(selectors[0]!);
  });
  let lookups = 0;
  const result = await resolveStep(
    { id: "pay", do: "click", target: ["[data-testid='pay']", "the Pay button"] },
    {
      driver,
      lock: {
        lookup: async () => {
          lookups++;
          return undefined;
        },
      },
    },
  );
  expect(result.execution).toMatchObject({ ok: false, dispatchState: "not_dispatched" });
  expect(driver.callsTo("batch")[0]?.args[0]).toEqual([
    expect.objectContaining({ selector: ["[data-testid='pay']"] }),
  ]);
  expect(driver.callsTo("snapshot")).toHaveLength(0);
  expect(lookups).toBe(0);
});

for (const change of ["label", "container", "backend"] as const) {
  test(`pre-input identity rejects a changed ${change} on the approved ref`, async () => {
    const element = makeInteractiveElement({ ref: "e1", role: "button", name: "Delete" });
    const snapshot = (name: string, id: string) =>
      makeSnapshot({
        interactiveElements: [{ ...element, name }],
        accessibilityTree: [
          {
            role: "row",
            children: [
              { role: "cell", name: id },
              { ...element, name },
            ],
          },
        ],
      });
    const driver = targetPage("Delete").setSnapshot(snapshot("Delete", "D1235"));
    driver.importRefMap({ e1: 101 });
    const result = await resolveL1(
      { id: "act", do: "click", target: "the Delete button for D1235" },
      {
        driver,
        beforeInput: async () => {
          driver.importRefMap({ e1: change === "backend" ? 102 : 101 });
          driver.setSnapshot(
            snapshot(
              change === "label" ? "Remove all" : "Delete",
              change === "container" ? "D1236" : "D1235",
            ),
          );
        },
      },
    );
    expect(result).toMatchObject({
      ok: false,
      dispatchState: "not_dispatched",
      failureReason: "missing",
    });
    expect(driver.callsTo("batch")).toHaveLength(0);
  });
}

test("a lost inferred ref uses missing repair and resolves a fresh ref", async () => {
  const snapshot = (ref: string) =>
    makeSnapshot({
      interactiveElements: [
        makeInteractiveElement({
          ref,
          role: "button",
          name: "Save",
          attributes: { "data-testid": "primary" },
        }),
      ],
    });
  const driver = targetPage("Save").setSnapshot(snapshot("e1"));
  let input = 0;
  let attempt = 0;
  driver.onBatch((steps) => {
    const selector = steps[0]?.selector;
    if (attempt++ === 0) {
      expect(selector).toEqual(["ref:e1"]);
      driver.setSnapshot(snapshot("e2"));
      return makeFailureBatch("missing");
    }
    expect(selector).toEqual(["ref:e2"]);
    input++;
    return makeSuccessBatch("ref:e2");
  });
  const result = await resolveStep(
    { id: "act", do: "click", target: "the Save button" },
    { driver, sleep: async () => {} },
  );
  expect(result.execution.ok).toBe(true);
  expect(input).toBe(1);
  expect(result.attempts.some(({ note }) => note?.startsWith("repair:missing"))).toBe(true);
});

for (const [target, candidate] of [
  ["Delete Alice", "Delete Bob"],
  ["Delete Alice", "Delete"],
  ["Save draft", "Save"],
  ["Save", "Save draft"],
  ["Save", "Save and send"],
  ["Accept cookies", "Pay now"],
] as const) {
  test(`F1 does not authorize "${candidate}" for "${target}"`, async () => {
    const driver = targetPage(candidate);
    const result = await resolveL1({ id: "act", do: "click", target }, { driver });
    expect(driver.callsTo("batch")).toHaveLength(0);
    expect(result).toMatchObject({ ok: false, escalate: true });
  });
}

test("F1 a missing selector-only target cannot fall through to a ranked element", async () => {
  const driver = targetPage("Pay now");
  let wrongInputs = 0;
  driver.onBatch((steps) => {
    const sent = steps[0]!.selector as string[];
    if (sent.includes("ref:e1") || sent.includes("role:button:Pay now")) {
      wrongInputs++;
      return makeSuccessBatch("ref:e1");
    }
    return makeFailureBatch("missing");
  });
  const result = await resolveL1({ id: "act", do: "click", target: "css:#missing" }, { driver });
  expect(result).toMatchObject({ ok: false, dispatchState: "not_dispatched" });
  expect(wrongInputs).toBe(0);
  expect(driver.callsTo("batch")[0]?.args[0]).toEqual([
    expect.objectContaining({ selector: ["#missing"] }),
  ]);
});

test("F1 does not treat a conflicting placeholder as the field's label", async () => {
  const driver = targetPage("Bob", { role: "textbox" }).setSnapshot(
    makeSnapshot({
      interactiveElements: [
        makeInteractiveElement({
          ref: "e1",
          role: "textbox",
          name: "Bob",
          attributes: { placeholder: "Alice" },
        }),
      ],
    }),
  );
  const result = await resolveL1(
    { id: "fill", do: "fill", target: "the Alice field", value: "new value" },
    { driver },
  );
  expect(result).toMatchObject({ ok: false, dispatchState: "not_dispatched" });
  expect(driver.callsTo("batch")).toHaveLength(0);
});

for (const [target, candidate, text] of [
  ["the Duplicate order action for draft D1235", "Duplicate order", "Draft D1235"],
  ["the Place order call to action", "Place order", ""],
  ["  The SAVE-DRAFT button ", "Save draft", ""],
] as const) {
  test(`F1 resolves "${target}" to "${candidate}"`, async () => {
    const driver = targetPage(candidate, { text });
    const result = await resolveL1({ id: "act", do: "click", target }, { driver });
    expect(result.ok).toBe(true);
    expect(driver.callsTo("batch")).toHaveLength(1);
    expect(result.selectorUsed).toBe("ref:e1");
  });
}

test("F1 requires a whole identifier outside the name", async () => {
  const driver = targetPage("Duplicate order", {
    text: "Draft D12350",
    url: "http://localhost:3000/drafts/D1236",
  });
  const result = await resolveL1(
    { id: "act", do: "click", target: "the Duplicate order action for draft D1235" },
    { driver },
  );
  expect(result.ok).toBe(false);
  expect(driver.callsTo("batch")).toHaveLength(0);
});

test("F1 accepts identifier evidence from the URL", async () => {
  const driver = targetPage("Duplicate order", {
    url: "http://localhost:3000/drafts/D1235",
  });
  const result = await resolveL1(
    { id: "act", do: "click", target: "the Duplicate order action for draft D1235" },
    { driver },
  );
  expect(result.ok).toBe(true);
  expect(driver.callsTo("batch")).toHaveLength(1);
});

test("F1 uses row evidence without rendering page text when it already has the identifier", async () => {
  const driver = targetPage("Duplicate order");
  const snapshot = makeSnapshot({
    interactiveElements: [
      makeInteractiveElement({ ref: "e1", role: "button", name: "Duplicate order" }),
    ],
    accessibilityTree: [
      {
        role: "row",
        ref: "e2",
        children: [
          { role: "cell", ref: "e3", name: "Draft D1235" },
          { role: "button", ref: "e1", name: "Duplicate order" },
        ],
      },
    ],
  });
  let pageTextReads = 0;
  Object.defineProperty(snapshot, "text", {
    get: () => {
      pageTextReads++;
      return "";
    },
  });
  const result = await resolveL1(
    { id: "act", do: "click", target: "the Duplicate order action for draft D1235" },
    { driver },
    {},
    snapshot,
  );
  expect(result.ok).toBe(true);
  expect(pageTextReads).toBe(0);
  expect(driver.callsTo("batch")).toHaveLength(1);
});

test("F1 will not resolve a button target to a link of the same name", async () => {
  const driver = targetPage("Save", { role: "link" });
  const result = await resolveL1({ id: "act", do: "click", target: "the Save button" }, { driver });
  expect(result.ok).toBe(false);
  expect(driver.callsTo("batch")).toHaveLength(0);
});

test("F1 uses complete label and testid words even when ranking prefers another element", async () => {
  const labels: Record<string, string>[] = [
    { "aria-label": "Place order" },
    { "data-testid": "place-order" },
  ];
  for (const attributes of labels) {
    const driver = new MockDriver()
      .setSnapshot(
        makeSnapshot({
          interactiveElements: [
            makeInteractiveElement({ ref: "e1", role: "button", name: "Pay now" }),
            makeInteractiveElement({ ref: "e2", role: "button", name: "", attributes }),
          ],
        }),
      )
      .setResolveAll([makeRankedCandidate({ ref: "e1", role: "button", name: "Pay now" })])
      .onBatch((steps) => makeSuccessBatch((steps[0]!.selector as string[])[0]!));
    const result = await resolveL1({ id: "act", do: "click", target: "Place order" }, { driver });
    expect(result.ok).toBe(true);
    expect(result.selectorUsed).toBe("ref:e2");
  }
});

for (const [action, role, name] of [
  ["fill", "textbox", "Your full legal name"],
  ["select", "combobox", "Your full legal name options"],
] as const) {
  test(`F1 ${action} accepts a unique field containing all target words`, async () => {
    const driver = targetPage(name, { role }).setBatchResult(makeSuccessBatch("ref:e1", action));
    const result = await resolveL1(
      { id: "act", do: action, target: "full name field", value: "Ada" },
      { driver },
    );
    expect(result.ok).toBe(true);
    expect(driver.callsTo("batch")).toHaveLength(1);
  });
}

test("F1 treats equal full names as ambiguous and hands off to AI when enabled", async () => {
  const driver = new MockDriver()
    .setSnapshot(
      makeSnapshot({
        interactiveElements: [
          makeInteractiveElement({
            ref: "e1",
            role: "button",
            name: "Save",
            attributes: { "data-testid": "save" },
          }),
          makeInteractiveElement({ ref: "e2", role: "button", name: "Save" }),
        ],
      }),
    )
    .setResolveAll([
      makeRankedCandidate({ ref: "e1", role: "button", name: "Save" }),
      makeRankedCandidate({ ref: "e2", role: "button", name: "Save", score: 0.45 }),
    ])
    .setBatchResult(makeSuccessBatch("ref:e1"));
  let handoffs = 0;
  await resolveStep(
    { id: "act", do: "click", target: "the Save button" },
    {
      driver,
      ai: {
        resolveL2: async () => {
          handoffs++;
          return { ok: false, tier: "L2", escalate: false };
        },
      },
    },
  );
  expect(driver.callsTo("batch")).toHaveLength(0);
  expect(handoffs).toBe(1);
});
