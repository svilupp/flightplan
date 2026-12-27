// Deterministic recovery after a known pre-input failure.
import { DEFAULT_TIMEOUTS } from "../config/resolve.ts";
import { normalizeTarget } from "../flow/normalize-target.ts";
import type { Step } from "../flow/types.ts";
import { mayHaveDispatched } from "./dispatch.ts";
import { actionVerbForStep, type L1Options, resolveL1 } from "./l1.ts";
import { resolveSelectorToElement } from "./revalidate.ts";
import { matchTarget, targetSnapshotOptions } from "./target-matcher.ts";
import type { ResolutionAttempt, ResolveContext, StepExecution } from "./types.ts";

/** The three repairable L1 failure classes. */
export type RepairKind = "covered" | "disabled" | "missing";

/** Tunables for auto-repair. All defaulted; the orchestrator threads these from its options. */
export interface RepairOptions {
  /** Max total repair iterations (covered/disabled/missing) before escalating. Default 2. */
  maxAttempts?: number;
  /** Delay between `disabled` poll ticks, in ms. Default 250. */
  pollIntervalMs?: number;
  /** Max `disabled` poll ticks before giving up. Default 8. */
  pollMaxTicks?: number;
  /** Settle delay before a `missing` re-resolve, in ms. Default 150. */
  settleMs?: number;
}

/**
 * The outcome of an auto-repair attempt.
 *  - `execution` — the latest `StepExecution` (the repaired-and-retried L1 result, or the original
 *                  `l1Exec` when nothing was repairable). The orchestrator inspects this: if it
 *                  resolved (ok) or no longer escalates, return it; otherwise feed it to the AI climb.
 *  - `attempts`  — the `ResolutionAttempt[]` produced by the repair (one per retry, each carrying a
 *                  `repair:` note). Empty when no repair was attempted. The runner emits these as
 *                  `resolution_attempt` trace events for free.
 *  - `repaired`  — true iff a repair attempt made the step resolve (`execution.ok`).
 *  - `kind`      — the last repair class attempted (for observability), if any.
 */
export interface RepairResult {
  execution: StepExecution;
  attempts: ResolutionAttempt[];
  repaired: boolean;
  kind?: RepairKind;
}

const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_POLL_MAX_TICKS = 8;
const DEFAULT_SETTLE_MS = 150;

/** A real `setTimeout`-based sleep, used when `ctx.sleep` is not injected (no runner change needed). */
function realSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Map a StepResult `failureReason` onto the repair class that handles it. Anything outside the
 * three repairable classes returns `undefined` → no repair, escalate as today. `detached`/`replaced`
 * are treated as `missing` (the element went away → settle + re-resolve).
 */
