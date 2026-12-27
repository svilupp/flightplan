// Flightplan — the single ladder dispatch owner.
//
// Resolution code may inspect snapshots, rank candidates, and apply policy. It must not call the
// browser until that work is complete. Every ladder action funnels through this helper so a tier
// cannot accidentally re-dispatch after an uncertain result.

import { normalizeBatchResult } from "../driver/dispatch-metadata.ts";
import type { BatchOptions, BatchResult, BatchStep, StepResult } from "../driver/index.ts";
import type { ActionReceipt, DispatchState, RetryDecisionReason } from "../driver/types.ts";
import type { ResolveContext } from "./types.ts";

export interface DispatchPolicy {
  allowed: boolean;
  reason?: string;
}

export interface DispatchResult {
  result?: BatchResult;
  stepResult?: StepResult;
  dispatchState: DispatchState;
  retrySafe: boolean;
  attempts: number;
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
    const step = steps[0];
    const selectors = typeof step.selector === "string" ? [step.selector] : (step.selector ?? []);
    const refs = selectors.filter((selector) => selector.startsWith("ref:"));
    const original = refs.length ? driver.exportRefMap() : undefined;
    await beforeInput();
    if (original) {
      // A snapshot can renumber a ref. Keep its backend identity across the observation.
      const current = driver.exportRefMap();
      const refByNode = new Map(Object.entries(current).map(([ref, node]) => [node, ref]));
      const remapped: string[] = [];
      for (const selector of selectors) {
        const ref = selector.slice(4);
        if (!selector.startsWith("ref:") || original[ref] === current[ref]) {
          remapped.push(selector);
          continue;
        }
        const node = original[ref];
        const updated = node === undefined ? undefined : refByNode.get(node);
        if (!updated) return veto("approved element changed during pre-input observation");
        remapped.push(`ref:${updated}`);
      }
      steps = [{ ...step, selector: remapped }];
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
  return {
    result,
    stepResult,
    dispatchState,
    retrySafe,
    attempts,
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

function veto(retryReason: string): DispatchResult {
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
    retryDecisionReason: "retry_unsafe",
    retryReason,
    receipt,
  };
}

/** Whether a result crossed the effect boundary and must not be replayed automatically. */
export function mayHaveDispatched(state: DispatchState | undefined): boolean {
  return state === "dispatched" || state === "uncertain";
}
