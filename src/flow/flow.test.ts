// Flow tests: load valid, reject malformed (bad `do`, missing required field, ai_judge with
// threshold), discriminated-union narrowing, source_hash.

import { describe, expect, test } from "bun:test";
import { computeSourceHash, FlowValidationError, parseFlowFile } from "./index.ts";

const VALID_FLOW = `
version = 1
kind = "flow"
id = "admin.create_test_order"
description = "Create a test order"

[inputs]
base_url = "https://admin.example.com"

[run]
max_steps = 40
assertions = "eager"

[[steps]]
id = "open_orders"
do = "goto"
url = "\${inputs.base_url}/orders"

[[steps.assert]]
type = "visible"
text = "Orders"

[[steps]]
id = "new_order"
do = "click"
target = ["[data-testid='create-order']", "button to create a new order"]

[[steps.assert]]
type = "visible"
text = "Create order"

[[steps]]
id = "enter_pw"
do = "fill"
target = "password field"
value = "\${env.PW}"
secret = true

[[steps]]
id = "pick_product"
do = "ai_pick"
target = "any in-stock product row"

[[steps.assert]]
type = "ai_judge"
inputs = ["screenshot"]
prompt = "The chosen product row is visibly selected."

[[steps]]
id = "wait_a_bit"
do = "wait"
ms = 500

[[steps]]
id = "press_enter"
do = "press"
key = "Enter"

[[steps]]
id = "check_count"
do = "assert"

[[steps.assert]]
type = "count"
count = 3
selector = ".order-row"
`;

describe("loadFlowFile / parseFlowFile", () => {
  test("loads a valid flow and narrows the discriminated unions", () => {
    const { flow, sourceHash } = parseFlowFile(VALID_FLOW, "valid.toml");
    expect(flow.kind).toBe("flow");
    expect(flow.steps).toHaveLength(7);
    expect(sourceHash.startsWith("sha256:")).toBe(true);

    const goto = flow.steps[0]!;
    expect(goto.do).toBe("goto");
    if (goto.do === "goto") {
      // narrowed → `url` is present and typed
      expect(goto.url).toBe("${inputs.base_url}/orders");
    }

    const fill = flow.steps[2]!;
    if (fill.do === "fill") {
      expect(fill.value).toBe("${env.PW}");
      expect(fill.secret).toBe(true);
    }

    const aiPick = flow.steps[3]!;
    expect(aiPick.do).toBe("ai_pick");

    // ai_judge assertion on the ai_pick step
    const judgeAssert = aiPick.assert![0]!;
    expect(judgeAssert.type).toBe("ai_judge");
    if (judgeAssert.type === "ai_judge") {
      expect(judgeAssert.prompt).toBe("The chosen product row is visibly selected.");
      expect(judgeAssert.inputs).toEqual(["screenshot"]);
    }
  });

  test("computeSourceHash is stable and deterministic", () => {
    expect(computeSourceHash("abc")).toBe(computeSourceHash("abc"));
    expect(computeSourceHash("abc")).not.toBe(computeSourceHash("abd"));
  });
});

