// Flightplan — lock serialization + writing.
//
// `serializeLock(lock)` renders a {@link LockFile} to TOML and `writeLockFile(path, lock)` writes
// it to disk. Two guarantees the committed-artifact story depends on:
//
//   1. ROUND-TRIP SAFE — `parseLockFile(serializeLock(x))` deep-equals `x` (modulo TOML
//      formatting). We only emit fields that survive the schema, and omit `undefined`s so they
//      round-trip as absent rather than `null`.
//   2. STABLE ORDERING — serializing the same logical lock twice yields BYTE-IDENTICAL output.
//      Targets are sorted by `step`; each target's candidates by `green_runs` desc then strategy
//      then selector (`compareCandidates`); object keys are emitted in a fixed canonical order.
//      This keeps committed lock diffs minimal across runs (no spurious reordering churn).
//
// We build a canonically-ordered plain object and hand it to `smol-toml`'s `stringify`. Because
// `smol-toml` preserves insertion order, the key order we build IS the emitted order.
//
// =========================================================================================
// WRITE POLICY (PLAN.md §5 Phase 3 / §4 mermaid (a) / the brief)
// =========================================================================================
// Three modes, mapped from the CLI flags:
//   - auto      (default)         — auto-heal: a drifted recipe is rewritten; first resolution
//                                   of a new step is learned & persisted.
//   - frozen    (--frozen)        — never write; a drift FAILS the run (CI: the committed lock
//                                   is stale). The heal still runs at runtime so the flow
//                                   proceeds and the drift is reported (`healed`/`drift_count`).
//   - no-write  (--no-lock-write) — resolve + heal in memory but never persist; drift reported,
//                                   run NOT failed (dev/experiment).
//
// `decideLockWrite` is the pure policy core. It NEVER writes a recipe on a clean L0 cache hit
// (the lock stays byte-stable across repeated green runs — PLAN.md §6 Phase 6 exit), and only
// flags a HEAL when an EXISTING recipe's winning selector actually drifted. `LockSession`
// (./session.ts) drives it across a run and `writeLockFile` persists the dirty files.
//
// Canonical references: PLAN.md §4 (lock TOML), §5 Phase 3 (write policy / stable diffs).

