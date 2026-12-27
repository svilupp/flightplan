import { expect, test } from "bun:test";
import { memoryFileSystem } from "../adapters/memory.ts";
import { actOnPick } from "../ai/resolve-common.ts";
import { FakeClock } from "../assert/clock.ts";
import { resolveConfigWithDefaults } from "../config/resolve.ts";
import {
  MockDriver,
  makeFailureBatch,
  makeInteractiveElement,
  makeRankedCandidate,
  makeSnapshot,
  makeSuccessBatch,
  selectorUsedToStrategy,
} from "../driver/index.ts";
import { computeSourceHash } from "../flow/load.ts";
import { emptyLock, parseLockFile, serializeLock } from "../lock/index.ts";
import { recipeFromExecution } from "../lock/recipe.ts";
import type { StrategyEntry } from "../lock/types.ts";
import { runFlow } from "./runner.ts";

const flowPath = "/flow.toml";
const lockPath = "/flow.lock.toml";
const url = "http://localhost:3000/";
const save = "[data-testid='save']";
const removeAll = "[data-testid='remove-all']";
const header = 'version=1\nkind="flow"\nid="lock.safety"\ndescription="lock safety"\n';
const saveFlow = header + '[[steps]]\nid="act"\ndo="click"\ntarget="the Save button"\n';

function fixture() {
  const fs = memoryFileSystem();
  return {
    fs,
    async run(driver: MockDriver, options?: Partial<Parameters<typeof runFlow>[0]>) {
      return runFlow({
        flowPath,
        flowSource: saveFlow,
        fs,
        driverFactory: () => driver,
        config: resolveConfigWithDefaults([]),
        clock: new FakeClock(),
        env: {},
        out: "/runs",
        ...options,
      });
    },
    async oldLock(strategies: StrategyEntry[]) {
      await fs.writeTextFile(
        lockPath,
        serializeLock({
          ...emptyLock(flowPath, computeSourceHash(saveFlow)),
          targets: [
            {
              step: "act",
              target: "the Save button",
              match: { url_glob: url, sig: "old signature" },
              strategies,
            },
          ],
        }),
      );
    },
  };
}

test("a new bound target is a frozen cache miss even when the old step has a lock", async () => {
  const f = fixture();
  const flowSource =
    header +
    '[inputs]\nid="D1235"\n' +
    '[[steps]]\nid="act"\ndo="click"\neffect="at_most_once"\n' +
    "target=\"[data-testid='row-${inputs.id}']\"\n";
  const execute = (id: string, frozen: boolean, clicks: string[]) => {
    const driver = page([button("e1", "Approve", `row-${id}`)]);
    driver.onBatch((steps) => {
      expect(steps[0]?.selector).toEqual([`[data-testid='row-${id}']`]);
      clicks.push(id);
      return makeSuccessBatch(`[data-testid='row-${id}']`);
    });
    return f.run(driver, { flowSource, inputs: { id }, frozen });
  };
  const clicks: string[] = [];
  expect((await execute("D1235", false, clicks)).summary.verdict).toBe("passed");
  const priorLock = await f.fs.readTextFile(lockPath);
  expect(priorLock).toContain("D1235");
  const result = await execute("D1236", true, clicks);
  expect(clicks).toEqual(["D1235", "D1236"]);
  expect(result.summary.verdict).toBe("passed");
  expect(result.summary.drift_count).toBe(0);
  expect(await f.fs.readTextFile(lockPath)).toBe(priorLock);
});

function button(ref: string, name: string, testid?: string) {
  return makeInteractiveElement({
    ref,
    role: "button",
    name,
    ...(testid ? { attributes: { "data-testid": testid } } : {}),
  });
}

function page(elements: ReturnType<typeof button>[], text = "") {
  return new MockDriver()
    .setSnapshot(makeSnapshot({ url, text, interactiveElements: elements }))
    .setResolveAll(
      elements.map(({ ref, name }, index) =>
        makeRankedCandidate({
          ref,
          name,
          role: "button",
          score: index === 0 ? 1 : 0.5,
          selector: ref === "e2" ? removeAll : `role:button:${name}`,
        }),
      ),
    )
    .onBatch((steps) => {
      const value = steps[0]!.selector;
      const selectors = typeof value === "string" ? [value] : (value ?? []);
      for (const selector of selectors) {
        if (
          elements.some(
            (element) =>
              selector === `ref:${element.ref}` ||
              selector === `role:button:${element.name}` ||
              selector === `role:button:=${element.name}` ||
              selector === `text:=${element.name}` ||
              (element.attributes?.["data-testid"] &&
                selector === `[data-testid='${element.attributes["data-testid"]}']`),
          )
        )
          return makeSuccessBatch(selector);
      }
      return makeFailureBatch("missing");
    });
}

