// Replay confirmed lock strategies after checking the bound target and the current page.
// A signature change can still permit replay when the same target resolves on the fresh snapshot.

import { DEFAULT_TIMEOUTS } from "../config/resolve.ts";
import type { InteractiveElement, PageSnapshot } from "../driver/index.ts";
import { describeBoundTarget, describeTarget, normalizeTarget } from "../flow/normalize-target.ts";
import type { Step } from "../flow/types.ts";
import { isDriftCapped } from "../lock/portfolio.ts";
import { signatureMatches, urlGlobMatches } from "../lock/signature.ts";
import type { StrategyEntry } from "../lock/types.ts";
import { dispatchResolved } from "./dispatch.ts";
import { actionVerbForStep, buildBatchStep } from "./l1.ts";
import { capturePageSignature } from "./page-signature.ts";
import {
  parseDurableSelector,
  racePortfolio,
  resolveSelectorToElement,
  snapshotMatchCount,
} from "./revalidate.ts";
import { matchTarget, targetSnapshotOptions } from "./target-matcher.ts";
import type { CachedRecipe, PortfolioVerdict, ResolveContext, StepExecution } from "./types.ts";

/** A clean L0 cache MISS (before any replay) → escalate to L1, which may REUSE the shared snapshot. */
function miss(note: string): StepExecution {
  return { ok: false, tier: "L0", escalate: true, dispatchState: "not_dispatched", error: note };
}

/**
 * An L0 miss AFTER a validated recipe was replayed (the batch acted then failed). Flags `replayed`
 * so the orchestrator has L1 take a FRESH snapshot — the replay may have mutated the page.
 */
function replayMiss(
  note: string,
  dispatch?: Awaited<ReturnType<typeof dispatchResolved>>,
): StepExecution {
  return {
    ok: false,
    tier: "L0",
    // A failed replay is eligible for a fresh L1 attempt only when browser-pilot explicitly proves
    // that no input was dispatched. Missing metadata is normalized to `uncertain` and stops here.
    escalate: dispatch?.dispatchState === "not_dispatched",
    error: note,
    replayed: true,
    ...(dispatch
      ? {
          dispatchState: dispatch.dispatchState,
          retrySafe: dispatch.retrySafe,
          attempts: dispatch.attempts,
          ...(dispatch.retryDecisionReason !== undefined
            ? { retryDecisionReason: dispatch.retryDecisionReason }
            : {}),
          ...(dispatch.retryReason !== undefined ? { retryReason: dispatch.retryReason } : {}),
          receipt: dispatch.receipt,
        }
      : {}),
  };
}

/**
 * Attempt L0 cache replay. Returns a HIT (`ok:true, tier:'L0'`) only when the lock has a recipe
 * for the step, its `match{url_glob,sig}` validates against the current page, AND the recipe
 * replays successfully. Any miss returns `escalate:true` so the orchestrator falls through to L1.
 */
