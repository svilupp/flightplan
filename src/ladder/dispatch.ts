// Flightplan — the single ladder dispatch owner.
//
// Resolution code may inspect snapshots, rank candidates, and apply policy. It must not call the
// browser until that work is complete. Every ladder action funnels through this helper so a tier
// cannot accidentally re-dispatch after an uncertain result.

import { normalizeBatchResult } from "../driver/dispatch-metadata.ts";
import type {
  BatchOptions,
  BatchResult,
  BatchStep,
  InteractiveElement,
  PageSnapshot,
  SnapshotOpts,
  StepResult,
} from "../driver/index.ts";
import { isSnapshotConflict } from "../driver/snapshot-retry.ts";
import type {
  ActionReceipt,
  DispatchState,
  FailureReason,
  RetryDecisionReason,
} from "../driver/types.ts";
import type { ResolveContext } from "./types.ts";

export interface DispatchPolicy {
  allowed: boolean;
  reason?: string;
  approval?: {
    element: InteractiveElement;
    snapshotOptions: SnapshotOpts;
    matches: (snapshot: PageSnapshot, element: InteractiveElement) => boolean;
  };
}

export interface DispatchResult {
  result?: BatchResult;
  stepResult?: StepResult;
  dispatchState: DispatchState;
  retrySafe: boolean;
  attempts: number;
  failureReason?: FailureReason;
  retryDecisionReason?: RetryDecisionReason;
  retryReason?: string;
  receipt: ActionReceipt;
}

/**
 * Dispatch one already-resolved batch step, or return a pre-dispatch veto without touching the
 * driver. A batch with no step result is uncertain because the driver was called but could not
 * provide enough evidence to prove that no input reached the page.
 */
export async function dispatchResolved(
  { driver, beforeInput, now = Date.now }: Pick<ResolveContext, "driver" | "beforeInput" | "now">,
  steps: [BatchStep],
  opts: BatchOptions | undefined,
  policy: DispatchPolicy = { allowed: true },
): Promise<DispatchResult> {
  if (!policy.allowed) {
    return veto(policy.reason ?? "dispatch vetoed before browser input");
  }

  if (beforeInput) {
    const start = now();
    const approval = policy.approval;
    const node = approval && driver.exportRefMap()[approval.element.ref];
    await beforeInput();
    if (approval) {
      const changed = "approved element changed during pre-input observation";
      const remaining = opts?.timeout === undefined ? undefined : opts.timeout - (now() - start);
      if (remaining !== undefined && remaining <= 0)
        return veto("action deadline expired before input");
      if (node === undefined || driver.currentFrame() !== null) return veto(changed, "missing");
      let snapshot: PageSnapshot;
      try {
        snapshot = await driver.snapshot({
          ...approval.snapshotOptions,
          scope: "current",
          ...(remaining !== undefined ? { retryTimeoutMs: remaining } : {}),
        });
      } catch (error) {
        if (!isSnapshotConflict(error)) throw error;
        return veto(changed, "missing");
      }
      const refs = driver.exportRefMap();
      const current = snapshot.interactiveElements.find((element) => refs[element.ref] === node);
      if (
        !current ||
        current.role !== approval.element.role ||
        current.name !== approval.element.name ||
        !approval.matches(snapshot, current)
      ) {
        return veto(changed, "missing");
      }
      steps = [{ ...steps[0], selector: [`ref:${current.ref}`] }];
    }
    if (opts?.timeout !== undefined) {
      const timeout = opts.timeout - (now() - start);
      if (timeout <= 0) return veto("action deadline expired before input");
      opts = { ...opts, timeout };
    }
  }

  const result = normalizeBatchResult(await driver.batch(steps, opts));
  const stepResult = result.steps[0];

  if (!stepResult) {
    const retryReason = "driver returned no step result after dispatch was attempted";
    const retryDecisionReason: RetryDecisionReason = "missing_retry_metadata";
    const receipt: ActionReceipt = {
      dispatchState: "uncertain",
      retrySafe: false,
      inputEventsSent: [],
      attempts: 1,
      retryDecisionReason,
      retryReason,
    };
    return {
      result,
      dispatchState: "uncertain",
      retrySafe: false,
      attempts: 1,
      retryDecisionReason,
      retryReason,
      receipt,
    };
  }

  const dispatchState =
    stepResult.dispatchState ?? (stepResult.success ? "dispatched" : "uncertain");
  const retrySafe = stepResult.retrySafe ?? false;
  const attempts = stepResult.attempts ?? 1;
  const retryDecisionReason = stepResult.retryDecisionReason;
  const retryReason = stepResult.retryReason ?? retryDecisionReason;
  const failureReason =
    stepResult.failureReason ??
    (policy.approval &&
    dispatchState === "not_dispatched" &&
    /\bref\b.*\bstale\b/i.test(stepResult.error ?? "")
      ? "missing"
      : undefined);
  return {
    result,
    stepResult,
    dispatchState,
    retrySafe,
    attempts,
    ...(failureReason !== undefined ? { failureReason } : {}),
    ...(retryDecisionReason !== undefined ? { retryDecisionReason } : {}),
    ...(retryReason !== undefined ? { retryReason } : {}),
    receipt: stepResult.receipt ?? {
      dispatchState,
      retrySafe,
      inputEventsSent: [],
      attempts,
      ...(retryDecisionReason !== undefined ? { retryDecisionReason } : {}),
      ...(retryReason !== undefined ? { retryReason } : {}),
    },
  };
}

function veto(retryReason: string, failureReason?: FailureReason): DispatchResult {
  const receipt: ActionReceipt = {
    dispatchState: "not_dispatched",
    retrySafe: true,
    inputEventsSent: [],
    attempts: 0,
    retryDecisionReason: "retry_unsafe",
    retryReason,
  };
  return {
    dispatchState: receipt.dispatchState,
    retrySafe: true,
    attempts: 0,
    ...(failureReason !== undefined ? { failureReason } : {}),
    retryDecisionReason: "retry_unsafe",
    retryReason,
    receipt,
  };
}

/** Whether a result crossed the effect boundary and must not be replayed automatically. */
export function mayHaveDispatched(state: DispatchState | undefined): boolean {
  return state === "dispatched" || state === "uncertain";
}
