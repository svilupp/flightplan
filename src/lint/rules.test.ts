// One firing and one non-firing flow for every rule in the registry.
//
// Each row is a broken flow plus the single edit that repairs it, so the clean flow differs only
// in the defect the rule reports. The clean flow must also lint without errors; otherwise an
// unrelated failure could be what kept the rule silent.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { memoryFileSystem } from "../adapters/memory.ts";
import { computeSourceHash } from "../flow/index.ts";
import { lintText, RULE_IDS } from "./index.ts";

const flow = (body: string, id = "x"): string =>
  `version = 1\nkind = "flow"\nid = "${id}"\ndescription = "rule fixture"\n${body}`;
/** A shared broken fixture without its comments, which quote the text the edits replace. */
const fixture = (name: string): string =>
  readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8").replace(/^#.*\n/gm, "");

const WAIT = '[[steps]]\nid = "s1"\ndo = "wait"\nms = 1\n';
const PAY = '[[steps]]\nid = "pay"\ndo = "click"\ntarget = "the Pay button"\n';
const PAID = 'assert = [{ type = "url", url = "https://shop.test/paid", match = "exact" }]\n';
const AI_PAID = '{ type = "ai_judge", prompt = "Paid?" }';
const pay = (extra: string): string => flow(`${PAY}effect = "at_most_once"\n${extra}`);
const check = (assertion: string): string =>
  flow(`[[steps]]\nid = "s1"\ndo = "assert"\nassert = [${assertion}]\n`);
const call = (extra: string): string =>
  flow(`imports = ["./child.toml"]\n[[steps]]\nid = "s1"\ndo = "run"\nflow = "child"\n${extra}`);

/** Everything a row may reference, next to the linted `/flows/main.toml`. */
const LOCKED = flow(`${PAY}${PAID}`, "locked");
const lock = (hash: string, step: string): string =>
  `version = 1\nsource = "main.toml"\nsource_hash = "${hash}"\ndescription = "learned"\n` +
  `[[targets]]\nstep = "${step}"\ntarget = "the Pay button"\nstrategy = "testid"\nselector = "#pay"\n`;
const FILES: Record<string, string> = {
  "/flows/child.toml": flow(`[inputs]\naccount = "a"\n${WAIT}`, "child"),
  "/flows/child-dup.toml": flow(WAIT, "child"),
  "/flows/cycle-b.toml": fixture("cycle-b.toml").replace("cycle-a.toml", "main.toml"),
};

type Edit = readonly [from: string, to: string];
type Row = readonly [rule: string, severity: "error" | "warning", source: string, fix: Edit];

