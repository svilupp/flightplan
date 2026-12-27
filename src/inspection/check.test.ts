import { expect, test } from "bun:test";
import { memoryFileSystem } from "../adapters/memory.ts";
import { MockDriver, makeRankedCandidate, makeSnapshot } from "../driver/index.ts";
import { snapshotConflict } from "../driver/snapshot-retry.ts";
import type { ElementState } from "../driver/types.ts";
import { lintText } from "../lint/lint.ts";
import { checkFlow } from "./check.ts";

const header = 'version=1\nkind="flow"\nid="check"\ndescription="check"\n';
/** Everything asked of the browser, so any action or extra read shows up. */
const queries = (driver: MockDriver) => driver.calls.map((call) => [call.method, call.args[0]]);

test("check inspects current target and leaves later states unchecked without mutations", async () => {
  const fs = memoryFileSystem();
  await fs.writeTextFile(
    "/flow.toml",
    header +
      '[[steps]]\nid="open"\ndo="click"\ntarget="[data-testid=\'open\']"\neffect="idempotent"\n[[steps]]\nid="later"\ndo="click"\ntarget="[data-testid=\'later\']"\neffect="idempotent"',
  );
  const driver = new MockDriver().setElementState({
    exists: true,
    visible: true,
    count: 3,
    text: "Open",
    value: null,
    boundingBox: null,
  });
  const report = await checkFlow({ flowPath: "/flow.toml", fs, driver, env: {} });
  expect(report.items.find((item) => item.code === "TARGET_AMBIGUOUS")).toMatchObject({
    status: "failed",
    evidence: { matches: 3 },
  });
  expect(report.items.find((item) => item.step === "later")?.status).toBe("unchecked");
  expect(report.ok).toBe(false);
  expect(queries(driver)).toEqual([["elementState", "[data-testid='open']"]]);
});
async function check(steps: string, driver?: MockDriver, extraHeader = "") {
  const fs = memoryFileSystem();
  await fs.writeTextFile("/flow.toml", header + extraHeader + steps);
  return checkFlow({ flowPath: "/flow.toml", fs, driver, env: {} });
}
const click = (target: string, extra = "") =>
  `[[steps]]\nid="act"\ndo="click"\neffect="idempotent"\ntarget="${target}"\n${extra}`;
const element = (count: number): ElementState => ({
  exists: count > 0,
  visible: count > 0,
  count,
  text: "",
  value: null,
  boundingBox: null,
});

