import { expect, test } from "bun:test";
import { dirname } from "node:path";
import { memoryFileSystem } from "../adapters/memory.ts";
import { FakeClock } from "../assert/clock.ts";
import { resolveConfigWithDefaults } from "../config/resolve.ts";
import { MockDriver } from "../driver/mock-driver.ts";
import {
  makeBatchResult,
  makeFailureBatch,
  makeInteractiveElement,
  makeRankedCandidate,
  makeSnapshot,
  makeStepResult,
  makeSuccessBatch,
} from "../driver/mock-fixtures.ts";
import { InvalidSelectorError } from "../driver/normalize-selector.ts";
import { snapshotConflict } from "../driver/snapshot-retry.ts";
import { lintText } from "../lint/lint.ts";
import { runFlow } from "./runner.ts";

const header = 'version=1\nkind="flow"\nid="safety"\ndescription="execution safety"\n';

function fixture(body: string) {
  const fs = memoryFileSystem();
  const driver = new MockDriver();
  return {
    fs,
    driver,
    opts: {
      flowPath: "/flow.toml",
      flowSource: header + body,
      fs,
      driverFactory: () => driver,
      config: resolveConfigWithDefaults([]),
      clock: new FakeClock(),
      env: {},
      out: "/runs",
    },
  };
}

for (const effect of ["at_most_once", "idempotent"] as const) {
  test(`a backward jump ${effect === "at_most_once" ? "protects" : "can repeat"} an earlier ${effect} action`, async () => {
    const { driver, opts } = fixture(
      '[[steps]]\nid="rewind"\ndo="wait"\nms=0\n' +
        `[[steps]]\nid="mutation"\ndo="press"\nkey="Enter"\neffect="${effect}"\n` +
        '[[steps]]\nid="check"\ndo="wait"\nms=0\non_fail={goto="rewind",max=1}\n' +
        'assert=[{type="url",url="https://example.test/missing",match="exact",when="before",timeout_ms=1}]',
    );
    const result = await runFlow(opts);
    expect(result.summary.verdict).toBe("failed");
    expect(driver.callsTo("press")).toHaveLength(effect === "at_most_once" ? 1 : 2);
    expect(driver.callsTo("teardown")).toHaveLength(1);
  });
}

test("runtime-expanded step IDs cannot hide an earlier protected dispatch from a backward jump", async () => {
  const { driver, opts } = fixture(
    '[[steps]]\nid="rewind"\ndo="wait"\nms=0\ncapture={name="n",type="url"}\n' +
      '[[steps]]\nid="pay-${capture.n}"\ndo="press"\nkey="Enter"\neffect="at_most_once"\n' +
      '[[steps]]\nid="check"\ndo="wait"\nms=0\non_fail={goto="rewind",max=1}\n' +
      'assert=[{type="url",url="https://example.test/missing",match="exact",when="before",timeout_ms=1}]',
  );
  const result = await runFlow(opts);
  // Only the check step fails, so the run really reaches its backward jump.
  expect(result.summary.failed_step).toBe("check");
  expect(result.summary.steps.map((s) => s.stepId)).toEqual(["rewind", "pay-about:blank", "check"]);
  expect(result.summary.verdict).toBe("failed");
  expect(driver.callsTo("press")).toHaveLength(1);
});

for (const alias of ["popup", "expect_page", "new_page"] as const) {
  test(`an unsupported keyboard ${alias} expectation is rejected before any browser acquisition`, async () => {
    const { driver, opts } = fixture(
      '[[steps]]\nid="open"\ndo="press"\nkey="Enter"\neffect="at_most_once"\n' +
        `${alias}={url="/never",timeout_ms=1}\n` +
        'assert=[{type="url",url="http://localhost:3000/",match="exact"}]',
    );
    const lint = await lintText(opts.flowSource, opts.flowPath, { fs: opts.fs, cwd: "/" });
    expect(lint.errorCount).toBeGreaterThan(0);
    expect(
      lint.diagnostics.some((item) => item.message.includes("Popup expectations require")),
    ).toBe(true);
    await expect(runFlow(opts)).rejects.toThrow("Popup expectations require");
    expect(driver.callsTo("connect")).toHaveLength(0);
    expect(driver.callsTo("press")).toHaveLength(0);
  });
}

