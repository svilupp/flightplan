import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type LaunchedChrome, launch } from "chrome-launcher";
import { runAssertion } from "../assert/engine.ts";
import { resolveStep } from "../ladder/orchestrator.ts";
import type { CachedRecipe } from "../ladder/types.ts";
import { BrowserPilotDriver } from "./browser-pilot-driver.ts";
import { DEFAULT_CHROME_FLAGS } from "./connect-resolution.ts";
import type { Page } from "./index.ts";

const runIntegration = process.env.FLIGHTPLAN_BROWSER_INTEGRATION === "1";
const integrationTest = runIntegration ? test : test.skip;

const PAGE = `<!doctype html>
<html><body>
  <button data-testid="async-load" onclick="document.body.insertAdjacentHTML('beforeend', '<p data-testid=result>clicked</p>')">Load data</button>
</body></html>`;

const framePages: Record<string, string> = {
  "/presentation-table": `<output id="ledger"></output><table role="presentation">
    <tr><td>D1235</td><td>Shipped</td></tr>
    <tr><td>D1236</td><td><button onclick="document.querySelector('#ledger').textContent='D1236'">Delete</button></td></tr>
    </table>`,
  "/save-controls": `<h1>Orders</h1><output id="ledger"></output>
    <button id="save" onclick="document.querySelector('#ledger').textContent='saved'">Save</button>`,
  "/frame-host": `<h1>Committed</h1>
    <button id="save" onclick="this.textContent='Parent clicked'">Save</button>
    <iframe id="frame" src="/frame-child"></iframe>`,
  "/frame-child": `<h1>Child Committed</h1>
    <button id="save" onclick="this.textContent='Child clicked'">Save</button>
    <form action="/frame-next"><button id="next">Next</button></form>`,
  "/frame-next": `<h1>Step two</h1>
    <button id="save" onclick="this.textContent='Finished'">Save</button>`,
};

let server: ReturnType<typeof Bun.serve> | undefined;
let chrome: LaunchedChrome | undefined;
let driver: BrowserPilotDriver | undefined;

