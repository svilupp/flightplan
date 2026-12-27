import { expect, test } from "bun:test";
import { memoryFileSystem } from "../adapters/memory.ts";
import { FakeClock } from "../assert/clock.ts";
import { resolveConfigWithDefaults } from "../config/resolve.ts";
import {
  MockDriver,
  makeInteractiveElement,
  makeRankedCandidate,
  makeSnapshot,
  makeSuccessBatch,
  selectorUsedToStrategy,
} from "../driver/index.ts";
import { computeSourceHash } from "../flow/load.ts";
import type { Step } from "../flow/types.ts";
import type { StepExecution } from "../ladder/index.ts";
import { emptyLock, parseLockFile, serializeLock } from "../lock/index.ts";
import { LockSession } from "../lock/session.ts";
import { runFlow } from "./runner.ts";

const url = "http://localhost:3000/";
const flow = (id: string, target: string, extra = "") =>
  `version=1\nkind="flow"\nid="${id}"\ndescription="${id}"\n${extra}\n` +
  `[[steps]]\nid="save"\ndo="click"\ntarget="${target}"\n`;

/** A root flow that imports `modules`; each module has a lock whose recipe no longer resolves. */
async function fixture(modules: string[], rootTarget = "the Save button") {
  const fs = memoryFileSystem();
  const imports = modules.map((name) => `"./${name}.toml"`).join(",");
  await fs.writeTextFile("/root.toml", flow("root", rootTarget, `imports=[${imports}]`));
  for (const name of modules) {
    const source = flow(name, "the Save button");
    await fs.writeTextFile(`/${name}.toml`, source);
    await fs.writeTextFile(
      `/${name}.lock.toml`,
      serializeLock({
        // Locks made in separate folders can record the same source text.
        ...emptyLock("flow.toml", computeSourceHash(source)),
        targets: [
          {
            step: "save",
            target: "the Save button",
            match: { url_glob: url, sig: "stale" },
            strategies: [{ kind: "testid", selector: "[data-testid='old-save']", greens: 3 }],
          },
        ],
      }),
    );
  }
  return {
    fs,
    read: (name: string) => fs.readTextFile(`/${name}.lock.toml`),
    rootLockExists: () =>
      fs.readTextFile("/root.lock.toml").then(
        () => true,
        () => false,
      ),
    async run(frozen: boolean, duringRun?: () => Promise<void>) {
      const names = ["Save", "Archive"];
      const driver = new MockDriver()
        .setSnapshot(
          makeSnapshot({
            url,
            interactiveElements: names.map((name, i) =>
              makeInteractiveElement({ ref: `e${i}`, role: "button", name }),
            ),
          }),
        )
        .onResolveAll((intent) =>
          names
            .filter((name) => intent.includes(name))
            .map((name) =>
              makeRankedCandidate({
                ref: `e${names.indexOf(name)}`,
                role: "button",
                name,
                score: 1,
              }),
            ),
        )
        .setBatchResult(makeSuccessBatch("role:button:=Save"));
      if (duringRun) {
        const connect = driver.connect.bind(driver);
        driver.connect = async (config) => {
          await duringRun();
          await connect(config);
        };
      }
      const { summary } = await runFlow({
        flowPath: "/root.toml",
        fs,
        driverFactory: () => driver,
        config: resolveConfigWithDefaults([]),
        clock: new FakeClock(),
        env: {},
        out: "/runs",
        frozen,
        onWarn: () => {},
      });
      return summary;
    },
  };
}

const winner = (text: string, name: string) =>
  parseLockFile(text, name).targets[0]?.strategies?.[0]?.selector;