for (const effect of ["at_most_once", "idempotent"] as const) {
  test(`an unmatched popup cannot pass on an unrelated assertion (${effect})`, async () => {
    const { fs, driver, opts } = fixture(
      `[[steps]]\nid="open"\ndo="click"\ntarget="role:button:Open"\neffect="${effect}"\n` +
        'popup={url="/missing",timeout_ms=1}\n' +
        'on_fail={goto="self",max=2}\nassert=[{type="url",url="https://example.test/opener",match="exact"}]',
    );
    driver.setSnapshot(
      makeSnapshot({
        url: "https://example.test/opener",
        interactiveElements: [makeInteractiveElement({ ref: "e1", role: "button", name: "Open" })],
      }),
    );
    driver.setBatchResult(makeSuccessBatch("role:button:Open", "click"));
    driver.setNewPageResult({ matched: false, reason: "popup expectation did not match" });
    const result = await runFlow(opts);
    expect(result.summary.verdict).toBe(effect === "at_most_once" ? "inconclusive" : "failed");
    expect(result.summary.steps[0]?.ok).toBe(false);
    expect(result.summary.drift_count).toBe(0);
    expect(driver.callsTo("batch")).toHaveLength(1);
    expect(await fs.fileExists("/flow.lock.toml")).toBe(false);
    if (effect === "at_most_once")
      expect(result.summary.inconclusive_reason).toContain("may have dispatched an at-most-once");
  });
}

for (const phase of ["before", "capture"] as const) {
  test(`an invalid ${phase} selector fails the step with its original dispatch state`, async () => {
    const { driver, opts } = fixture(
      '[[steps]]\nid="action"\ndo="press"\nkey="Enter"\neffect="at_most_once"\non_fail={goto="self",max=2}\n' +
        (phase === "before"
          ? 'assert=[{type="transition",kind="value_changed",selector="css:["}]'
          : 'capture={name="value",type="value",selector="css:["}'),
    );
    driver.onElementState(() => {
      throw new InvalidSelectorError("css:[ cannot be parsed");
    });
    const result = await runFlow(opts);
    expect(result.summary.verdict).toBe("failed");
    expect(result.summary.steps[0]).toMatchObject({
      ok: false,
      dispatchState: phase === "before" ? "not_dispatched" : "dispatched",
      retrySafe: false,
    });
    expect(result.summary.steps[0]?.error).toContain("invalid selector");
    expect(driver.callsTo("press")).toHaveLength(phase === "before" ? 0 : 1);
    expect(driver.callsTo("teardown")).toHaveLength(1);
  });
}

for (const max of [0, 1]) {
  test(`max_steps ${max} stops before the next step and retains its own inconclusive reason`, async () => {
    const { opts } = fixture(
      '[[steps]]\nid="one"\ndo="wait"\nms=0\n[[steps]]\nid="two"\ndo="wait"\nms=0',
    );
    const result = await runFlow({
      ...opts,
      config: resolveConfigWithDefaults([{ run: { max_steps: max } }]),
    });
    expect(result.exitCode).toBe(3);
    expect(result.summary.inconclusive_reason).toBe("budget exceeded: max_steps");
    expect(result.summary.steps.map((s) => s.stepId)).toEqual(["one", "two"].slice(0, max));
  });
}

test("step IDs cannot escape the screenshot directory", async () => {
  const { driver, opts } = fixture('[[steps]]\nid="../../../../escape"\ndo="wait"\nms=0');
  driver.setScreenshot("AA==");
  const result = await runFlow({
    ...opts,
    config: resolveConfigWithDefaults([{ browser: { record: true } }]),
  });
  expect(result.summary.verdict).toBe("passed");
  expect(result.summary.screenshot_paths).toHaveLength(1);
  for (const path of result.summary.screenshot_paths)
    expect(dirname(path)).toBe(`${result.runDir}/screenshots`);
});

const write = '[[steps]]\nid="save"\ndo="click"\ntarget="Save"\neffect="at_most_once"\n';
const confirmation = 'assert=[{type="visible",selector="css:#committed"}]';

function saveButton(driver: MockDriver) {
  driver.importRefMap({ e1: 101 });
  driver.setSnapshot(
    makeSnapshot({
      interactiveElements: [makeInteractiveElement({ ref: "e1", role: "button", name: "Save" })],
    }),
  );
  driver.setResolveAll([makeRankedCandidate({ ref: "e1", role: "button", name: "Save" })]);
}