const ROWS: Row[] = [
  // Header, imports and composition.
  [
    "header/required-fields",
    "error",
    fixture("missing-header-field.toml"),
    ["version = 1", 'version = 1\ndescription = "d"'],
  ],
  ["header/valid-kind", "error", fixture("invalid-kind.toml"), ['"workflow"', '"flow"']],
  [
    "ai/explicit-permission",
    "error",
    flow(`[[steps]]\nid = "s1"\ndo = "assert"\nassert = [${AI_PAID}]\n`),
    ["[[steps]]", "[config.ai]\nenabled = true\n[[steps]]"],
  ],
  ["imports/resolves", "error", fixture("import-missing.toml"), ["does-not-exist", "child"]],
  ["imports/no-cycle", "error", fixture("cycle-a.toml"), ["cycle-b", "child"]],
  [
    "imports/no-with",
    "error",
    fixture("import-with-table.toml"),
    [
      '[[imports]]\nmodule = "./does-not-matter.toml"\nwith = { account = "x" }',
      'imports = "./child.toml"',
    ],
  ],
  [
    "imports/unique-ids",
    "error",
    call("").replace('child.toml"', 'child.toml", "./child-dup.toml"'),
    [', "./child-dup.toml"', ""],
  ],
  [
    "imports/unused-import",
    "warning",
    flow(`imports = "./child.toml"\n${WAIT}`),
    ['imports = "./child.toml"\n', ""],
  ],
  [
    "run/flow-in-scope",
    "error",
    call("").replace('flow = "child"', 'flow = "nope"'),
    ["nope", "child"],
  ],
  [
    "templating/with-inputs-declared",
    "error",
    call('with = { acount = "b" }\n'),
    ["acount", "account"],
  ],
  // Step shape and targets.
  ["steps/unique-ids", "error", fixture("duplicate-step-id.toml"), ['"dup"', '"first"']],
  [
    "steps/supported-do",
    "error",
    fixture("unknown-do.toml"),
    ['"teleport"\ntarget = "somewhere"', '"wait"\nms = 1'],
  ],
  [
    "steps/required-fields",
    "error",
    fixture("missing-required-field.toml"),
    ['do = "goto"', 'do = "goto"\nurl = "https://x.test/"'],
  ],
  [
    "steps/on-fail-goto-exists",
    "error",
    flow(`${PAY}on_fail = { goto = "gone" }\n`),
    ['"gone"', '"self"'],
  ],
  [
    "steps/toml-key-order",
    "error",
    fixture("toml-key-order.toml"),
    [
      'steps = [\n  { id = "open", do = "goto", url = "${inputs.base_url}/wizard" },\n]',
      '[[steps]]\nid = "open"\ndo = "goto"\nurl = "${inputs.base_url}/wizard"',
    ],
  ],
  [
    "steps/removed-targeting-fields",
    "error",
    fixture("removed-hints-field.toml"),
    ["hints = [\"[data-testid='wizard-next-1']\"]", ""],
  ],
  [
    "steps/removed-targeting-fields",
    "error",
    fixture("removed-intent-field.toml"),
    ['intent = "click the Next button"', ""],
  ],
  [
    "steps/target-present",
    "error",
    fixture("missing-target.toml"),
    ['do = "click"', 'do = "click"\ntarget = "Next"'],
  ],
  [
    "steps/target-needs-nl",
    "warning",
    fixture("target-selectors-only.toml"),
    ['"css:button.primary"', '"the Next button"'],
  ],
  [
    "steps/target-unprefixed-selector",
    "warning",
    fixture("raw-selector-target.toml"),
    ['["#wizard', '["css:#wizard'],
  ],
  [
    "steps/text-hint-unscoped",
    "warning",
    fixture("text-hint-unscoped.toml"),
    ["text:Next", "role:button:Next"],
  ],
  [
    "steps/emit-no-retry",
    "error",
    flow(
      '[[steps]]\nid = "s1"\ndo = "emit"\nchannel = "ws"\npayload = "hi"\nretry = { max = 1 }\n',
    ),
    ["max = 1", "max = 0"],
  ],
  [
    "steps/eval-escape-hatch",
    "warning",
    flow('[[steps]]\nid = "s1"\ndo = "evaluate"\neffect = "observe"\nexpression = "1"\n'),
    ['"evaluate"\neffect = "observe"\nexpression = "1"', '"wait"\nms = 1'],
  ],
  [
    "steps/eval-string-interpolation",
    "warning",
    flow(
      '[inputs]\nn = "1"\n[[steps]]\nid = "s1"\ndo = "evaluate"\neffect = "observe"\nexpression = "f(${inputs.n})"\n',
    ),
    ["${inputs.n}", "1"],
  ],
  // Assertions and captures.
  [
    "assert/supported-type",
    "error",
    fixture("unknown-assert-type.toml").replace('intent = "submit the form"\n', ""),
    ['"screenshot_matches"', '"text"\ntext = "Done"'],
  ],
  ...(
    [
      ['{ type = "text" }', '{ type = "text", text = "Paid" }'],
      ['{ type = "url" }', '{ type = "url", url = "/paid" }'],
      ['{ type = "value", selector = "#a" }', '{ type = "value", selector = "#a", value = "" }'],
      [
        '{ type = "count", selector = "#a", count = -1 }',
        '{ type = "count", selector = "#a", count = 1 }',
      ],
      [
        '{ type = "text", text = "a", when = "later" }',
        '{ type = "text", text = "a", when = "after" }',
      ],
    ] as const
  ).map(([bad, good]): Row => ["assert/required-fields", "error", check(bad), [bad, good]]),
  ...[
    '{ type = "result" }',
    '{ type = "result", equals = 1, exists = true }',
    '{ type = "result", path = "", exists = true }',
  ].map(
    (bad): Row => [
      "assert/required-fields",
      "error",
      flow(
        `[[steps]]\nid = "s1"\ndo = "webmcp_call"\ntool = "t"\neffect = "observe"\nassert = [${bad}]\n`,
      ),
      [bad, '{ type = "result", exists = true }'],
    ],
  ),
  [
    "assert/unprefixed-selector",
    "error",
    check('{ type = "visible", selector = "svg > path" }'),
    ['"svg', '"css:svg'],
  ],
  [
    "assert/result-scope",
    "error",
    check('{ type = "result", exists = true }'),
    ['type = "result", exists = true', 'type = "text", text = "Paid"'],
  ],
  [
    "capture/result-scope",
    "error",
    flow(`${WAIT}capture = { name = "order", type = "result", path = "id" }\n`),
    ['do = "wait"\nms = 1', 'do = "webmcp_call"\ntool = "orders.lookup"\neffect = "observe"'],
  ],
  [
    "assert/ai-judge-shape",
    "error",
    fixture("ai-judge-threshold.toml")
      .replace('intent = "confirm the action"', "")
      .replace("[[steps]]", "[config.ai]\nenabled = true\n[[steps]]"),
    ["threshold = 0.8", ""],
  ],
  [
    "assert/ai-judge-shape",
    "error",
    fixture("ai-judge-bad-input.toml")
      .replace('intent = "confirm the action"', "")
      .replace("[[steps]]", "[config.ai]\nenabled = true\n[[steps]]"),
    ['"video"', '"text"'],
  ],
  [
    "assert/step-needs-assertion",
    "error",
    fixture("assert-step-no-assertion.toml"),
    ['do = "assert"\n', 'do = "assert"\nassert = [{ type = "text", text = "Done" }]\n'],
  ],
  [
    "assert/critical-not-ai-only",
    "warning",
    fixture("ai-judge-only-critical.toml"),
    ["[[steps.assert]]", '[[steps.assert]]\ntype = "text"\ntext = "Done"\n[[steps.assert]]'],
  ],
  [
    "assert/screenshot-needs-vision",
    "warning",
    fixture("ai-judge-only-critical.toml").replace(
      "[[steps]]",
      '[config.ai.models.resolver]\nmodel = "m"\n[[steps]]',
    ),
    ["models.resolver", "models.vision"],
  ],
  ["assert/end-state-unasserted", "warning", flow(PAY), [PAY, PAY + PAID]],
  // Inputs, settings, paths, lock and secrets.
  [
    "templating/undeclared-input",
    "error",
    fixture("undeclared-input.toml").replace('intent = "type the user\'s name"\n', ""),
    ["[inputs]", '[inputs]\nfull_name = "Jane"'],
  ],
  [
    "templating/unused-input",
    "warning",
    flow(
      `[inputs]\nspare = "1"\n[[steps]]\nid = "s1"\ndo = "fill"\ntarget = "Name"\nvalue = "a"\n`,
    ),
    ['"a"', '"${inputs.spare}"'],
  ],
  [
    "retry/unused-max",
    "warning",
    flow(`${WAIT}retry = { policy = "safe_only", max = 1 }\n`),
    [", max = 1", ""],
  ],
  [
    "config/unused-artifacts",
    "warning",
    flow(`[config.artifacts]\ncollocate = false\n${WAIT}`),
    ["collocate = false", ""],
  ],
  [
    "paths/lock-writable",
    "warning",
    flow(`[config.artifacts]\nlock_path = "./gone/a.lock.toml"\n${WAIT}`),
    ["./gone/", "./"],
  ],
  [
    "paths/out-writable",
    "warning",
    flow(`[config.artifacts]\nout_dir = "./gone/runs"\n${WAIT}`),
    ["./gone/", "./"],
  ],
  [
    "security/unmarked-secret",
    "warning",
    flow('[[steps]]\nid = "s1"\ndo = "fill"\ntarget = "Password"\nvalue = "${env.PASSWORD}"\n'),
    ["value =", "secret = true\nvalue ="],
  ],
  // Effect and retry safety.
  ...['on_fail = { goto = "self" }\n', 'on_fail = { goto = "pay" }\n', "retry = { max = 1 }\n"].map(
    (retry): Row => ["effect/at-most-once-self-retry", "error", pay(PAID + retry), [retry, ""]],
  ),
  ["effect/at-most-once-postcondition", "error", pay(""), [PAY, PAY + PAID]],
  [
    "effect/at-most-once-postcondition",
    "error",
    pay(PAID.replace('match = "exact"', 'match = "exact", when = "before"')),
    ['"before"', '"after"'],
  ],
  [
    "effect/at-most-once-postcondition",
    "error",
    pay(PAID.replace('match = "exact"', 'match = "exact", purpose = "precondition"')),
    ['"precondition"', '"postcondition"'],
  ],
  // An AI judgement is not a deterministic postcondition: it draws the warning and this error.
  [
    "effect/at-most-once-postcondition",
    "error",
    pay(`assert = [${AI_PAID}]\n`).replace("[[steps]]", "[config.ai]\nenabled = true\n[[steps]]"),
    [AI_PAID, `${AI_PAID}, { type = "text", text = "Paid", match = "exact" }`],
  ],
  [
    "effect/ai-only-postcondition",
    "warning",
    pay(`assert = [${AI_PAID}]\n`).replace("[[steps]]", "[config.ai]\nenabled = true\n[[steps]]"),
    [AI_PAID, `${AI_PAID}, { type = "text", text = "Paid", match = "exact" }`],
  ],
  [
    "effect/path-repair-at-most-once",
    "error",
    pay(PAID).replace(
      "[[steps]]",
      "[config.ai]\nenabled = true\n[config.plan]\nenabled = true\n[[steps]]",
    ),
    ["[config.plan]\nenabled = true", "[config.plan]\nenabled = false"],
  ],
  ...["self", "pay"].map(
    (goto): Row => [
      "retry/never-with-on-fail",
      "error",
      flow(`${PAY}retry = { policy = "never" }\non_fail = { goto = "${goto}" }\n`),
      ['"never"', '"safe_only"'],
    ],
  ),
  ["effect/unspecified", "warning", flow(PAY), [PAY, `${PAY}effect = "idempotent"\n`]],
  ["effect/dangerous-verb", "warning", flow(`${PAY}effect = "idempotent"\n`), [PAY, PAY + PAID]],
  [
    "assert/critical-broad-match",
    "warning",
    pay(PAID.replace("exact", "contains")),
    ['"contains"', '"exact"'],
  ],
  [
    "assert/critical-broad-match",
    "warning",
    pay('assert = [{ type = "text", text = "Paid" }]\n'),
    ['text = "Paid"', 'text = "Paid", match = "exact"'],
  ],
];