for (const [name, steps, extraHeader, codes] of [
  ["a lint error", '[[steps]]\nid="act"\ndo="click"\ntargte="Open"', "", []],
  [
    "a missing input",
    '[[steps]]\nid="open"\ndo="goto"\nurl="${inputs.where}"',
    '[inputs.where]\ntype="string"\nrequired=true\n',
    ["BINDING_INVALID"],
  ],
  [
    "an unset environment variable",
    '[[steps]]\nid="open"\ndo="goto"\nurl="${env.WHERE}"',
    "",
    ["BINDING_INVALID"],
  ],
] as const) {
  test(`check stops at ${name} before touching the browser`, async () => {
    const driver = new MockDriver();
    const report = await check(steps, driver, extraHeader);
    expect(report.ok).toBe(false);
    expect(report.items.map((item) => item.code)).toEqual([...codes]);
    if (codes.length === 0) expect(report.diagnostics.length).toBeGreaterThan(0);
    expect(driver.calls).toHaveLength(0);
  });
}
test("check without a session reports static validation only", async () => {
  const report = await check(click("css:#open"));
  expect(report.ok).toBe(false);
  expect(report.items).toMatchObject([{ code: "SESSION_REQUIRED", status: "unknown" }]);
});
for (const [count, status] of [
  [1, "verified"],
  [0, "failed"],
] as const) {
  test(`check reports a selector matching ${count} elements as ${status}`, async () => {
    const driver = new MockDriver().setElementState(element(count));
    const report = await check(click("css:#open"), driver);
    expect(queries(driver)).toEqual([["elementState", "#open"]]);
    expect(report.items).toMatchObject([
      { code: "TARGET_CURRENT", status, step: "act", evidence: { matches: count } },
    ]);
    expect(report.ok).toBe(count === 1);
  });
}
for (const [name, scores, code, status] of [
  ["one clear candidate", [0.9, 0.3], "TARGET_CANDIDATES", "verified"],
  ["two close candidates", [0.9, 0.88], "TARGET_AMBIGUOUS", "unknown"],
  ["no candidate", [], "TARGET_CANDIDATES", "unknown"],
] as const) {
  test(`check reports a described target with ${name} as ${status}`, async () => {
    const driver = new MockDriver().setResolveAll(
      scores.map((score, i) =>
        makeRankedCandidate({ ref: `e${i}`, role: "button", name: "Open", score }),
      ),
    );
    const report = await check(click("Open the order"), driver);
    expect(queries(driver)).toEqual([["resolveAll", "Open the order"]]);
    expect(report.items).toMatchObject([{ code, status, evidence: { candidates: scores.length } }]);
    expect(report.ok).toBe(status === "verified");
  });
}
test("check evaluates entry conditions once, skips later ones and never guesses a model verdict", async () => {
  const driver = new MockDriver()
    .setElementState(element(1))
    .setSnapshot(makeSnapshot({ url: "https://example.test/orders", text: "Orders" }));
  const report = await check(
    click(
      "css:#open",
      'assert=[{type="url",url="/orders",when="before"},' +
        '{type="text",text="Checkout",purpose="precondition",timeout_ms=300},' +
        '{type="ai_judge",prompt="Is this the order list?",when="before"},' +
        '{type="text",text="Opened"}]',
    ),
    driver,
    "[config.ai]\nenabled=true\n",
  );
  expect(report.items.map(({ code, status }) => [code, status])).toEqual([
    ["ENTRY_CONDITION", "verified"],
    ["ENTRY_CONDITION", "failed"],
    ["CONDITION_UNCHECKED", "unchecked"],
    ["TARGET_CURRENT", "verified"],
  ]);
  expect(report.ok).toBe(false);
  // The failing condition asks to poll for 300 ms; inspection still reads each one once.
  expect(driver.callsTo("snapshot")).toHaveLength(2);
});
test("a page that changes while an entry condition is read is unknown, not failed", async () => {
  const driver = new MockDriver().onSnapshot(() => {
    throw snapshotConflict();
  });
  const report = await check(
    '[[steps]]\nid="a"\ndo="wait"\nms=0\nassert=[{type="text",text="Orders",when="before"}]',
    driver,
  );
  expect(report.items).toMatchObject([{ code: "ENTRY_EVIDENCE_UNAVAILABLE", status: "unknown" }]);
});
test("check reports unreadable evidence as unknown", async () => {
  const driver = new MockDriver().onElementState(() => {
    throw new Error("target closed");
  });
  const report = await check(
    click("css:#open", 'assert=[{type="visible",selector="css:#open",when="before"}]'),
    driver,
  );
  expect(report.items.map(({ code, status }) => [code, status])).toEqual([
    ["ENTRY_EVIDENCE_UNAVAILABLE", "unknown"],
    ["TARGET_EVIDENCE_UNAVAILABLE", "unknown"],
  ]);
  expect(report.ok).toBe(false);
});
test("check looks past waits and reports a missing extraction capability", async () => {
  const driver = new MockDriver();
  (driver as { extract?: unknown }).extract = undefined;
  const report = await check(
    '[[steps]]\nid="settle"\ndo="wait"\nms=1\n' +
      '[[steps]]\nid="rows"\ndo="extract"\nselector="css:tr"\nmax_rows=5\nfields={id={selector="css:td",source="text",type="string"}}',
    driver,
  );
  expect(report.items).toMatchObject([
    { code: "CAPABILITY_MISSING", status: "failed", step: "rows" },
  ]);
});
test("lint aggregates independent imports, capture ordering, schema and condition timing", async () => {
  const fs = memoryFileSystem();
  const source =
    header +
    'imports="./missing.toml"\n[[before]]\ntype="url"\nurl="https://example.com"\nwhen="after"\n[[steps]]\nid="fill"\ndo="fill"\nvalue="${capture.later}"\ntarget="field"\nmisspelled=true\n[[steps.capture]]\nname="later"\ntype="text"';
  const result = await lintText(source, "/flow.toml", { fs });
  expect(result.diagnostics.map((item) => item.ruleId)).toContain("imports/resolves");
  expect(result.diagnostics.map((item) => item.ruleId)).toContain("capture/before-definition");
  expect(
    result.diagnostics.filter((item) => item.ruleId === "schema/invalid").length,
  ).toBeGreaterThanOrEqual(2);
  expect(result.diagnostics.every((item) => typeof item.code === "string")).toBe(true);
});
test("misspelled keys carry stable codes, safe suggestions and physical key positions", async () => {
  const fs = memoryFileSystem();
  const result = await lintText(
    header + '[[steps]]\nid="open"\ndo="click"\ntargte="Open order"',
    "/flow.toml",
    { fs },
  );
  const typo = result.diagnostics.find((item) => item.code === "SCHEMA_UNKNOWN_KEY");
  expect(typo?.sourceRange).toEqual({ line: 8, column: 1 });
  expect(typo?.suggestions).toEqual(["Use target if that is the intended field."]);
  expect(typo?.rootCauseId).toBe("steps[0].targte");
});