describe("BrowserPilotDriver background automation page", () => {
  beforeAll(async () => {
    if (!runIntegration) return;

    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) =>
        new Response(framePages[new URL(request.url).pathname] ?? PAGE, {
          headers: { "Content-Type": "text/html" },
        }),
    });
    // Never fall back to localhost:9222, where a developer's own browser may be listening.
    if (!process.env.FLIGHTPLAN_BROWSER_URL)
      chrome = await launch({ chromeFlags: [...DEFAULT_CHROME_FLAGS] });
    driver = new BrowserPilotDriver();
    await driver.connect({
      mode: "attach",
      browserURL: process.env.FLIGHTPLAN_BROWSER_URL || `127.0.0.1:${chrome?.port}`,
    });
  }, 30_000);

  afterAll(async () => {
    try {
      await driver?.teardown();
    } finally {
      await chrome?.kill();
      await server?.stop(true);
    }
  });

  integrationTest("a presentational row keeps identifiers local", async () => {
    const active = driver!;
    await active.goto(`http://127.0.0.1:${server!.port}/presentation-table`, {
      waitForNavigation: false,
    });
    const click = (id: string) =>
      resolveStep(
        { id: "act", do: "click", effect: "at_most_once", target: `the Delete button for ${id}` },
        { driver: active },
      );
    expect((await click("D1235")).execution).toMatchObject({
      ok: false,
      dispatchState: "not_dispatched",
    });
    expect(await active.evaluateExpression("document.querySelector('#ledger').textContent")).toBe(
      "",
    );
    expect((await click("D1236")).execution.ok).toBe(true);
    expect(await active.evaluateExpression("document.querySelector('#ledger').textContent")).toBe(
      "D1236",
    );
  });

  integrationTest(
    "clicks a CSS-resolved button and observes its DOM side effect",
    async () => {
      const active = driver!;
      await active.goto(`http://127.0.0.1:${server!.port}/async`);

      const result = await active.batch(
        [{ action: "click", selector: "[data-testid='async-load']", waitForNavigation: false }],
        { timeout: 5_000 },
      );
      expect(result.steps[0]?.success).toBe(true);
      expect((await active.elementState("[data-testid='result']")).text).toBe("clicked");
    },
    30_000,
  );

  for (const selector of [undefined, 'role:button:"Save"', 'text:"Save"'] as const) {
    integrationTest(
      `U5 refuses a substring successor with ${selector ?? "an L1 name"}`,
      async () => {
        const active = driver!;
        const url = `http://127.0.0.1:${server!.port}/save-controls`;
        const step = {
          id: "save",
          do: "click",
          target: "the Save button",
          effect: "at_most_once",
        } as const;
        const locked: CachedRecipe | undefined = selector
          ? {
              selector,
              target: step.target,
              match: { url_glob: url, sig: "old signature" },
              strategy: selector.startsWith("role:") ? "role_name" : "scoped_text",
            }
          : undefined;
        const lock = locked ? { lookup: async () => locked } : undefined;
        await active.goto(url, { waitForNavigation: false });
        const control = await resolveStep(step, { driver: active, ...(lock ? { lock } : {}) });
        expect(control.execution.ok).toBe(true);
        expect(control.execution.selectorUsed).toMatch(/^ref:e\d+$/);
        expect((await active.elementState("#ledger")).text).toBe("saved");
        expect(control.execution.tier).toBe(locked ? "L0" : "L1");

        await active.goto(url, { waitForNavigation: false });
        let batches = 0;
        const batch = active.batch.bind(active);
        active.batch = (steps, options) => {
          batches++;
          return batch(steps, options);
        };
        try {
          const result = await resolveStep(step, {
            driver: active,
            lock,
            beforeInput: async () => {
              await active.evaluateExpression(`
              document.querySelector('#save').remove();
              const successor = document.createElement('button');
              successor.textContent = 'Save and send';
              successor.onclick = () => { document.querySelector('#ledger').textContent = 'sent'; };
              document.body.append(successor);
            `);
            },
          });
          expect(result.execution.dispatchState).toBe("not_dispatched");
          expect((await active.elementState("#ledger")).text).toBe("");
          expect(batches).toBe(0);
        } finally {
          active.batch = batch;
        }
      },
      30_000,
    );
  }

  integrationTest("U5 sends an authored substring selector unchanged", async () => {
    const active = driver!;
    const url = `http://127.0.0.1:${server!.port}/save-controls`;
    await active.goto(url, { waitForNavigation: false });
    await active.evaluateExpression(
      "document.querySelector('#save').textContent = 'Save and send'",
    );
    const selector = "role:button:Save";
    const result = await resolveStep(
      { id: "save", do: "click", target: selector },
      { driver: active },
    );
    expect(result.execution).toMatchObject({ ok: true, selectorUsed: selector });
    expect((await active.elementState("#ledger")).text).toBe("saved");
  });

  async function enterFrame() {
    const active = driver!;
    await active.goto(`http://127.0.0.1:${server!.port}/frame-host`, { waitForNavigation: false });
    expect(await active.switchToFrame("#frame")).toBe(true);
    return active;
  }

  integrationTest("captures the main signature and retains the selected frame", async () => {
    const active = driver!;
    await active.goto(`http://127.0.0.1:${server!.port}/frame-host`, { waitForNavigation: false });
    const mainText = await active.captureStateSignature();
    const structure = { mode: "structure" as const, maskSelectors: ["heading/Committed"] };
    const snapshot = await active.snapshot({ scope: "main" });
    const mainStructure = await active.captureStateSignature(structure);
    expect(mainText).toContain("/frame-host|");
    expect(mainStructure).toStartWith("/frame-host|");
    expect(await active.switchToFrame("#frame")).toBe(true);

    expect(await active.captureStateSignature(structure)).toBe(mainStructure);
    expect(await active.captureStateSignature({ ...structure, snapshot })).toBe(mainStructure);
    expect(await active.captureStateSignature()).toBe(mainText);
    expect((await active.elementState("css:h1")).text).toBe("Child Committed");
  });

  integrationTest("evaluates assertions inside the selected iframe", async () => {
    const active = await enterFrame();
    const context = {
      driver: active,
      defaultTimeoutMs: 0,
      mode: "eager",
      failOnAssertion: true,
    } as const;
    const parentText = await runAssertion(
      { type: "text", text: "(?<!Child )\\bCommitted\\b", match: "regex" },
      context,
    );
    const parentHeading = await runAssertion(
      { type: "visible", selector: "role:heading:Committed" },
      context,
    );
    const childHeading = await runAssertion(
      { type: "visible", selector: "role:heading:Child Committed" },
      context,
    );
    expect(parentText.pass).toBe(false);
    expect(parentHeading.pass).toBe(false);
    expect(childHeading.pass).toBe(true);
    expect(
      (
        await runAssertion(
          { type: "text", selector: "css:h1", text: "Child Committed", match: "exact" },
          context,
        )
      ).pass,
    ).toBe(true);

    const beforeState = { text: (await active.snapshot()).text, url: await active.currentUrl() };
    for (const kind of ["text_changed", "url_changed"] as const) {
      expect(
        (await runAssertion({ type: "transition", kind }, { ...context, beforeState })).pass,
      ).toBe(false);
    }
  });

  integrationTest(
    "an abandoned snapshot keeps input behind frame restoration",
    async () => {
      const active = await enterFrame();
      const page = (await active.page()) as Page;
      const original = page.snapshot.bind(page);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      page.snapshot = async () => {
        started.resolve();
        await release.promise;
        throw new Error("snapshot read failed");
      };
      try {
        const snapshot = active.snapshot({ attributes: true }).catch((error: unknown) => error);
        await started.promise;
        // The caller left the read in flight, as an assertion can do when its deadline expires.
        const click = active.click("#save", { waitForNavigation: false });
        await Bun.sleep(100);
        release.resolve();
        expect(await snapshot).toMatchObject({ message: "snapshot read failed" });
        expect(await click).toBe(true);
        const currentText = (await active.elementState("#save")).text;
        await active.switchToMain();
        expect((await active.elementState("#save")).text).toBe("Save");
        expect(currentText).toBe("Child clicked");
      } finally {
        release.resolve();
        page.snapshot = original;
      }
    },
    15_000,
  );

  integrationTest(
    "continues a wizard after the same iframe navigates",
    async () => {
      const active = await enterFrame();
      expect(await active.click("#next", { waitForNavigation: false })).toBe(true);
      const ready = await runAssertion(
        { type: "text", text: "Step two", selector: "css:h1" },
        {
          driver: active,
          defaultTimeoutMs: 2000,
          mode: "eager",
          failOnAssertion: true,
        },
      );
      expect(ready.pass).toBe(true);
      expect(await active.click("#save", { waitForNavigation: false })).toBe(true);
      expect((await active.elementState("#save")).text).toBe("Finished");
      await active.switchToMain();
      expect((await active.elementState("#save")).text).toBe("Save");
    },
    15_000,
  );

  integrationTest(
    "a replaced iframe cannot receive the next write",
    async () => {
      const active = await enterFrame();
      const page = (await active.page()) as Page;
      const original = page.snapshot.bind(page);
      page.snapshot = async (...args) => {
        await page.evaluate(`new Promise(resolve => {
        const replacement = document.createElement('iframe');
        replacement.id = 'frame';
        replacement.src = '/frame-next';
        replacement.onload = () => resolve(true);
        document.querySelector('#frame').replaceWith(replacement);
      })`);
        return original(...args);
      };
      const read = await active.snapshot({ attributes: true }).catch((error: unknown) => error);
      page.snapshot = original;
      const action = await active.batch([
        { action: "click", selector: "#save", waitForNavigation: false },
      ]);

      // Inspect both possible receivers after an explicit switch to clear the failed selection.
      await active.switchToMain();
      expect((await active.elementState("#save")).text).toBe("Save");
      expect(await active.switchToFrame("#frame")).toBe(true);
      expect((await active.elementState("#save")).text).toBe("Save");
      expect(read).toMatchObject({ dispatchState: "not_dispatched" });
      expect(action).toMatchObject({
        success: false,
        steps: [{ dispatchState: "not_dispatched", attempts: 0 }],
      });
    },
    15_000,
  );
});
