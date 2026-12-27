import type { FrameTree } from "browser-pilot/cdp";
import type { Page } from "browser-pilot/core";
import { readFrameSnapshot } from "./frame-snapshot.ts";
import { snapshotConflict } from "./snapshot-retry.ts";

interface FrameSelection {
  selector: string | string[];
  label: string;
  id: string;
  sameSession: boolean;
}

export class FrameContextError extends Error {
  readonly dispatchState = "not_dispatched";

  constructor(label: string, cause?: unknown) {
    super(
      `Could not restore the selected frame ${JSON.stringify(label)}. Switch to the main page before selecting a frame again.`,
      { cause },
    );
    this.name = "FrameContextError";
  }
}

function containsFrame(tree: FrameTree, id: string): boolean {
  return (
    tree.frame.id === id || (tree.childFrames?.some((child) => containsFrame(child, id)) ?? false)
  );
}

function frameIdentity(page: Page): { frameId?: string; sessionId?: string } | undefined {
  // BP 0.11's public getCurrentFrame() only returns the selector. Its network observer
  // has the CDP ID of the actual selected context, including when a fallback selector matched.
  const read: unknown = Reflect.get(page, "networkFrame");
  if (typeof read !== "function") return undefined;
  const identity: unknown = Reflect.apply(read, page, []);
  if (!identity || typeof identity !== "object") return undefined;
  return {
    frameId:
      "frameId" in identity && typeof identity.frameId === "string" ? identity.frameId : undefined,
    sessionId:
      "sessionId" in identity && typeof identity.sessionId === "string"
        ? identity.sessionId
        : undefined,
  };
}

/** The frame selected by the flow, including while Browser Pilot is temporarily in main. */
export class FrameContext {
  private path: FrameSelection[] = [];
  private generation: number | undefined;
  private failure: FrameContextError | undefined;

  constructor(
    private readonly page: Page,
    private readonly timeoutMs: number,
  ) {}

  get selector(): string | null {
    return this.path.at(-1)?.label ?? this.page.getCurrentFrame?.() ?? null;
  }

  get id(): string | undefined {
    return this.path.at(-1)?.id;
  }

  private remember(selector: string | string[], label: string): void {
    const identity = frameIdentity(this.page);
    if (!identity?.frameId) this.fail(label);
    this.path = [
      ...this.path,
      {
        selector,
        label,
        id: identity.frameId,
        sameSession: identity.sessionId === this.page.cdpClient.sessionId,
      },
    ];
    this.generation = this.page.documentGeneration;
  }

  private trackExistingSelection(): void {
    if (this.failure) throw this.failure;
    const selected = this.selector;
    if (!this.path.length && selected !== null) this.remember(selected, selected);
  }

  async enter(selector: string | string[]): Promise<boolean> {
    await this.ensureSelected();
    const entered = await this.page.switchToFrame(selector, { optional: true });
    if (entered) this.remember(selector, this.page.getCurrentFrame() ?? String(selector));
    return entered;
  }

  async leave(): Promise<void> {
    try {
      await this.page.switchToMain();
    } catch (error) {
      this.fail(this.selector ?? "main", error);
    }
    this.reset();
  }

  reset(): void {
    this.path = [];
    this.generation = undefined;
    this.failure = undefined;
  }

  async ensureSelected(): Promise<void> {
    this.trackExistingSelection();
    const frame = this.path.at(-1);
    if (
      frame &&
      (this.generation !== this.page.documentGeneration ||
        frameIdentity(this.page)?.frameId !== frame.id)
    )
      await this.restore(this.path);
  }

  async snapshot(roles?: string[]) {
    const id = this.id;
    if (!id) throw new Error("No verified iframe selected for the snapshot");
    return this.read(() => readFrameSnapshot(this.page, id, roles));
  }

  /** A navigation can invalidate an in-flight read before it observes the selected document. */
  async read<T>(work: () => Promise<T>): Promise<T> {
    if (!this.id) return work();
    const generation = this.page.documentGeneration;
    let result: T;
    try {
      result = await work();
    } catch (error) {
      if (
        error instanceof Error &&
        "capability" in error &&
        error.capability === "FRAME_CONTEXT_MISMATCH"
      )
        throw snapshotConflict();
      if (this.page.documentGeneration !== generation) throw snapshotConflict();
      throw error;
    }
    if (this.page.documentGeneration !== generation) throw snapshotConflict();
    return result;
  }

  async inMain<T>(work: () => Promise<T>): Promise<T> {
    this.trackExistingSelection();
    if (!this.path.length) return work();
    const previous = this.path;
    try {
      await this.page.switchToMain();
      return await work();
    } finally {
      await this.restore(previous, this.page.getCurrentFrame() === null);
    }
  }

  async inChild<T>(selector: string, work: () => Promise<T>): Promise<T | undefined> {
    const previous = this.path;
    if (!(await this.enter(selector))) return undefined;
    try {
      return await work();
    } finally {
      await this.restoreAfterEval(previous);
    }
  }

  private async restoreAfterEval(path: FrameSelection[]): Promise<void> {
    try {
      if (path.length) await this.restore(path);
      else await this.leave();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw Object.assign(new Error(message, { cause: error }), { dispatchState: "uncertain" });
    }
  }

  private async restore(path: FrameSelection[], alreadyInMain = false): Promise<void> {
    const selected = path.at(-1)!;
    try {
      if (!alreadyInMain) await this.page.switchToMain();
      if (selected.sameSession) {
        const { frameTree } = await this.page.cdpClient.send<{ frameTree: FrameTree }>(
          "Page.getFrameTree",
        );
        if (!containsFrame(frameTree, selected.id)) this.fail(selected.label);
      }
      for (const frame of path) {
        // Both switches invalidate Browser Pilot's refs. A selector can now match a
        // replacement iframe, so verify what was actually selected before letting input through.
        const entered = await this.page.switchToFrame(frame.selector, {
          optional: true,
          timeout: this.timeoutMs,
        });
        if (!entered || frameIdentity(this.page)?.frameId !== frame.id) this.fail(frame.label);
      }
      this.path = path;
      this.generation = this.page.documentGeneration;
    } catch (error) {
      this.fail(selected.label, error);
    }
  }

  private fail(label: string, cause?: unknown): never {
    this.failure ??= new FrameContextError(label, cause);
    throw this.failure;
  }
}