for (const modules of [["billing"], ["billing", "shipping"]]) {
  test(`stale recipe from ${modules.join(" and ")}: frozen fails, auto heals the bound module`, async () => {
    const f = await fixture(modules);
    const before = await Promise.all(modules.map(f.read));

    const frozen = await f.run(true);
    expect(frozen).toMatchObject({ verdict: "failed", drift_count: 1, healed_steps: ["save"] });
    expect(await Promise.all(modules.map(f.read))).toEqual(before);

    const auto = await f.run(false);
    expect(auto).toMatchObject({ verdict: "passed", drift_count: 1, healed_steps: ["save"] });
    expect(winner(await f.read("billing"), "billing")).toBe("role:button:=Save");
    // A second module with the same step id is not the bound one, so its lock stays as it was.
    expect(await Promise.all(modules.slice(1).map(f.read))).toEqual(before.slice(1));
    expect(await f.rootLockExists()).toBe(false);

    const replay = await f.run(true);
    expect(replay).toMatchObject({ verdict: "passed", drift_count: 0, steps: [{ tier: "L0" }] });
  });
}

test("a root step that reuses a module's step id for another target learns in the root lock", async () => {
  const f = await fixture(["billing"], "the Archive button");
  const before = await f.read("billing");
  expect(await f.run(false)).toMatchObject({ verdict: "passed", drift_count: 0 });
  expect(await f.read("billing")).toBe(before);
  expect(winner(await f.read("root"), "root")).toBe("role:button:=Archive");
  expect(await f.run(true)).toMatchObject({
    verdict: "passed",
    drift_count: 0,
    steps: [{ tier: "L0" }],
  });
});

test("a heal goes to the lock that held the recipe when two modules share an id", async () => {
  const lock = (step: string) => ({
    path: `/${step}.lock.toml`,
    dirty: false,
    lock: {
      ...emptyLock("flow.toml", "hash"),
      targets: [
        {
          step,
          target: "the Save button",
          match: { url_glob: url, sig: "stale" },
          strategies: [{ kind: "testid" as const, selector: "[data-testid='old']", greens: 1 }],
        },
      ],
    },
  });
  const fs = memoryFileSystem();
  const session = new LockSession(
    { path: "/root.lock.toml", lock: emptyLock("root", "hash"), dirty: false },
    ["open", "save"].map((step) => ({ tracked: lock(step), namespace: "billing" })),
    {
      mode: "auto",
      inferStrategy: selectorUsedToStrategy,
      hookOptions: { namespaceFor: () => "billing" },
      fs,
    },
  );
  const result = session.recordResolution(
    { id: "save", do: "click", target: "the Save button" } as Step,
    {
      ok: true,
      tier: "L1",
      escalate: false,
      durableSelector: "role:button:=Save",
      signatureBasis: { url, sig: "fresh" },
    } as StepExecution,
  );
  expect(result.healed).toBe(true);
  expect(await session.flush()).toEqual(["/save.lock.toml"]);
});

test("a heal in an imported lock keeps what a setup hook wrote to the same file", async () => {
  const f = await fixture(["billing"]);
  const fs = f.fs;
  // The setup hook runs the same module and saves another step after the root session opened.
  const other = {
    step: "other",
    target: "x",
    match: { url_glob: url, sig: "s" },
    strategies: [{ kind: "testid" as const, selector: "[data-testid='new']", greens: 1 }],
  };
  const extractions = [
    {
      step: "read",
      schema_hash: "h",
      url,
      frame: "",
      signature: "s",
      fields: { total: "css:#total" },
    },
  ];
  const saved = await f.run(false, async () => {
    const lock = parseLockFile(await f.read("billing"), "billing");
    lock.targets.push(other);
    lock.extractions = extractions;
    await fs.writeTextFile("/billing.lock.toml", serializeLock(lock));
  });
  expect(saved.verdict).toBe("passed");
  const lock = parseLockFile(await f.read("billing"), "billing");
  expect(lock.targets.map((t) => [t.step, t.strategies?.[0]?.selector])).toEqual([
    ["other", "[data-testid='new']"],
    ["save", "role:button:=Save"],
  ]);
  expect(lock.extractions).toEqual(extractions);
});