import { stringify } from "smol-toml";
import { defaultFileSystem } from "../fs-default.ts";
import type { StepExecution } from "../ladder/index.ts";
import type { FileSystemPort } from "../runtime.ts";
import type { Strategy } from "../types.ts";
import { sanitizeNote } from "./note-sanitize.ts";
import { compareCandidates, mergeWinningRecipe, recipeFromExecution } from "./recipe.ts";
import type {
  LockFile,
  LockMatch,
  LockPinnedChoice,
  LockTarget,
  StrategyEntry,
  TargetMemory,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Canonical ordering
// ---------------------------------------------------------------------------

/** Sort targets by `step` id (ascending) — the stable on-disk order. Does not mutate input. */
function orderedTargets(targets: LockTarget[]): LockTarget[] {
  return [...targets].sort((a, b) => (a.step < b.step ? -1 : a.step > b.step ? 1 : 0));
}

/** A portfolio strategy entry as a canonically-keyed plain object (only defined fields). */
function strategyToObject(e: StrategyEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {
    kind: e.kind,
    selector: e.selector,
    greens: e.greens,
  };
  if (e.last_ok !== undefined) out.last_ok = e.last_ok;
  if (e.last_drift !== undefined) out.last_drift = e.last_drift;
  if (e.ai_chosen) out.ai_chosen = true;
  return out;
}

/** A pinned choice as a canonically-keyed plain object (only defined fields). */
function pinnedToObject(p: LockPinnedChoice): Record<string, unknown> {
  const out: Record<string, unknown> = { strategy: p.strategy, selector: p.selector };
  if (p.green_runs !== undefined) out.green_runs = p.green_runs;
  if (p.label !== undefined) out.label = p.label;
  return out;
}

/**
 * The advisory memory sub-table as a canonically-keyed plain object, or `undefined` when there is
 * no note to persist (so an empty memory never emits an empty `[targets.memory]` section). The
 * `note` is already REDACTED by the write path before it reaches here.
 */
function memoryToObject(m: TargetMemory | undefined): Record<string, unknown> | undefined {
  if (!m?.note) return undefined;
  const out: Record<string, unknown> = { note: m.note };
  if (m.note_updated !== undefined) out.note_updated = m.note_updated;
  return out;
}

/**
 * A target as a canonically-keyed plain object (v2 portfolio form). Key order is fixed:
 *   step, target, kind, match, last_seen, pinned_choice, memory, strategies
 * Only defined fields are emitted (so optionals round-trip as absent). The `strategies` portfolio
 * is emitted in its IN-MEMORY (already-ranked) order — the session/normalizer rank it at write-back
 * time with the injected clock, and this serializer never re-sorts it, so two serializations of the
 * SAME in-memory lock are byte-identical (stable committed diffs). The self-reordering across runs
 * is a genuine track-record change, not serialization churn. The v1 fields
 * (`strategy`/`selector`/`candidates`/`green_runs`) are NEVER emitted — a loaded v1 lock is
 * migrated to `strategies` on load.
 */
function targetToObject(t: LockTarget): Record<string, unknown> {
  const out: Record<string, unknown> = {
    step: t.step,
    target: t.target,
  };
  if (t.kind !== undefined) out.kind = t.kind;
  out.match = { url_glob: t.match.url_glob, sig: t.match.sig };
  if (t.last_seen !== undefined) out.last_seen = t.last_seen;
  if (t.pinned_choice !== undefined) out.pinned_choice = pinnedToObject(t.pinned_choice);
  const memory = memoryToObject(t.memory);
  if (memory !== undefined) out.memory = memory;
  if (t.strategies !== undefined && t.strategies.length > 0) {
    out.strategies = t.strategies.map(strategyToObject);
  } else if (t.selector !== undefined && t.strategy !== undefined) {
    // A v1-shaped in-memory target with NO portfolio (a hand-built "old committed lock" — the
    // normal load path never produces this, but tests + external tooling may). Emit the v1 winner
    // fields so it serializes to loadable v1 TOML that auto-migrates on the next load. New v2
    // writes always carry `strategies`, so this branch never fires for a real runtime write-back.
    out.strategy = t.strategy;
    out.selector = t.selector;
    if (t.green_runs !== undefined) out.green_runs = t.green_runs;
    if (t.candidates !== undefined && t.candidates.length > 0) {
      out.candidates = [...t.candidates].sort(compareCandidates).map(candidateToObject);
    }
  }
  return out;
}

/** A v1 candidate as a canonically-keyed plain object (legacy write-through only). */
function candidateToObject(c: {
  strategy: string;
  selector: string;
  green_runs?: number;
}): Record<string, unknown> {
  const out: Record<string, unknown> = { strategy: c.strategy, selector: c.selector };
  if (c.green_runs !== undefined) out.green_runs = c.green_runs;
  return out;
}

/** Build the canonically-ordered plain object for the whole lock (header keys then targets). */
function lockToObject(lock: LockFile): Record<string, unknown> {
  return {
    version: lock.version,
    source: lock.source,
    source_hash: lock.source_hash,
    description: lock.description,
    targets: orderedTargets(lock.targets).map(targetToObject),
    ...(lock.extractions?.length
      ? {
          extractions: [...lock.extractions]
            .sort((a, b) => a.step.localeCompare(b.step))
            .map((entry) => ({
              ...entry,
              fields: Object.fromEntries(
                Object.entries(entry.fields).sort(([a], [b]) => a.localeCompare(b)),
              ),
            })),
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// serialize / write
// ---------------------------------------------------------------------------

/**
 * Render a {@link LockFile} to TOML text. Deterministic + stable-ordered: the same logical lock
 * always serializes to byte-identical output. Round-trips through {@link parseLockFile}.
 */
export function serializeLock(lock: LockFile): string {
  const text = stringify(lockToObject(lock));
  // Ensure a trailing newline for clean committed files (stringify omits it).
  return text.endsWith("\n") ? text : `${text}\n`;
}

/**
 * Serialize + write a lock to `path`. Returns the serialized text (handy for callers that also
 * want to log/inspect it). Creates or overwrites the file using the shared Node-compatible writer.
 */
export async function writeLockFile(
  path: string,
  lock: LockFile,
  fs?: FileSystemPort,
): Promise<string> {
  const f = fs ?? (await defaultFileSystem());
  const text = serializeLock(lock);
  await f.writeTextFile(path, text);
  return text;
}

// ---------------------------------------------------------------------------
// Write policy
// ---------------------------------------------------------------------------

/** The lock write mode in force for a run (mapped from the CLI flags). */
export type LockWriteMode = "auto" | "frozen" | "no-write";

/**
 * Map the run's CLI flags to a {@link LockWriteMode}. `--frozen` wins over `--no-lock-write`
 * (frozen is the stricter CI policy: it both suppresses writes AND fails on drift).
 */
export function resolveLockWriteMode(flags: {
  frozen?: boolean;
  noLockWrite?: boolean;
}): LockWriteMode {
  if (flags.frozen) return "frozen";
  if (flags.noLockWrite) return "no-write";
  return "auto";
}

/** The inputs to the pure write-policy decision for ONE resolved step. */
export interface WriteDecisionInput {
  /** The active write mode. */
  mode: LockWriteMode;
  /** The existing on-disk target for this step (undefined = first learn). */
  existing: LockTarget | undefined;
  /** True when the step resolved via an L0 cache replay (recipe matched → never rewrite). */
  resolvedAtL0: boolean;
  /**
   * True when the L0 hit came from Layer-3 REVALIDATION (the page signature had gone stale but the
   * cached selector still uniquely resolved the target). The recipe stays stable, but the stored
   * signature is stale — so we refresh ONLY the `match` gate (new sig + url_glob + `last_seen`),
   * NOT counted as a drift/heal. Ignored unless `resolvedAtL0` is true. Absent on a pure sig hit.
   */
  revalidated?: boolean;
  /** Step identity for the persisted target. */
  step: { id: string; target?: string };
  /** The successful resolution+action result (carries durableSelector/strategy/candidates). */
  execution: StepExecution;
  /** The precomputed match gate for the page this recipe was learned on. */
  match: LockMatch;
  /** Inject the driver's `selectorUsedToStrategy` (keeps this module driver-free). */
  inferStrategy: (selector: string) => Strategy | null;
  /** Injectable clock for `last_seen` (deterministic in tests). */
  now?: () => number;
  /** `'ai_pick'` for an AI-pick target (round-trips `pinned_choice`). */
  kind?: "ai_pick";
  /** The chosen candidate's human-readable name (becomes the `pinned_choice.label`, ai_pick only). */
  pinnedLabel?: string;
  /**
   * REDACTION SINK for the advisory note (DESIGN §4). Applied to the AI-emitted `execution.note`
   * BEFORE it is folded into the target, so a note echoing a `secret=true` value never reaches the
   * committed lock. Injected as the run's `redactor.redactText` (identity when redaction is off).
   * Defaults to identity so callers with no redactor behave exactly as before.
   */
  redactNote?: (note: string) => string;
}

/** The pure write-policy decision for ONE resolved step. */
export interface WriteDecision {
  /** True when an EXISTING recipe's winning selector drifted (a heal). Drives `drift_count`. */
  healed: boolean;
  /** True when this drift must FAIL the run (`--frozen` + heal). */
  fail: boolean;
  /**
   * The new/merged target to store in the in-memory lock (first-learn or heal). Undefined when
   * there is nothing to store (an L0 hit, an unchanged recipe, or no durable selector). The
   * SESSION applies it in-memory in every mode; only `auto` flushes it to disk.
   */
  target?: LockTarget;
  /** Short human note (for tracing / explain). */
  note: string;
}

/**
 * The pure write-policy core. Given the resolved step, the existing lock target, and the mode,
 * decide whether the resolution updates the portfolio (a normal track-record write), is a
 * first-learn, or is a real heal — and whether that heal should fail the run.
 *
 * The v2 portfolio changes ONE thing from the v1 single-winner policy: an L0 hit is no longer a
 * pure no-op. The portfolio race updates per-strategy track records (greens/last_ok/last_drift), so
 * an L0 hit in a NON-FROZEN mode produces a merged target. It is NOT a heal unless the top-ranked
 * WINNER strategy actually changed (`mergeWinningRecipe(...).winnerChanged`) — repeated green runs
 * tick the counters but stay `healed=false`, preserving the drift/heal accounting semantics.
 *
 * Semantics:
 *   - L0 hit, FROZEN                         → no target, healed=false (portfolio is READ-ONLY).
 *   - L0 hit, non-frozen                     → target = portfolio with updated track records;
 *                                              healed = winnerChanged; fail=false (a portfolio
 *                                              re-rank is not a run-failing drift). Revalidated
 *                                              hits additionally refresh the stale sig.
 *   - no durable selector to persist         → no target, healed=false.
 *   - no recipe for the bound target         → target = fresh portfolio, healed=false.
 *   - existing recipe, winner UNCHANGED      → target = re-ranked portfolio, healed=false.
 *   - existing recipe, winner DRIFTED        → target = merged portfolio, healed=true;
 *                                              fail = (mode === 'frozen').
 *
 * The returned `target` is applied to the in-memory lock by the session regardless of mode
 * ("heal in memory"); persistence to disk is gated on `auto` by the session's `flush`.
 */
export function decideLockWrite(input: WriteDecisionInput): WriteDecision {
  const {
    mode,
    existing,
    resolvedAtL0,
    revalidated,
    step,
    execution,
    match,
    inferStrategy,
    now,
    kind,
    pinnedLabel,
    redactNote,
  } = input;
  // REDACT then SANITIZE the AI-emitted note at THIS sink (before it enters any target). Redaction
  // (the injected `redactNote`) masks secret VALUES echoed in a note so they never reach the
  // committed lock (DESIGN §4). Sanitization (`sanitizeNote`, PLAN_v003 §6 v003-4) then strips
  // VOLATILE tokens — positional indices, `data-testid` values, `aria-label`/`aria-labelledby` label
  // leaks — that would rot the moment the page shifts. This is BEYOND the schema's length cap.
  // `sanitizeNote` returns `undefined` when the input is empty or sanitizes down to nothing → no
  // note is stored.
  const rawNote = execution.note?.trim();
  const redacted =
    rawNote && rawNote.length > 0 ? (redactNote ? redactNote(rawNote) : rawNote) : undefined;
  const note = sanitizeNote(redacted);

  const recipeOpts = {
    inferStrategy,
    ...(now ? { now } : {}),
    ...(kind ? { kind } : {}),
    ...(pinnedLabel !== undefined ? { pinnedLabel } : {}),
    ...(note !== undefined ? { note } : {}),
  };

  // An L0 cache replay. In FROZEN mode the portfolio is READ-ONLY (DESIGN §3.3 / §4): consult it,
  // never write it — so a frozen run neither updates track records nor refreshes a stale sig.
  if (resolvedAtL0) {
    if (mode === "frozen") {
      return { healed: false, fail: false, note: "L0 hit: portfolio read-only (--frozen)" };
    }
    // Non-frozen: fold the portfolio-race outcome (agreed/drifted) into the existing target so the
    // track records self-order. When there is no existing target yet (a race over a hand-seeded
    // recipe with no on-disk backing), fall through to first-learn below.
    if (existing && execution.portfolio) {
      const { target, winnerChanged } = mergeWinningRecipe(existing, step, execution, match, {
        inferStrategy,
        ...(now ? { now } : {}),
        ...(note !== undefined ? { note } : {}),
      });
      // A revalidated hit refreshes the (already-updated) match sig — mergeWinningRecipe wrote the
      // fresh `match` from the basis, so nothing extra is needed. Never a run-failing drift at L0.
      return {
        healed: winnerChanged,
        fail: false,
        target,
        note: winnerChanged
          ? `L0 portfolio re-ranked: winner changed (agreement ${execution.portfolio.agreement})`
          : revalidated
            ? `L0 revalidated: portfolio track records updated + sig refreshed (agreement ${execution.portfolio.agreement})`
            : `L0 hit: portfolio track records updated (agreement ${execution.portfolio.agreement})`,
      };
    }
    // A revalidated hit with no race outcome (e.g. a legacy recipe) still refreshes the stale sig.
    if (revalidated && existing) {
      const refreshed: LockTarget = {
        ...existing,
        target: step.target ?? existing.target,
        match: { url_glob: match.url_glob, sig: match.sig },
        ...(now ? { last_seen: new Date(now()).toISOString() } : {}),
      };
      return {
        healed: false,
        fail: false,
        target: refreshed,
        note: "L0 revalidated: refreshed sig",
      };
    }
    return { healed: false, fail: false, note: "L0 hit: recipe replayed (no write)" };
  }

  // Nothing durable to persist (e.g. a ref-only resolution that could not be re-derived).
  const hasSelector = execution.confirmedStrategies
    ? execution.confirmedStrategies.length > 0
    : execution.durableSelector !== undefined;
  if (!execution.ok || !hasSelector) {
    return { healed: false, fail: false, note: "no durable selector (no write)" };
  }

  // A new bound target has no applicable recipe, even when this step ID has a cached portfolio.
  if (!existing || (step.target !== undefined && existing.target !== step.target)) {
    const target = recipeFromExecution(step, execution, match, recipeOpts);
    return { healed: false, fail: false, target, note: "first learn: new recipe" };
  }

  // Existing recipe present (L0 missed → L1 re-resolved). Fold the resolution into the portfolio;
  // it is a heal only when the top-ranked winner strategy actually changed.
  const { target: merged, winnerChanged: drifted } = mergeWinningRecipe(
    existing,
    step,
    execution,
    match,
    recipeOpts,
  );

  if (!drifted) {
    // Same winning strategy (it still resolves; only the page/signature changed or track records
    // ticked). Not a heal — but DO persist the re-ranked portfolio so track records accumulate.
    return {
      healed: false,
      fail: false,
      target: merged,
      note: "recipe unchanged (portfolio updated)",
    };
  }

  // A real heal (drift). Always surface it; persist only under auto; fail only under frozen.
  return {
    healed: true,
    fail: mode === "frozen",
    target: merged,
    note:
      mode === "auto"
        ? "healed: drift detected, recipe rewritten"
        : mode === "frozen"
          ? "healed at runtime: drift NOT persisted (--frozen) — run fails"
          : "healed in memory: drift NOT persisted (--no-lock-write)",
  };
}
