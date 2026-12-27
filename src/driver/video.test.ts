// Flightplan — Phase 5 Unit F: opt-in video / frame capture at the driver boundary.
//
// Offline: the run-directory path and the unconnected driver's fail-safe results.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { resolveRunDir } from "../artifacts/run-dir.ts";
import { BrowserPilotDriver } from "./browser-pilot-driver.ts";

describe("run-dir video artifact path (Unit F)", () => {
  test("resolveRunDir exposes <dir>/video.webm", () => {
    const rd = resolveRunDir({ baseDir: "/tmp/fp-video-test", runId: "vid-1" });
    expect(rd.videoWebm).toBe(join(rd.dir, "video.webm"));
    expect(rd.videoWebm).toBe(join(rd.baseDir, "vid-1", "video.webm"));
  });
});

describe("BrowserPilotDriver video capability (offline, no Chrome)", () => {
  test("implements the optional record methods and degrades gracefully when not connected", async () => {
    const d = new BrowserPilotDriver();
    expect(typeof d.startRecording).toBe("function");
    expect(typeof d.stopRecording).toBe("function");
    expect(typeof d.saveScreenshot).toBe("function");

    // No connect() → no page. None of these throw; saveScreenshot/stopRecording return null
    // (fail-safe). startRecording just stores intent (engages on the next batch, post-connect).
    await d.startRecording({ dir: "/tmp/fp-video-test/never-written" });
    expect(await d.saveScreenshot("/tmp/fp-video-test/never-written/step-0.png")).toBeNull();
    expect(await d.stopRecording()).toBeNull();
  });
});
