// Resolve authored selectors or a literal target name against one enriched snapshot.
// Native candidate ranking supplies context for the AI ladder. It does not authorize input.
// Record durable selectors that identified the acted-on element before dispatch.

import { DEFAULT_TIMEOUTS } from "../config/resolve.ts";
import type {
  BatchStep,
  Driver,
  InteractiveElement,
  PageSnapshot,
  StepResult,
} from "../driver/index.ts";
import { selectorUsedToStrategy } from "../driver/index.ts";
import { normalizeTarget } from "../flow/normalize-target.ts";
import type { Step } from "../flow/types.ts";
import { dispatchResolved } from "./dispatch.ts";
import { buildHandoff } from "./fuzzy.ts";
import { capturePageSignature } from "./page-signature.ts";
import { resolveSelectorToElement, snapshotMatchCount } from "./revalidate.ts";
import {
  buildHintCandidates,
  buildStrategyArray,
  confirmedSelectors,
  durableSelectorForElement,
  strategyForElement,
} from "./strategy-array.ts";
import { matchTarget, targetSnapshotOptions } from "./target-matcher.ts";
import type {
  BatchActionVerb,
  RankedCandidate,
  ResolveContext,
  StepExecution,
  StrategyCandidate,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Step → action verb
// ---------------------------------------------------------------------------

/**
 * Map a flow `Step.do` onto the batch action verb L1 drives. Only TARGETED steps reach L1
 * (`click`/`fill`/`select`/`ai_pick`); `goto`/`wait`/`press`/`assert` are not target-resolution
 * steps. `ai_pick` is treated as a `click` target for L1 (Phase 4 owns the real ai_pick flow).
 */
export function actionVerbForStep(step: Step): BatchActionVerb | undefined {
  switch (step.do) {
    case "click":
      return "click";
    case "fill":
      return "fill";
    case "select":
      return "select";
    case "ai_pick":
      return "click";
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Building the batch step
// ---------------------------------------------------------------------------

/**
 * Build the single browser-pilot `BatchStep` for the action, given the ordered selector array.
 * Carries the fill/select value where relevant. Navigation settling is the driver's default for
 * navigating verbs (PLAN.md §3), so we don't set `waitForNavigation` here. Exported so L0
 * (cache replay) builds the identical batch step it would for L1.
 */
export function buildBatchStep(
  step: Step,
  action: BatchActionVerb,
  selectors: string[],
): BatchStep {
  const normalizedTarget = "target" in step ? normalizeTarget(step.target) : undefined;
  const anchor = "anchor" in step && step.anchor ? step.anchor : normalizedTarget?.nl;
  const base: BatchStep = {
    action,
    selector: selectors,
    ...(step.effect !== undefined ? { effect: step.effect } : {}),
    ...(anchor !== undefined ? { anchor } : {}),
  };
  if ((step.do === "fill" || step.do === "select") && "value" in step) {
    if (step.do === "fill") {
      return { ...base, value: step.value, verify: batchFillVerify(step.verify) };
    }
    return { ...base, value: step.value };
  }
  return base;
}

/** Map the flow step's `verify` mode to browser-pilot's native batch `Step.verify` (requires
 * browser-pilot >= 0.2.1). Default/undefined and `"normalized"` both tolerate auto-formatting
 * (NFKC + whitespace-collapse); `"off"` disables verification; `"exact"` keeps the strict
 * `!==` compare. */
export function batchFillVerify(
  mode: "exact" | "normalized" | "off" | undefined,
): boolean | "exact" | "normalized" {
  if (mode === "off") return false;
  if (mode === "exact") return "exact";
  return "normalized";
}

// ---------------------------------------------------------------------------
// Iframe mis-resolution guard (failure-path only)
// ---------------------------------------------------------------------------

/**
 * Detect an author hint that exists ONLY inside a same-origin iframe the AX snapshot does not
 * pierce. browser-pilot snapshots never descend into iframes, so a testid/attribute hint whose true
 * match lives in an iframe `contentDocument` matches NOTHING in the snapshot; L1 would then fall
 * through to a weaker (name/NL) candidate and silently resolve a LOOK-ALIKE parent element, clicking
 * it and reporting ok:true (a false positive that only trips a later assert).
 *
 * This is strictly off the happy path: it feature-detects `driver.locateSelectorFrame` (absent →
 * returns `undefined`, no behaviour change) and probes ONLY a PLAIN CSS/attribute hint (leading
 * `[`; `ref:`/`role:`/`text:` are not iframe-scoped) that matched ZERO snapshot elements. It returns
 * the first such hint the driver reports as iframe-bound, or `undefined`.
 */
async function detectIframeOnlyHint(
  hints: readonly string[],
  elements: InteractiveElement[],
  driver: Driver,
): Promise<string | undefined> {
  if (typeof driver.locateSelectorFrame !== "function") return undefined;
  for (const hint of hints) {
    const sel = hint.trim();
    // Only plain CSS/attribute selectors are iframe-scoped by locateSelectorFrame.
    if (!sel.startsWith("[")) continue;
    // Probe ONLY a hint that matched NOTHING in the snapshot (count 0). Unparseable compound CSS
    // (count undefined) is left alone — we cannot prove it absent from the AX snapshot.
    if (snapshotMatchCount(sel, elements) !== 0) continue;
    if ((await driver.locateSelectorFrame(sel)) === "iframe") return sel;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Reading the result
// ---------------------------------------------------------------------------

/**
 * Given the batch's first StepResult and the ordered candidate list we sent, derive the learned
 * strategy + a DURABLE selector (never `ref:eN`).
 *
 *  - If `selectorUsed` is a durable selector → strategy = `selectorUsedToStrategy(selectorUsed)`
 *    and durableSelector = `selectorUsed`.
 *  - If `selectorUsed` is a `ref:eN` (or absent) → strategy is re-derived from the matched
 *    element and durableSelector is RE-DERIVED via `durableSelectorForElement` (this is the
 *    "bp returned only a ref → re-resolve a stable selector" path the lock relies on).
 */
function learnFromResult(
  result: StepResult,
  candidates: StrategyCandidate[],
  matchedElement: InteractiveElement | undefined,
): {
  selectorUsed?: string;
  strategy: ReturnType<typeof selectorUsedToStrategy>;
  durableSelector?: string;
} {
  const selectorUsed = result.selectorUsed;

  if (selectorUsed) {
    const mapped = selectorUsedToStrategy(selectorUsed);
    if (mapped !== null) {
      // A durable selector won outright.
      return { selectorUsed, strategy: mapped, durableSelector: selectorUsed };
    }
    // selectorUsed was a ref → not persistable. Re-derive from the matched element, or from the
    // strategy-array entry that carried the ref.
    const refEntry = candidates.find((c) => c.selector === selectorUsed);
    const el = matchedElement ?? refEntry?.element;
    if (el) {
      return {
        selectorUsed,
        strategy: strategyForElement(el),
        durableSelector: durableSelectorForElement(el),
      };
    }
    // No element to re-derive from: report the ref was used but no durable selector.
    return { selectorUsed, strategy: null, durableSelector: undefined };
  }

  // No selectorUsed reported. Fall back to the first durable candidate we sent (best effort).
  const firstDurable = candidates.find((c) => !c.selector.startsWith("ref:"));
  if (firstDurable) {
    return { strategy: firstDurable.strategy, durableSelector: firstDurable.selector };
  }
  if (matchedElement) {
    return {
      strategy: strategyForElement(matchedElement),
      durableSelector: durableSelectorForElement(matchedElement),
    };
  }
  return { strategy: null, durableSelector: undefined };
}

// ---------------------------------------------------------------------------
// Winner correlation (for the ambiguity veto)
// ---------------------------------------------------------------------------

/** Find an author hint that is provably unique without dispatching it. */
async function uniqueAuthorHint(
  hints: readonly StrategyCandidate[],
  elements: InteractiveElement[],
  driver: Driver,
): Promise<StrategyCandidate | undefined> {
  for (const hint of hints) {
    const element = resolveSelectorToElement(hint.selector, elements);
    if (element) return { ...hint, element };
    const count = snapshotMatchCount(hint.selector, elements);
    if (count === 1) return hint;
    // CSS/compound selectors are not identity-parseable in the AX snapshot. When the optional
    // live-DOM probe exists, a count of exactly one is enough to prove the author hint is unique.
    if (driver.elementState) {
      try {
        const state = await driver.elementState(hint.selector);
        if (state.count === 1) return hint;
      } catch {
        // A failed probe is not evidence of uniqueness; keep the ambiguity veto closed.
      }
    }
  }
  return undefined;
}

function dispatchMetadataFields(result: Awaited<ReturnType<typeof dispatchResolved>>): {
  dispatchState: NonNullable<StepExecution["dispatchState"]>;
  retrySafe: boolean;
  attempts: number;
  retryDecisionReason?: string;
  retryReason?: string;
  receipt: NonNullable<StepExecution["receipt"]>;
} {
  return {
    dispatchState: result.dispatchState,
    retrySafe: result.retrySafe,
    attempts: result.attempts,
    ...(result.retryDecisionReason !== undefined
      ? { retryDecisionReason: result.retryDecisionReason }
      : {}),
    ...(result.retryReason !== undefined ? { retryReason: result.retryReason } : {}),
    receipt: result.receipt,
  };
}

function stepMetadata(step: Step): Pick<StepExecution, "effect" | "anchor"> {
  const normalizedTarget = "target" in step ? normalizeTarget(step.target) : undefined;
  const anchor = "anchor" in step && step.anchor ? step.anchor : normalizedTarget?.nl;
  return {
    ...(step.effect !== undefined ? { effect: step.effect } : {}),
    ...(anchor !== undefined ? { anchor } : {}),
  };
}

// ---------------------------------------------------------------------------
// The L1 resolver
// ---------------------------------------------------------------------------

/** Tunables for L1 (defaults chosen conservatively; the orchestrator passes these through). */
export interface L1Options {
  /** @deprecated Deterministic targeting uses full names instead of fuzzy scores. */
  minScore?: number;
  /** @deprecated Deterministic targeting uses full names instead of fuzzy scores. */
  ambiguityGap?: number;
  /** @deprecated Deterministic targeting uses full names instead of fuzzy scores. */
  ambiguityFloor?: number;
}

async function resolveFrameTarget(
  step: Step,
  ctx: ResolveContext,
  action: BatchActionVerb,
  hints: string[],
): Promise<StepExecution> {
  // Browser Pilot refs belong to the main document. It resolves the authored selectors in
  // the selected frame, without importing the parent's candidates or lock strategies.
  const selectors = hints.filter((selector) => !selector.startsWith("ref:"));
  if (selectors.length === 0) {
    return {
      ok: false,
      tier: "L1",
      escalate: false,
      dispatchState: "not_dispatched",
      ...stepMetadata(step),
      error: `step ${step.id}: add an explicit selector for the target in the selected frame`,
    };
  }
  const dispatched = await dispatchResolved(ctx, [buildBatchStep(step, action, selectors)], {
    onFail: "stop",
    ...(step.timeout_ms !== undefined ? { timeout: step.timeout_ms } : {}),
  });
  const result = dispatched.stepResult;
  const ok =
    result?.success === true &&
    result.outcomeStatus !== "ambiguous" &&
    dispatched.dispatchState === "dispatched";
  return {
    ok,
    tier: "L1",
    escalate: false,
    ...stepMetadata(step),
    ...dispatchMetadataFields(dispatched),
    ...(result?.selectorUsed
      ? { selectorUsed: result.selectorUsed, strategy: selectorUsedToStrategy(result.selectorUsed) }
      : {}),
    ...(dispatched.failureReason ? { failureReason: dispatched.failureReason } : {}),
    ...(ok
      ? {}
      : {
          error:
            result?.error ?? dispatched.retryReason ?? "Target failed inside the selected frame",
        }),
  };
}

/**
 * Resolve + execute a step at L1. Returns a `StepExecution` tagged `tier:'L1'`. Works off EXACTLY
 * ONE snapshot — the shared `snapshot` the orchestrator threads in, or a fresh attribute-enriched
 * one when none is supplied. Sets `escalate:true` (with a `handoff`) when it cannot resolve OR the
 * match is ambiguous OR the action failed.
 */
export async function resolveL1(
  step: Step,
  ctx: ResolveContext,
  _opts: L1Options = {},
  snapshot?: PageSnapshot,
  /**
   * The PRE-ACTION signature basis L0 already computed for this exact page/snapshot (Item 4). Passed
   * ONLY when L1 is REUSING the shared snapshot (a clean pre-replay L0 miss), so it is safe to reuse
   * verbatim instead of recomputing `capturePageSignature`. Ignored when L1 takes a fresh snapshot.
   */
  precomputedBasis?: { sig: string; url: string },
  repair?: { target: StrategyCandidate; deadline?: number },
): Promise<StepExecution> {
  const repairTarget = repair?.target;
  const action = actionVerbForStep(step);

  // Non-targeting step reached L1 — nothing for the strategy ladder to do; escalate cleanly.
  if (!action) {
    return {
      ok: false,
      tier: "L1",
      escalate: true,
      dispatchState: "not_dispatched",
      ...stepMetadata(step),
      error: `L1 cannot resolve a non-targeting step (do=${step.do})`,
    };
  }

  const { nl, selectors: authorHints } = normalizeTarget(
    "target" in step ? step.target : undefined,
  );
  if (ctx.driver.currentFrame() !== null) return resolveFrameTarget(step, ctx, action, authorHints);
  const intentText = nl ?? step.id;
  const repairAuthor = repairTarget !== undefined && authorHints.includes(repairTarget.selector);
  const hints = repairTarget ? (repairAuthor ? [repairTarget.selector] : []) : authorHints;

  // (1) ONE snapshot: reuse the orchestrator's shared attribute-enriched snapshot when provided,
  // else take a fresh one (with attributes so testid/label + native ranking see real DOM attrs).
  const snapshotOptions = targetSnapshotOptions(nl);
  const snap = snapshot ?? (await ctx.driver.snapshot(snapshotOptions));
  const elements = snap.interactiveElements;

  // Capture the PRE-ACTION page-signature basis (composite match.sig + url) so a successful
  // resolution can be written back to the lock against the page it was learned on (Phase 3).
  // Computed here, before the batch acts, because a navigating action would mutate the page.
  // Reuse L0's basis when it handed one down for THIS shared snapshot (Item 4): same page, same
  // snapshot, same `ctx.cache` → identical result, so recomputing it is pure waste.
  const signatureBasis =
    snapshot !== undefined && precomputedBasis !== undefined
      ? precomputedBasis
      : await capturePageSignature(ctx.driver, snap, ctx.cache);

  // Native ranking is context for model handoff and trace events.
  const ranked: RankedCandidate[] = await ctx.driver.resolveAll(intentText, {
    snapshot: snap,
    action,
    minConfidence: 0,
  });

  // Derived selectors are evidence for a lock. Only the approved ref can receive input.
  const hintCandidates = buildHintCandidates(hints);
  const { matches } = matchTarget(nl, action, snap);
  const uniqueHint = await uniqueAuthorHint(hintCandidates, elements, ctx.driver);
  let namedElement = !repairAuthor && matches.length === 1 ? matches[0] : undefined;
  const original = repairTarget?.element;
  if (
    original &&
    namedElement &&
    (namedElement.role !== original.role || namedElement.name !== original.name)
  )
    namedElement = undefined;
  const derivedCandidates = namedElement
    ? confirmedSelectors(buildStrategyArray(namedElement, action), namedElement, elements)
    : [];
  const inferred =
    !uniqueHint && namedElement
      ? derivedCandidates.find(({ selector }) => selector === `ref:${namedElement.ref}`)
      : undefined;
  const approvedTarget =
    uniqueHint ?? inferred ?? (hintCandidates.length === 1 ? hintCandidates[0] : undefined);
  const allCandidates = uniqueHint ? [uniqueHint] : inferred ? [inferred] : hintCandidates;
  const ambiguous = uniqueHint === undefined && matches.length > 1 && hints.length === 0;

  // Nothing to try (no hints, no plausible target) → escalate with whatever ranking we have.
  if (allCandidates.length === 0 && !ambiguous) {
    return {
      ok: false,
      tier: "L1",
      ...stepMetadata(step),
      candidates: ranked,
      escalate: true,
      dispatchState: "not_dispatched",
      retrySafe: true,
      handoff: buildHandoff({ intent: intentText, action, ranked }),
      error: "L1: no candidate selectors (no hints and no interactive target matched)",
    };
  }

  // IFRAME MIS-RESOLUTION GUARD (failure path only). Before acting, catch the silent trap where a
  // CSS/attribute hint matched NOTHING in the snapshot because its true match lives inside an iframe
  // (not pierced). Acting would resolve a weaker (name/NL) fallback → a look-alike parent element,
  // reporting ok:true. Fail HARD with a clear, hint-naming error instead, and do NOT escalate:
  // every AI tier picks from the same snapshot-derived candidate list, which cannot contain iframe
  // content either, so escalation only burns L2–L4 latency/cost before failing with a worse error.
  // Probed only for zero-match hints, so the happy path (hint matched, or no iframe-capable driver)
  // is untouched.
  const iframeHint = await detectIframeOnlyHint(hints, elements, ctx.driver);
  if (iframeHint) {
    const base =
      `L1: target '${iframeHint}' exists only inside an iframe; iframes are not pierced` +
      " — restructure the flow or use frame switching";
    return {
      ok: false,
      tier: "L1",
      ...stepMetadata(step),
      candidates: ranked,
      escalate: false,
      dispatchState: "not_dispatched",
      error:
        namedElement !== undefined
          ? `${base} (a weaker candidate would otherwise mis-resolve to a look-alike element)`
          : base,
    };
  }

  const selectors = allCandidates.map((c) => c.selector);
  const batchStep = buildBatchStep(step, action, selectors);
  if (ambiguous) {
    const veto = await dispatchResolved(
      ctx,
      [batchStep],
      { onFail: "stop" },
      { allowed: false, reason: "dispatch vetoed before input: several controls match the name" },
    );
    return {
      ok: false,
      tier: "L1",
      ...stepMetadata(step),
      candidates: ranked,
      escalate: true,
      handoff: buildHandoff({ intent: intentText, action, ranked }),
      ...dispatchMetadataFields(veto),
      error: `L1: ambiguous candidates (${matches.length} matching elements) — scope the target; dispatch vetoed before browser input`,
    };
  }

  // This is the sole L1 dispatch point. All candidate resolution and policy checks above are pure
  // or observation-only; once this call happens, the result controls whether escalation is allowed.
  const now = ctx.now ?? Date.now;
  const timeout = step.timeout_ms ?? ctx.actionTimeoutMs ?? DEFAULT_TIMEOUTS.action_ms;
  const deadline = repair?.deadline ?? now() + timeout;
  const remaining = deadline - now();
  if (remaining <= 0) {
    return {
      ok: false,
      tier: "L1",
      escalate: false,
      dispatchState: "not_dispatched",
      error: "action deadline expired before input",
    };
  }
  const confirmed = uniqueHint
    ? [
        uniqueHint,
        ...(uniqueHint.element
          ? confirmedSelectors(
              buildStrategyArray(uniqueHint.element, action),
              uniqueHint.element,
              elements,
            )
          : []),
      ]
    : derivedCandidates;
  const dispatched = await dispatchResolved(
    ctx,
    [batchStep],
    {
      onFail: "stop",
      ...(repair?.deadline !== undefined || step.timeout_ms !== undefined
        ? { timeout: remaining }
        : {}),
    },
    {
      allowed: true,
      ...(inferred && namedElement
        ? {
            approval: {
              element: namedElement,
              snapshotOptions,
              matches(snapshot, element) {
                const { matches } = matchTarget(nl, action, snapshot);
                return matches.length === 1 && matches[0]?.ref === element.ref;
              },
            },
          }
        : {}),
    },
  );
  const stepResult = dispatched.stepResult;

  // Defensive: a driver should always return one step for one batch step.
  if (!stepResult) {
    return {
      ok: false,
      tier: "L1",
      ...stepMetadata(step),
      candidates: ranked,
      escalate: dispatched.failureReason === "missing",
      ...(dispatched.failureReason ? { failureReason: dispatched.failureReason } : {}),
      ...(approvedTarget ? { approvedTarget } : {}),
      handoff: buildHandoff({ intent: intentText, action, ranked }),
      ...dispatchMetadataFields(dispatched),
      error: dispatched.retryReason ?? "L1: driver returned no step result",
    };
  }

  // Learn the winning strategy + durable selector after the one dispatch. This is observation and
  // lock evidence only; it never authorizes a second action.
  const learned = learnFromResult(stepResult, allCandidates, approvedTarget?.element);

  const succeeded =
    stepResult.success &&
    stepResult.outcomeStatus !== "ambiguous" &&
    dispatched.dispatchState === "dispatched";

  // A post-dispatch failure/ambiguity is terminal for the ladder. It is observation evidence, not
  // permission for L2/L3/L4, repair, or on_fail to issue another side effect.
  if (succeeded) {
    return {
      ok: true,
      tier: "L1",
      ...stepMetadata(step),
      selectorUsed: learned.selectorUsed,
      strategy: learned.strategy,
      durableSelector: learned.durableSelector,
      candidates: ranked,
      confirmedStrategies: confirmed
        .filter(({ selector }) => !selector.startsWith("ref:"))
        .map(({ selector, strategy }) => ({ selector, kind: strategy })),
      escalate: false,
      signatureBasis,
      ...dispatchMetadataFields(dispatched),
    };
  }

  const mayHaveActed = dispatched.dispatchState !== "not_dispatched";
  const exec: StepExecution = {
    ok: false,
    tier: "L1",
    ...stepMetadata(step),
    selectorUsed: learned.selectorUsed,
    strategy: learned.strategy,
    durableSelector: learned.durableSelector,
    candidates: ranked,
    escalate: !mayHaveActed,
    ...(approvedTarget ? { approvedTarget } : {}),
    ...dispatchMetadataFields(dispatched),
    handoff: buildHandoff({
      intent: intentText,
      action,
      ranked,
      ...(stepResult.failureReason !== undefined
        ? { failureReason: stepResult.failureReason }
        : {}),
      ...(stepResult.coveringElement !== undefined
        ? { coveringElement: stepResult.coveringElement }
        : {}),
    }),
  };
  if (dispatched.failureReason !== undefined) exec.failureReason = dispatched.failureReason;
  if (stepResult.failureReason === "covered") exec.actionDeadline = deadline;
  if (stepResult.coveringElement !== undefined) exec.coveringElement = stepResult.coveringElement;
  if (stepResult.outcomeStatus === "ambiguous" || mayHaveActed) {
    exec.error =
      stepResult.error ??
      "L1: action result is post-dispatch/uncertain — stopping without replay or escalation";
  } else if (stepResult.error) {
    exec.error = stepResult.error;
  }
  return exec;
}