export async function resolveL0(
  step: Step,
  ctx: ResolveContext,
  snapshot?: PageSnapshot,
  actionDeadline?: number,
): Promise<StepExecution> {
  // No lock hook wired → clean miss (no lock manager available).
  if (!ctx.lock) {
    return miss("L0 miss: no lock hook");
  }
  if (ctx.driver.currentFrame() !== null)
    return miss("L0 miss: the selected frame uses its authored selectors");

  const cached = await ctx.lock.lookup(step, ctx);
  if (!cached) {
    return miss("L0 miss: no cached recipe for step");
  }
  const target = "target" in step ? step.target : undefined;
  if (
    cached.target !== undefined &&
    cached.target !== (describeBoundTarget(target) ?? "") &&
    cached.target !== (describeTarget(target) ?? "")
  ) {
    return miss("L0 miss: bound target differs from the target learned in the lock");
  }
  // A recipe without a match gate cannot be trusted (it was never validated against a page).
  if (!cached.match) {
    return miss("L0 miss: cached recipe has no match gate — cannot validate");
  }

  const action = actionVerbForStep(step);
  if (!action) {
    return miss(`L0 miss: non-targeting step (do=${step.do}) — nothing to replay`);
  }

  // ONE snapshot serves both the signature validation and the replay context: reuse the
  // orchestrator's shared attribute-enriched snapshot when provided, else take a fresh one.
  const { nl, selectors } = normalizeTarget(target);
  const snapshotOptions = targetSnapshotOptions(nl);
  const snap = snapshot ?? (await ctx.driver.snapshot(snapshotOptions));

  // (1) url_glob gate (cheap).
  if (!urlGlobMatches(cached.match.url_glob, snap.url)) {
    return miss(
      `L0 miss: url ${snap.url} does not match url_glob ${cached.match.url_glob} — re-resolve at L1`,
    );
  }

  // (2) composite page-signature gate (masked-text hash + structural skeleton). `ctx.cache`
  // threads `[cache] ignore_regions` (excluded from BOTH hashes) + the `signature` match mode.
  const basis = await capturePageSignature(ctx.driver, snap, ctx.cache);
  const sigMode = ctx.cache?.signature ?? "full";
  const signatureHit = signatureMatches(cached.match.sig, basis.sig, sigMode);

  const clock = ctx.now ?? Date.now;
  const authored = new Set(selectors);
  const matcher = matchTarget(nl, action, snap);
  const elements = snap.interactiveElements;
  const authorElement = selectors
    .map((selector) => resolveSelectorToElement(selector, elements))
    .find((element) => element !== undefined);
  const entries = confirmedEntries(cached);
  if (entries.length === 0) return miss("L0 miss: no confirmed lock strategy");
  const corroborated = new Map<string, { role: string; name: string }>();
  const permits = (entry: StrategyEntry, element: InteractiveElement): boolean => {
    if (authored.has(entry.selector)) return true;
    if (authorElement && element.ref !== authorElement.ref) return false;
    if (
      (entry.ai_chosen && matcher.matchesContext(element)) ||
      (matcher.matches.length === 1 && matcher.matches[0]?.ref === element.ref)
    )
      return true;
    // A stable testid may survive a rename. The role/name and testid must have been
    // confirmed together, and the old name must no longer resolve to a different control.
    if (
      entry === entries[0] &&
      entry.kind === "testid" &&
      entry.last_ok &&
      !isDriftCapped(entry) &&
      matcher.matches.length === 0 &&
      entries.some((candidate) => {
        if (
          candidate.kind !== "role_name" ||
          candidate.last_ok !== entry.last_ok ||
          isDriftCapped(candidate) ||
          snapshotMatchCount(candidate.selector, elements) !== 0
        )
          return false;
        const parsed = parseDurableSelector(candidate.selector);
        if (
          parsed?.role === undefined ||
          parsed.name === undefined ||
          !matcher.matchesRoleName(parsed.role, parsed.name, element)
        )
          return false;
        corroborated.set(entry.selector, { role: parsed.role, name: parsed.name });
        return true;
      })
    ) {
      return true;
    }
    return false;
  };
  const plan = buildReplayPlan(entries, elements, clock(), authored, permits);
  if (!plan) {
    return {
      ...miss(
        signatureHit
          ? "L0 miss: cached recipe's primary target is not uniquely resolvable — re-resolve at L1"
          : "L0 miss: page signature changed — re-resolve at L1",
      ),
      signatureBasis: basis,
    };
  }

  const learned = plan.winner;
  const authoredWinner = authored.has(learned.selector);
  const inferred = authoredWinner
    ? undefined
    : resolveSelectorToElement(learned.selector, elements);
  const selector = authoredWinner
    ? learned.selector
    : inferred?.ref
      ? `ref:${inferred.ref}`
      : undefined;
  if (!selector || !isActionable(learned.selector, elements)) {
    return {
      ...miss("L0 miss: cached target has no unique actionable selector — dispatch vetoed"),
      signatureBasis: basis,
    };
  }
  const batchStep = buildBatchStep(step, action, [selector]);
  const choice = entries.find((entry) => entry.selector === learned.selector);
  const originalName = corroborated.get(learned.selector);
  const deadline =
    actionDeadline ??
    clock() + (step.timeout_ms ?? ctx.actionTimeoutMs ?? DEFAULT_TIMEOUTS.action_ms);
  const remaining = deadline - clock();
  if (remaining <= 0) return miss("L0 miss: action deadline expired before input");
  const dispatched = await dispatchResolved(
    ctx,
    [batchStep],
    {
      onFail: "stop",
      ...(actionDeadline !== undefined || step.timeout_ms !== undefined
        ? { timeout: remaining }
        : {}),
    },
    {
      allowed: true,
      ...(inferred
        ? {
            approval: {
              element: inferred,
              snapshotOptions,
              matches(snapshot, element) {
                const current = matchTarget(nl, action, snapshot);
                if (
                  resolveSelectorToElement(learned.selector, snapshot.interactiveElements)?.ref !==
                  element.ref
                )
                  return false;
                if (choice?.ai_chosen) return current.matchesContext(element);
                if (originalName)
                  return (
                    current.matches.length === 0 &&
                    current.matchesRoleName(originalName.role, originalName.name, element)
                  );
                return current.matches.length === 1 && current.matches[0]?.ref === element.ref;
              },
            },
          }
        : {}),
    },
  );
  const stepResult = dispatched.stepResult;
  if (!stepResult) {
    return replayMiss(
      dispatched.retryReason ?? "L0 miss: cached recipe returned no step result",
      dispatched,
    );
  }
  if (
    !stepResult.success ||
    stepResult.outcomeStatus === "ambiguous" ||
    dispatched.dispatchState !== "dispatched"
  ) {
    const failed = replayMiss(
      "L0 miss: cached recipe failed to replay — re-resolve at L1",
      dispatched,
    );
    if (stepResult.failureReason === "covered") {
      failed.failureReason = "covered";
      failed.actionDeadline = deadline;
      if (stepResult.coveringElement) failed.coveringElement = stepResult.coveringElement;
    }
    return failed;
  }
  const exec: StepExecution = {
    ok: true,
    tier: "L0",
    strategy: learned.kind,
    durableSelector: learned.selector,
    escalate: false,
    dispatchState: dispatched.dispatchState,
    retrySafe: dispatched.retrySafe,
    attempts: dispatched.attempts,
    ...(dispatched.retryDecisionReason !== undefined
      ? { retryDecisionReason: dispatched.retryDecisionReason }
      : {}),
    ...(dispatched.retryReason !== undefined ? { retryReason: dispatched.retryReason } : {}),
    receipt: dispatched.receipt,
    ...(stepResult.matchedConditions !== undefined
      ? { matchedConditions: stepResult.matchedConditions }
      : {}),
    ...(stepResult.outcomeStatus !== undefined ? { outcomeStatus: stepResult.outcomeStatus } : {}),
    // Carry the FRESH basis so a non-frozen run refreshes a (possibly stale) stored sig and updates
    // track records (the runner's write-back reads `signatureBasis` + `portfolio`).
    signatureBasis: basis,
  };
  if (stepResult.selectorUsed !== undefined) exec.selectorUsed = stepResult.selectorUsed;
  // Attach the portfolio outcome so the write-back credits the SAME-element strategies (agreed) and
  // stamps drift on the rival siblings (drifted → they sink and never lead a future replay). Only
  // when there is a real portfolio or a non-trivial verdict (keeps a pure legacy single-selector
  // recipe a no-op write, as before).
  if (
    !corroborated.has(learned.selector) &&
    (cached.strategies || plan.drifted.length > 0 || plan.agreed.length > 1)
  ) {
    exec.portfolio = {
      winner: learned,
      agreed: plan.agreed,
      drifted: plan.drifted,
      agreement: `${plan.agreed.length}/${plan.parseableCount}`,
    };
  }
  if (!signatureHit) {
    exec.revalidated = true;
    exec.error =
      "l0_revalidated: signature miss, primary target re-validated against fresh snapshot";
  }
  return exec;
}