for (const coverClears of [false, true]) {
  test(`F3 waits for a ${coverClears ? "transient" : "persistent"} cover without sending dismissal input`, async () => {
    const { driver, opts } = fixture(write);
    saveButton(driver);
    const cover = makeFailureBatch("covered", {
      coveringElement: { tag: "button", id: "remove-all" },
    });
    driver.onBatch(() =>
      coverClears && opts.clock.now() >= 20 ? makeSuccessBatch("ref:e1") : cover,
    );
    const result = await runFlow({
      ...opts,
      config: resolveConfigWithDefaults([{ timeouts: { action_ms: 100, settle_ms: 0 } }]),
    });
    expect(driver.callsTo("press")).toHaveLength(0);
    expect(driver.callsTo("click")).toHaveLength(0);
    expect(opts.clock.now()).toBeLessThanOrEqual(100);
    expect(result.summary.steps[0]?.ok).toBe(coverClears);
    if (!coverClears) {
      expect(result.summary.steps[0]?.dispatchState).toBe("not_dispatched");
      expect(result.summary.steps[0]?.error).toContain("remove-all");
      expect(result.summary.steps[0]?.error).toContain("explicit dismiss step");
    }
  });
}

for (const before of ["true", "false", "unknown"] as const) {
  test(`F4 an uncertain Save with a ${before} baseline requires fresh evidence`, async () => {
    const { driver, opts } = fixture(write + confirmation);
    saveButton(driver);
    const events: string[] = [];
    let sent = false;
    driver.onElementState(() => {
      events.push(sent ? "after" : "before");
      if (!sent && before === "unknown") throw new Error("snapshot changed during observation");
      const visible = sent || before === "true";
      return {
        exists: visible,
        visible,
        count: visible ? 1 : 0,
        text: "",
        value: null,
        boundingBox: null,
      };
    });
    driver.onBatch(() => {
      sent = true;
      events.push("dispatch");
      return makeFailureBatch("timeout", { dispatchState: "uncertain" });
    });
    const result = await runFlow(opts);
    expect(result.summary.verdict).toBe(before === "false" ? "passed" : "inconclusive");
    expect(events).toEqual(["before", "dispatch", "after"]);
    expect(opts.clock.now()).toBe(0);
    expect(result.summary.steps[0]?.dispatchState).toBe("uncertain");
  });
}

test("F4 page text that already matched cannot confirm an uncertain Save", async () => {
  const { driver, opts } = fixture(write + 'assert=[{type="text",text="Committed"}]');
  saveButton(driver);
  driver.setSnapshot(
    makeSnapshot({
      text: "Committed",
      interactiveElements: [makeInteractiveElement({ ref: "e1", role: "button", name: "Save" })],
    }),
  );
  driver.setBatchResult(makeFailureBatch("timeout", { dispatchState: "uncertain" }));
  const result = await runFlow(opts);
  expect(result.summary.verdict).toBe("inconclusive");
  expect(driver.callsTo("batch")).toHaveLength(1);
});

for (const [verb, command] of [
  ["press", 'key="Enter"'],
  ["evaluate", 'expression="submit()"'],
  ["eval", 'script="return submit()"'],
  ["emit", 'channel="ws"\npayload="submit"'],
  ["webmcp_call", 'tool="orders.create"'],
] as const) {
  for (const alreadyCommitted of [false, true]) {
    test(`F4 a lost ${verb} ${alreadyCommitted ? "stays inconclusive when the postcondition already held" : "passes on a postcondition that became true"}`, async () => {
      const { driver, opts } = fixture(
        `[[steps]]\nid="send"\ndo="${verb}"\neffect="at_most_once"\n${command}\n${confirmation}`,
      );
      const events: string[] = [];
      let committed: boolean = alreadyCommitted;
      driver.onElementState(() => {
        events.push(committed ? "committed" : "pending");
        return {
          exists: committed,
          visible: committed,
          count: committed ? 1 : 0,
          text: "",
          value: null,
          boundingBox: null,
        };
      });
      const loseAcknowledgement = () => {
        events.push("dispatch");
        committed = true;
        throw new Error("acknowledgement lost after write");
      };
      driver.press = async () => loseAcknowledgement();
      driver.onEvaluate(loseAcknowledgement);
      driver.onEval(loseAcknowledgement);
      driver.onEmit(loseAcknowledgement);
      // The real driver reports a lost WebMCP reply as a result instead of throwing.
      driver.onWebmcp(({ allowMutation }) => {
        expect(allowMutation).toBe(true);
        events.push("dispatch");
        committed = true;
        return { ok: false, phase: "invoke", dispatchState: "uncertain", retrySafe: false };
      });
      const result = await runFlow(opts);
      expect(events).toEqual([alreadyCommitted ? "committed" : "pending", "dispatch", "committed"]);
      expect(result.summary.verdict).toBe(alreadyCommitted ? "inconclusive" : "passed");
      expect(result.summary.steps[0]).toMatchObject({
        dispatchState: "uncertain",
        retrySafe: false,
      });
    });
  }
}