const LOCK_ROWS: ReadonlyArray<readonly [rule: string, lock: string, extra: object]> = [
  ["lock/stale-source-hash", lock("sha256:deadbeef", "pay"), {}],
  ["lock/orphaned-target", lock(computeSourceHash(LOCKED), "renamed"), { stepId: "renamed" }],
];

async function lint(source: string, lockText?: string) {
  const fs = memoryFileSystem();
  for (const [path, text] of Object.entries(FILES)) await fs.writeTextFile(path, text);
  await fs.writeTextFile("/flows/main.toml", source);
  if (lockText !== undefined) await fs.writeTextFile("/flows/main.lock.toml", lockText);
  return lintText(source, "/flows/main.toml", { fs, cwd: "/flows" });
}

describe("lint rule registry", () => {
  test("every rule has a firing and a non-firing flow", () => {
    const covered = new Set([...ROWS, ...LOCK_ROWS].map(([rule]) => rule));
    expect([...covered].sort()).toEqual([...RULE_IDS].sort());
  });

  test.each(ROWS)("%s (%s)", async (rule, severity, source, [from, to]) => {
    const broken = await lint(source);
    expect(broken.diagnostics).toContainEqual(expect.objectContaining({ ruleId: rule, severity }));
    // A warning row must not fail the lint. Only AI-only evidence is an error in its own right too.
    expect(broken.ok).toBe(severity === "warning" && rule !== "effect/ai-only-postcondition");

    expect(source).toContain(from);
    const clean = await lint(source.replace(from, () => to));
    expect(clean.diagnostics.map((d) => d.ruleId)).not.toContain(rule);
    expect(clean.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });

  test.each(LOCK_ROWS)("%s (warning)", async (rule, badLock, extra) => {
    const broken = await lint(LOCKED, badLock);
    expect(broken.diagnostics).toContainEqual(
      expect.objectContaining({
        ruleId: rule,
        severity: "warning",
        ...extra,
      }),
    );
    expect(broken.ok).toBe(true);

    const clean = await lint(LOCKED, lock(computeSourceHash(LOCKED), "pay"));
    expect(clean.diagnostics.map((d) => d.ruleId)).not.toContain(rule);
  });
});