// ---------------------------------------------------------------------------
// Target-identity replay plan (Fix 1)
// ---------------------------------------------------------------------------

/** The ordered replay plan: what to send to `driver.batch`, plus the per-strategy verdict. */
interface ReplayPlan {
  /** The primary/winning verdict (leads the replay). */
  winner: PortfolioVerdict;
  /** Strategies confirmed on the anchor element (bump track records on the write-back). */
  agreed: PortfolioVerdict[];
  /** Strategies that uniquely resolved to a DIFFERENT element (rivals) — stamp drift, never lead. */
  drifted: PortfolioVerdict[];
  /** Count of identity-bearing (parseable) strategies, for the `agreement` trace string. */
  parseableCount: number;
}

/** Persisted targets carry per-strategy history. Older lock hooks supply a flat recipe. */
function confirmedEntries(cached: CachedRecipe): StrategyEntry[] {
  const entries =
    cached.strategies ??
    [cached, ...(cached.candidates ?? [])].map(({ selector, strategy }) => ({
      kind: strategy,
      selector,
      greens: 1,
    }));
  const confirmed = new Map<string, StrategyEntry>();
  for (const entry of entries) {
    if (entry.greens > 0 && !confirmed.has(entry.selector)) confirmed.set(entry.selector, entry);
  }
  return [...confirmed.values()];
}