for (const frozen of [false, true]) {
  for (const greens of [0, 1]) {
    test(`F2 old lock cannot replay Remove all for Save (frozen=${frozen}, greens=${greens})`, async () => {
      const setup = fixture();
      await setup.oldLock([
        { kind: "testid", selector: save, greens: 2 },
        { kind: "testid", selector: removeAll, greens },
      ]);
      const driver = page([button("e2", "Remove all", "remove-all")]);
      const result = await setup.run(driver, { frozen });
      expect(driver.callsTo("batch")).toHaveLength(0);
      expect(result.summary.steps[0]).toMatchObject({ ok: false, dispatchState: "not_dispatched" });
    });
  }
}

test("F2 greens zero cannot enter the batch even when it resolves to the primary element", async () => {
  const setup = fixture();
  await setup.oldLock([
    { kind: "testid", selector: save, greens: 1 },
    { kind: "role_name", selector: "role:button:Save", greens: 0 },
  ]);
  const driver = page([button("e1", "Save", "save")]);
  const result = await setup.run(driver);
  expect(result.summary.steps[0]).toMatchObject({ ok: true, tier: "L0" });
  expect(driver.callsTo("batch")).toHaveLength(1);
  const batch = driver.callsTo("batch")[0]?.args[0] as import("../driver/index.ts").BatchStep[];
  expect(batch[0]?.selector).not.toContain("role:button:Save");
  expect(batch[0]?.selector).not.toContain("role:button:=Save");
});

test("F2 learns only proven Save strategies and heals rename and testid loss", async () => {
  const setup = fixture();
  const learned = await setup.run(
    page([button("e1", "Save", "save"), button("e2", "Remove all", "remove-all")]),
  );
  expect(learned.summary.verdict).toBe("passed");
  const lockText = await setup.fs.readTextFile(lockPath);
  const lock = parseLockFile(lockText, lockPath);
  expect(lock.targets[0]?.strategies).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ selector: save, greens: 1 }),
      expect.objectContaining({ selector: "role:button:=Save", greens: 1 }),
    ]),
  );
  expect(lockText).not.toContain("remove-all");
  expect(lockText).not.toContain("ai_chosen");

  const renamed = page([
    button("e1", "Store changes", "save"),
    button("e2", "Remove all", "remove-all"),
  ]);
  const warm = await setup.run(renamed, { frozen: true });
  expect(warm.summary.steps[0]).toMatchObject({ ok: true, tier: "L0" });
  expect(renamed.callsTo("batch")).toHaveLength(1);

  const lostTestId = page([button("e1", "Save"), button("e2", "Remove all", "remove-all")]);
  const healed = await setup.run(lostTestId);
  expect(healed.summary.steps[0]).toMatchObject({ ok: true, tier: "L0" });
  expect(lostTestId.callsTo("batch")).toHaveLength(1);

  for (const frozen of [false, true]) {
    const absent = page([button("e2", "Remove all", "remove-all")]);
    const replay = await setup.run(absent, { frozen });
    expect(replay.summary.steps[0]?.ok).toBe(false);
    expect(absent.callsTo("batch")).toHaveLength(0);
  }
});

test("F2 stores the bound description and refuses to use D1235's selector for D1236", async () => {
  const setup = fixture();
  const flowSource =
    header +
    '[inputs]\ndraft="D1235"\n[[steps]]\nid="act"\ndo="click"\n' +
    'target="the Duplicate order action for draft ${inputs.draft}"\n';
  const before = await setup.run(page([button("e1", "Duplicate order", "D1235")], "Draft D1235"), {
    flowSource,
  });
  expect(before.summary.verdict).toBe("passed");
  const lock = parseLockFile(await setup.fs.readTextFile(lockPath), lockPath);
  expect(lock.targets[0]?.target).toBe("the Duplicate order action for draft D1235");

  for (const frozen of [false, true]) {
    const driver = page([button("e1", "Duplicate order", "D1235")], "Draft D1235");
    const changed = await setup.run(driver, { flowSource, inputs: { draft: "D1236" }, frozen });
    expect(changed.summary.steps[0]?.ok).toBe(false);
    expect(driver.callsTo("batch")).toHaveLength(0);
  }
});