export function mapFailureReason(
  failureReason: StepExecution["failureReason"],
): RepairKind | undefined {
  switch (failureReason) {
    case "covered":
      return "covered";
    case "disabled":
      return "disabled";
    case "missing":
    case "detached":
    case "replaced":
      return "missing";
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Per-kind repair actions
// ---------------------------------------------------------------------------

/** Wait on the target already approved for input. A persistent cover ends the step. */
export async function waitForCover(
  step: Step,
  initial: StepExecution,
  ctx: ResolveContext,
  retry: ((deadline: number) => Promise<StepExecution>) | undefined,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
): Promise<RepairResult> {
  const now = ctx.now ?? Date.now;
  const sleep = ctx.sleep ?? realSleep;
  const timeout = step.timeout_ms ?? ctx.actionTimeoutMs ?? DEFAULT_TIMEOUTS.action_ms;
  const deadline = initial.actionDeadline ?? now() + timeout;
  const interval = Math.max(1, Math.min(pollIntervalMs, Math.floor(timeout / 4)));
  let remaining = deadline - now();
  let cover = initial.coveringElement;
  const attempts: ResolutionAttempt[] = [];

  while (retry && remaining > 0) {
    const start = now();
    const pause = Math.min(interval, remaining);
    await sleep(pause);
    remaining = Math.min(remaining - pause, deadline - now());
    if (remaining <= 0) break;
    const result = await retry(deadline);
    attempts.push(repairAttempt(result, now() - start, "repair:covered: wait and re-resolve"));
    if (result.ok || mayHaveDispatched(result.dispatchState)) {
      return { execution: result, attempts, repaired: result.ok, kind: "covered" };
    }
    cover = result.coveringElement ?? cover;
    remaining = Math.min(remaining, deadline - now());
  }

  const label = cover?.id ? `#${cover.id}` : cover?.className || cover?.tag || "another element";
  return {
    execution: {
      ...initial,
      escalate: false,
      dispatchState: "not_dispatched",
      error: `Target is covered by ${label}. Add an explicit dismiss step if the cover requires input.`,
    },
    attempts,
    repaired: false,
    kind: "covered",
  };
}

function repairAttempt(result: StepExecution, durationMs: number, note: string): ResolutionAttempt {
  return {
    tier: result.tier,
    ok: result.ok,
    escalated: result.escalate,
    note,
    durationMs,
    ...(result.selectorUsed !== undefined ? { selectorUsed: result.selectorUsed } : {}),
    ...(result.strategy !== undefined ? { strategy: result.strategy } : {}),
    ...(result.failureReason !== undefined ? { failureReason: result.failureReason } : {}),
    ...(result.dispatchState !== undefined ? { dispatchState: result.dispatchState } : {}),
  };
}

/** Poll the approved control; a candidate from the model packet cannot drive a repair. */
async function pollUntilEnabled(
  step: Step,
  exec: StepExecution,
  ctx: ResolveContext,
  sleep: (ms: number) => Promise<void>,
  pollIntervalMs: number,
  pollMaxTicks: number,
): Promise<{ enabled: boolean; ticks: number }> {
  const approved = exec.approvedTarget;
  const action = actionVerbForStep(step);
  if (!approved || !action) return { enabled: false, ticks: 0 };
  const { selectors, nl } = normalizeTarget("target" in step ? step.target : undefined);
  const authored = selectors.includes(approved.selector);
  for (let tick = 1; tick <= pollMaxTicks; tick++) {
    await sleep(pollIntervalMs);
    const snapshot = await ctx.driver.snapshot(targetSnapshotOptions(nl));
    const { matches } = matchTarget(nl, action, snapshot);
    const element = authored
      ? resolveSelectorToElement(approved.selector, snapshot.interactiveElements)
      : matches.length === 1
        ? matches[0]
        : undefined;
    if (element && !element.disabled) return { enabled: true, ticks: tick };
    if (!element && authored && ctx.driver.elementState) {
      const state = await ctx.driver.elementState(approved.selector);
      if (state.count === 1 && state.disabled === false) return { enabled: true, ticks: tick };
    }
  }
  return { enabled: false, ticks: pollMaxTicks };
}

/**
 * Attempt a bounded auto-repair on a failed L1 execution, re-running L1 after each repair action.
 *
 * Loops up to `maxAttempts` times. Each iteration: classify the current `failureReason`
 * (`mapFailureReason`); if unrepairable, stop and escalate. Otherwise perform the class's repair
 * action, re-run L1, and record a `ResolutionAttempt` carrying a `repair:` note. Stops early when
 * L1 resolves (or returns a terminal non-escalating result), or when a `disabled` poll exhausts
 * without the element ever enabling (re-polling a never-enabling element is pointless).
 *
 * Returns the latest execution + the repair attempts. NEVER makes a model call; NEVER touches the
 * model budget; ALL waits go through `ctx.sleep` (injectable).
 */
export async function attemptRepair(
  step: Step,
  l1Exec: StepExecution,
  ctx: ResolveContext,
  l1Opts: L1Options = {},
  opts: RepairOptions = {},
): Promise<RepairResult> {
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const pollMaxTicks = opts.pollMaxTicks ?? DEFAULT_POLL_MAX_TICKS;
  const settleMs = opts.settleMs ?? DEFAULT_SETTLE_MS;
  const now = ctx.now ?? Date.now;
  const sleep = ctx.sleep ?? realSleep;

  const attempts: ResolutionAttempt[] = [];
  let current = l1Exec;
  let lastKind: RepairKind | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const kind = mapFailureReason(current.failureReason);
    if (!kind) break; // unrepairable failure (or a clean escalation) → escalate as today.
    lastKind = kind;

    const t0 = now();
    let note: string;
    let stop = false; // after this retry, stop attempting further repair (exhausted recovery).

    const target = current.approvedTarget;
    if (kind === "covered") {
      const result = await waitForCover(
        step,
        current,
        ctx,
        target
          ? (deadline) => resolveL1(step, ctx, l1Opts, undefined, undefined, { target, deadline })
          : undefined,
        pollIntervalMs,
      );
      return { ...result, attempts: [...attempts, ...result.attempts] };
    }
    if (kind === "disabled") {
      const poll = await pollUntilEnabled(step, current, ctx, sleep, pollIntervalMs, pollMaxTicks);
      note = `repair:disabled→poll(${poll.ticks} tick${poll.ticks === 1 ? "" : "s"}, enabled=${poll.enabled}); retry`;
      if (!poll.enabled) stop = true; // never enabled within the bound → don't re-poll.
    } else {
      await sleep(settleMs);
      note = `repair:missing→settle(${settleMs}ms)+re-snapshot; retry`;
    }

    const retried = await resolveL1(
      step,
      ctx,
      l1Opts,
      undefined,
      undefined,
      target ? { target } : undefined,
    );
    attempts.push(repairAttempt(retried, now() - t0, note));

    current = retried;
    if (retried.ok || !retried.escalate) break; // resolved (or terminal) → stop repairing.
    if (stop) break;
  }

  return {
    execution: current,
    attempts,
    repaired: attempts.length > 0 && current.ok,
    ...(lastKind !== undefined ? { kind: lastKind } : {}),
  };
}