describe("flow validation rejects malformed input", () => {
  test("loads a WebMCP call with result assertions and captures", () => {
    const flow = parseFlowFile(
      `
version = 1
kind = "flow"
id = "webmcp"
description = "call a page tool"
[[steps]]
id = "lookup"
do = "webmcp_call"
tool = "orders.lookup"
input = { order_id = "42" }
effect = "observe"

[[steps.assert]]
type = "result"
path = "order.status"
equals = "ready"

[[steps.capture]]
name = "order_id"
type = "result"
path = "order.id"
secret = true
`,
      "webmcp.toml",
    ).flow;
    expect(flow.steps[0]?.do).toBe("webmcp_call");
    if (flow.steps[0]?.do === "webmcp_call") {
      expect(flow.steps[0].input).toEqual({ order_id: "42" });
      expect(flow.steps[0].effect).toBe("observe");
      expect(flow.steps[0].assert?.[0]?.type).toBe("result");
    }
  });

  const header = 'version = 1\nkind = "flow"\nid = "x"\ndescription = "d"\n';
  const click = '[[steps]]\nid = "s1"\ndo = "click"\ntarget = "btn"\n[[steps.assert]]\n';

  // `at` is where the only reported issue sits, so an unrelated mistake cannot satisfy a row.
  test.each([
    {
      name: "a result assertion without a predicate",
      source: `${header}[[steps]]\nid = "s1"\ndo = "webmcp_call"\ntool = "orders.lookup"\n[[steps.assert]]\ntype = "result"\npath = "order.id"\n`,
      at: "steps.0.assert.0.equals",
    },
    {
      name: "an unsupported `do`",
      source: `${header}[[steps]]\nid = "s1"\ndo = "teleport"\n`,
      at: "steps.0.do",
    },
    {
      name: "goto missing url",
      source: `${header}[[steps]]\nid = "s1"\ndo = "goto"\n`,
      at: "steps.0.url",
    },
    {
      name: "fill missing value",
      source: `${header}[[steps]]\nid = "s1"\ndo = "fill"\ntarget = "field"\n`,
      at: "steps.0.value",
    },
    {
      name: "ai_judge carrying a threshold (strict object)",
      source: `${header}${click}type = "ai_judge"\nprompt = "ok?"\ninputs = ["screenshot"]\nthreshold = 0.8\n`,
      at: "steps.0.assert.0.threshold",
    },
    {
      name: "an unsupported assert type",
      source: `${header}${click}type = "screenshot_matches"\n`,
      at: "steps.0.assert.0.type",
    },
    {
      name: "a flow with the wrong kind",
      source: `${header.replace('"flow"', '"config"')}[[steps]]\nid = "s1"\ndo = "wait"\nms = 1\n`,
      at: "kind",
    },
    { name: "a flow with no steps", source: header, at: "steps" },
  ])("rejects $name", ({ source, at }) => {
    let error: unknown;
    try {
      parseFlowFile(source, "bad.toml");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(FlowValidationError);
    const issues = (error as FlowValidationError).issues as Array<{
      path: PropertyKey[];
      keys?: string[];
    }>;
    expect(issues.map((issue) => [...issue.path, ...(issue.keys ?? [])].join("."))).toEqual([at]);
  });
});

// verify (fill-verification normalization mode): schema acceptance/rejection.
describe("fill step verify option", () => {
  function flowWith(stepToml: string): string {
    return `
version = 1
kind = "flow"
id = "x"
description = "d"
[[steps]]
${stepToml}
`;
  }

  test.each(["exact", "normalized", "off"])("accepts verify = %s on a fill step", (mode) => {
    const { flow } = parseFlowFile(
      flowWith(`id = "s1"\ndo = "fill"\ntarget = "field"\nvalue = "x"\nverify = "${mode}"`),
      "ok.toml",
    );
    const step = flow.steps[0]!;
    expect("verify" in step && step.verify).toBe(mode);
  });

  test("omitting verify leaves it undefined (default is applied at ladder dispatch time)", () => {
    const { flow } = parseFlowFile(
      flowWith('id = "s1"\ndo = "fill"\ntarget = "field"\nvalue = "x"'),
      "ok.toml",
    );
    const step = flow.steps[0]!;
    expect(step.do === "fill" ? step.verify : "n/a").toBeUndefined();
  });

  test("rejects an invalid verify value", () => {
    expect(() =>
      parseFlowFile(
        flowWith('id = "s1"\ndo = "fill"\ntarget = "field"\nvalue = "x"\nverify = "bogus"'),
        "bad.toml",
      ),
    ).toThrow(FlowValidationError);
  });
});

// tier_hint (PLAN_v003 §4 v003-3): the vision-batch opt-in on targeting steps.
describe("tier_hint = vision on targeting steps", () => {
  function flowWith(stepToml: string): string {
    return `
version = 1
kind = "flow"
id = "x"
description = "d"
[[steps]]
${stepToml}
`;
  }

  test.each(["click", "ai_pick"])("accepts tier_hint = vision on a %s step", (verb) => {
    const { flow } = parseFlowFile(
      flowWith(`id = "s1"\ndo = "${verb}"\ntarget = "trash icon"\ntier_hint = "vision"`),
      "ok.toml",
    );
    const step = flow.steps[0]!;
    // The field is present on the narrowed step (types derive from the schema via z.infer).
    expect("tier_hint" in step && step.tier_hint).toBe("vision");
  });

  test("accepts tier_hint = vision on fill / select (alongside value)", () => {
    const fill = parseFlowFile(
      flowWith(`id = "s1"\ndo = "fill"\ntarget = "field"\nvalue = "x"\ntier_hint = "vision"`),
      "ok.toml",
    ).flow.steps[0]!;
    const select = parseFlowFile(
      flowWith(`id = "s1"\ndo = "select"\ntarget = "menu"\nvalue = "x"\ntier_hint = "vision"`),
      "ok.toml",
    ).flow.steps[0]!;
    expect("tier_hint" in fill && fill.tier_hint).toBe("vision");
    expect("tier_hint" in select && select.tier_hint).toBe("vision");
  });

  test("omitting tier_hint leaves it undefined (normal cheap-first ladder)", () => {
    const { flow } = parseFlowFile(flowWith(`id = "s1"\ndo = "click"\ntarget = "btn"`), "ok.toml");
    const step = flow.steps[0]!;
    expect(step.do).toBe("click");
    // Narrow to the click variant so `tier_hint` is a typed (optional) field, absent here.
    if (step.do === "click") expect(step.tier_hint).toBeUndefined();
  });

  test("rejects an invalid tier_hint value (only 'vision' is allowed)", () => {
    expect(() =>
      parseFlowFile(
        flowWith(`id = "s1"\ndo = "click"\ntarget = "btn"\ntier_hint = "text"`),
        "bad.toml",
      ),
    ).toThrow(FlowValidationError);
  });

  test("rejects tier_hint on a non-targeting step (goto is strict)", () => {
    expect(() =>
      parseFlowFile(
        flowWith(`id = "s1"\ndo = "goto"\nurl = "http://x"\ntier_hint = "vision"`),
        "bad.toml",
      ),
    ).toThrow(FlowValidationError);
  });
});