for (const reading of ["child-false", "child-true", "conflict"] as const) {
  test(`F4 observes the selected frame before input (${reading})`, async () => {
    const { driver, opts } = fixture(
      '[[steps]]\nid="frame"\ndo="switch_frame"\ntarget="css:#frame"\n' +
        '[[steps]]\nid="save"\ndo="click"\neffect="at_most_once"\ntarget="css:#save"\n' +
        'assert=[{type="visible",selector="role:heading:Committed"}]',
    );
    let dispatched = false;
    let preReads = 0;
    driver.onSnapshot((options) => {
      expect(driver.currentFrame()).toBe("#frame");
      expect(options).toMatchObject({ scope: "current", retryTimeoutMs: 0 });
      if (!dispatched) {
        preReads++;
        if (reading === "conflict") throw snapshotConflict();
      }
      return makeSnapshot({
        accessibilityTree: [
          {
            role: "heading",
            name: dispatched || reading === "child-true" ? "Committed" : "Pending",
          },
        ],
      });
    });
    driver.onBatch(() => {
      dispatched = true;
      return makeFailureBatch("timeout", { dispatchState: "uncertain" });
    });
    const result = await runFlow(opts);
    expect(preReads).toBe(1);
    expect(result.summary.verdict).toBe(reading === "child-false" ? "passed" : "inconclusive");
    expect(driver.callsTo("batch")).toHaveLength(1);
  });
}

test("F4 a success flag with uncertain dispatch still needs evidence of a change", async () => {
  const { driver, opts } = fixture(write + confirmation);
  saveButton(driver);
  driver.setElementState({
    exists: true,
    visible: true,
    count: 1,
    text: "",
    value: null,
    boundingBox: null,
  });
  driver.setBatchResult(
    makeBatchResult([
      makeStepResult({
        success: true,
        selectorUsed: "ref:e1",
        dispatchState: "uncertain",
        outcomeStatus: "success",
      }),
    ]),
  );
  const result = await runFlow(opts);
  expect(result.summary.verdict).toBe("inconclusive");
  expect(result.summary.steps[0]).toMatchObject({ ok: false, dispatchState: "uncertain" });
  expect(driver.callsTo("batch")).toHaveLength(1);
});

test("F5 a vanished page after dispatch retains step evidence and is inconclusive", async () => {
  const { driver, fs, opts } = fixture(write + confirmation);
  saveButton(driver);
  let writes = 0;
  driver.onBatch(() => {
    writes++;
    return makeSuccessBatch("ref:e1");
  });
  driver.onElementState(() => {
    if (writes > 0) throw new Error("Target closed");
    return { exists: false, visible: false, count: 0, text: "", value: null, boundingBox: null };
  });
  const result = await runFlow(opts);
  expect(result.summary.verdict).toBe("inconclusive");
  expect(result.summary.inconclusive_reason).toContain("Target closed");
  expect(result.summary.steps).toEqual([
    expect.objectContaining({ stepId: "save", ok: false, dispatchState: "dispatched" }),
  ]);
  const runLog = await fs.readTextFile(`${result.runDir}/run.jsonl`);
  expect(runLog).toContain('"dispatchState":"dispatched"');
  expect(writes).toBe(1);
});