test("F2 re-resolves a changed bound selector even when the fallback name stayed the same", async () => {
  const setup = fixture();
  const flowSource =
    header +
    '[inputs]\ndraft="D1235"\n[[steps]]\nid="act"\ndo="click"\n' +
    'target=["[data-testid=\'${inputs.draft}\']", "the Duplicate order button"]\n';
  const controls = [
    button("e1", "Duplicate order", "D1235"),
    button("e3", "Copy this draft", "D1236"),
  ];
  const first = await setup.run(page(controls), { flowSource });
  expect(first.summary.verdict).toBe("passed");
  const rebound = page(controls);
  const second = await setup.run(rebound, { flowSource, inputs: { draft: "D1236" } });
  expect(second.summary.steps[0]).toMatchObject({ ok: true, tier: "L1" });
  expect(rebound.callsTo("batch")[0]?.args[0]).toEqual([
    expect.objectContaining({ selector: ["[data-testid='D1236']"] }),
  ]);
});

test("F2 a renamed control with an opaque testid retains its originally confirmed role/name", async () => {
  const setup = fixture();
  const first = await setup.run(page([button("e1", "Save", "control-61")]));
  expect(first.summary.verdict).toBe("passed");
  for (const frozen of [false, true]) {
    const driver = page([button("e1", "Store changes", "control-61")]);
    const replay = await setup.run(driver, { frozen });
    expect(replay.summary.steps[0]).toMatchObject({ ok: true, tier: "L0" });
    expect(driver.callsTo("batch")).toHaveLength(1);
  }
});

test("F2 does not learn a shared testid from a literal name match", async () => {
  const setup = fixture();
  const driver = page([button("e1", "Save", "shared"), button("e2", "Remove all", "shared")]);
  const result = await setup.run(driver);
  expect(result.summary.verdict).toBe("passed");
  const lock = parseLockFile(await setup.fs.readTextFile(lockPath), lockPath);
  expect(lock.targets[0]?.strategies).toEqual(
    expect.arrayContaining([expect.objectContaining({ selector: "role:button:=Save", greens: 1 })]),
  );
  expect(lock.targets[0]?.strategies?.map(({ selector }) => selector)).not.toContain(
    "[data-testid='shared']",
  );
});

test("F2 an AI lock never learns a shared testid that could later belong to a rival", async () => {
  const setup = fixture();
  const rival = button("e2", "Remove all", "shared");
  const elements = [button("e1", "Store changes", "shared"), rival];
  const driver = page(elements);
  const chosen = makeRankedCandidate({
    ref: "e1",
    name: "Store changes",
    role: "button",
    selector: "[data-testid='shared']",
  });
  const execution = await actOnPick(
    { id: "act", do: "click", target: "the Save button" },
    { driver },
    {
      tier: "L2",
      chosen,
      elements,
      ranked: [chosen],
      signatureBasis: { url, sig: "old signature" },
      intentText: "the Save button",
      action: "click",
    },
  );
  expect(execution).toMatchObject({ ok: true, selectorUsed: "ref:e1" });
  const target = recipeFromExecution(
    { id: "act", target: "the Save button" },
    execution,
    { url_glob: url, sig: "old signature" },
    { inferStrategy: selectorUsedToStrategy },
  );
  expect(target.strategies?.map(({ selector }) => selector)).not.toContain(
    "[data-testid='shared']",
  );
  await setup.fs.writeTextFile(
    lockPath,
    serializeLock({ ...emptyLock(flowPath, computeSourceHash(saveFlow)), targets: [target] }),
  );
  const stillPresent = page(elements);
  expect((await setup.run(stillPresent, { frozen: true })).summary.verdict).toBe("passed");
  for (const frozen of [false, true]) {
    const onlyRival = page([rival]);
    const result = await setup.run(onlyRival, { frozen });
    expect(result.summary.steps[0]).toMatchObject({ ok: false, dispatchState: "not_dispatched" });
    expect(onlyRival.callsTo("batch")).toHaveLength(0);
  }
});

test("F2 a marked AI choice round-trips through the strict schema and replays", async () => {
  const setup = fixture();
  const target = recipeFromExecution(
    { id: "act", target: "the Save button" },
    { ok: true, tier: "L2", escalate: false, durableSelector: save, strategy: "testid" },
    { url_glob: url, sig: "old signature" },
    { inferStrategy: selectorUsedToStrategy },
  );
  const lock = serializeLock({
    ...emptyLock(flowPath, computeSourceHash(saveFlow)),
    targets: [target],
  });
  expect(lock).toContain("ai_chosen = true");
  expect(parseLockFile(lock, lockPath).targets).toHaveLength(1);
  await setup.fs.writeTextFile(lockPath, lock);
  const driver = page([button("e1", "Store changes", "save")]);
  const result = await setup.run(driver, { frozen: true });
  expect(result.summary.steps[0]).toMatchObject({ ok: true, tier: "L0" });
  expect(driver.callsTo("batch")).toHaveLength(1);
});