/**
 * Build the target-identity replay plan (Fix 1). Three cases:
 *
 *  - ANCHORED — the parseable primary uniquely resolves to element E: lead with the primary, keep
 *    only the strategies that ALSO resolve to E (same ref) as fallbacks, and DROP every strategy
 *    that resolves to a DIFFERENT element (a rival) → it can never lead/win the replay.
 *  - COMPOUND — the primary is a precise compound/descendant CSS selector (e.g. a scoped
 *    `[data-row-id='u2'] [data-testid='row-check']` author hint) that the AX snapshot can't map to
 *    an element identity: lead with the PRIMARY ALONE and drop every clean rival, so browser-pilot
 *    resolves the author's exact selector, not a fuzzy sibling that merely resolves.
 *  - DRIFT-HEAL — the parseable primary no longer uniquely resolves (real drift): race the
 *    remembered portfolio (role/name-corroborated) to re-find the SAME target via another strategy.
 *    A miss leaves resolution to L1.
 */
function buildReplayPlan(
  entries: StrategyEntry[],
  elements: readonly InteractiveElement[],
  now: number,
  authored: ReadonlySet<string>,
  permits: (entry: StrategyEntry, element: InteractiveElement) => boolean,
): ReplayPlan | undefined {
  const primary = entries[0]!;
  const others = entries.slice(1);
  const verdict = ({ kind, selector }: StrategyEntry): PortfolioVerdict => ({ kind, selector });
  const parseableCount = entries.filter(
    (v) => parseDurableSelector(v.selector) !== undefined,
  ).length;

  const primaryParsed = parseDurableSelector(primary.selector);
  const anchor = resolveSelectorToElement(primary.selector, elements);

  // CASE A — anchored on the uniquely-resolved parseable primary.
  if (anchor && permits(primary, anchor)) {
    const anchorKey = anchor.ref ?? anchor.selector;
    const agreed: PortfolioVerdict[] = [verdict(primary)];
    const drifted: PortfolioVerdict[] = [];
    for (const o of others) {
      const el = resolveSelectorToElement(o.selector, elements);
      if (el && (el.ref ?? el.selector) === anchorKey && permits(o, el)) {
        agreed.push(verdict(o));
      } else if (el && (el.ref ?? el.selector) !== anchorKey) {
        drifted.push(verdict(o));
      }
    }
    return {
      winner: verdict(primary),
      agreed,
      drifted,
      parseableCount,
    };
  }

  // CASE B — compound/non-identity primary: lead with the precise author selector alone.
  if (!primaryParsed && authored.has(primary.selector)) {
    const drifted = others
      .filter((o) => resolveSelectorToElement(o.selector, elements) !== undefined)
      .map(verdict);
    return {
      winner: verdict(primary),
      agreed: [verdict(primary)],
      drifted,
      parseableCount,
    };
  }

  // CASE C — the parseable primary drifted (gone/ambiguous). Drift-heal via a corroborated race.
  const race = racePortfolio(entries, elements, now, permits);
  if (!race.winner) return undefined;
  return {
    winner: race.winner,
    agreed: race.agreed,
    drifted: race.drifted,
    parseableCount,
  };
}

/** Exclude selectors known to be disabled or non-discriminating in the snapshot. */
function isActionable(selector: string, elements: readonly InteractiveElement[]): boolean {
  const count = snapshotMatchCount(selector, elements);
  if (count === undefined) return true; // An authored CSS selector can be opaque to the AX tree.
  return count === 1 && resolveSelectorToElement(selector, elements)?.disabled !== true;
}