test("F4 a pre-input snapshot can renumber the ref without changing the approved element", async () => {
  const { driver, opts } = fixture(write + 'assert=[{type="text",text="Committed"}]');
  const element = makeInteractiveElement({ ref: "e1", role: "button", name: "Save" });
  let observed = false;
  let wrote = false;
  driver.onSnapshot((options) => {
    if (options?.attributes && !observed) {
      driver.importRefMap({ e1: 101 });
      return makeSnapshot({ interactiveElements: [element] });
    }
    driver.importRefMap({ e1: 102, e9: 101 });
    if (options?.attributes)
      return makeSnapshot({ interactiveElements: [{ ...element, ref: "e9" }] });
    observed = true;
    return makeSnapshot({ text: wrote ? "Committed" : "Pending" });
  });
  driver.onBatch((steps) => {
    const selector = (steps[0]!.selector as string[])[0]!;
    wrote = driver.exportRefMap()[selector.slice(4)] === 101;
    expect(selector).toBe("ref:e9");
    return makeSuccessBatch(selector);
  });
  const result = await runFlow(opts);
  expect(result.summary.verdict).toBe("passed");
  expect(wrote).toBe(true);
  expect(driver.callsTo("batch")).toHaveLength(1);
});

for (const [verb, command, effect] of [
  ["evaluate", 'expression="submit()"', "idempotent"],
  ["eval", 'frame="#frame"\nscript="return submit()"', "idempotent"],
  ["emit", 'channel="ws"\npayload="submit"', "at_most_once"],
  ["webmcp_call", 'tool="orders.create"', "at_most_once"],
] as const) {
  test(`F6 ${verb} records a lost acknowledgement without replaying the write`, async () => {
    const { driver, opts } = fixture(
      `[[steps]]\nid="send"\ndo="${verb}"\neffect="${effect}"\n${command}\non_fail={goto="self",max=2}`,
    );
    let sends = 0;
    const loseAcknowledgement = () => {
      sends++;
      throw new Error("acknowledgement lost after write");
    };
    driver.onEvaluate(loseAcknowledgement);
    driver.onEval(loseAcknowledgement);
    driver.onEmit(loseAcknowledgement);
    driver.onWebmcp(loseAcknowledgement);
    const result = await runFlow(opts);
    expect(sends).toBe(1);
    expect(result.summary.steps).toEqual([
      expect.objectContaining({
        stepId: "send",
        ok: false,
        dispatchState: "uncertain",
        retrySafe: false,
        error: expect.stringContaining("acknowledgement lost after write"),
      }),
    ]);
    expect(result.summary.verdict).toBe(effect === "at_most_once" ? "inconclusive" : "failed");
  });
}

test("F6 observe evaluations retain retries after a read error", async () => {
  const { driver, opts } = fixture(
    '[[steps]]\nid="read"\ndo="evaluate"\nexpression="document.title"\neffect="observe"\non_fail={goto="self",max=2}',
  );
  driver.enqueueEvaluateError(new Error("read failed"));
  driver.setEvaluateResult("Ready");
  const result = await runFlow(opts);
  expect(result.summary.verdict).toBe("passed");
  expect(driver.callsTo("evaluateExpression")).toHaveLength(2);
});

test("F6 successful evaluate, eval and press steps record dispatch", async () => {
  const { driver, opts } = fixture(
    '[[steps]]\nid="evaluate"\ndo="evaluate"\nexpression="true"\neffect="idempotent"\n' +
      '[[steps]]\nid="eval"\ndo="eval"\nscript="return true"\neffect="idempotent"\n' +
      '[[steps]]\nid="press"\ndo="press"\nkey="Enter"\neffect="idempotent"',
  );
  driver.setEvaluateResult(true);
  const result = await runFlow(opts);
  expect(result.summary.verdict).toBe("passed");
  expect(result.summary.steps.map(({ dispatchState }) => dispatchState)).toEqual([
    "dispatched",
    "dispatched",
    "dispatched",
  ]);
});

test("F7 no candidates for a write is a definite pre-dispatch failure", async () => {
  const { driver, opts } = fixture(write);
  const result = await runFlow(opts);
  expect(result.summary.verdict).toBe("failed");
  expect(result.summary.steps[0]).toMatchObject({ ok: false, dispatchState: "not_dispatched" });
  expect(driver.callsTo("batch")).toHaveLength(0);
});
