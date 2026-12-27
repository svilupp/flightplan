// Flightplan — the REAL browser-pilot adapter.
//
// `BrowserPilotDriver implements Driver`. This is the ONLY file (besides the type re-exports
// in `types.ts`/`index.ts`) that imports the browser-pilot runtime. It owns a Chrome
// CONNECTION lifecycle (not merely a page): Mode A attaches to a BYO/debug Chrome and
// detaches without killing it; Mode B launches its own Chrome via chrome-launcher and kills
// it on teardown. Canonical reference: PLAN.md §3 (lifecycle table, gotchas-as-defaults).

// Static imports use the portable graph. Native attach/launch/token hosts load
// the root entry lazily; Worker hosts supply an owner-held lease acquirer.
import {
  ActionDispatchUncertainError,
  type BorrowedBrowser,
  type EmitWsOptions as BpEmitWsOptions,
  type Browser,
  type BrowserLease,
  captureStateSignature as bpCaptureStateSignature,
  captureStructureSignature as bpCaptureStructureSignature,
  webmcpCall as bpWebmcpCall,
  webmcpList as bpWebmcpList,
  type CookieState,
  CookieStateError,
  captureCookieState,
  type Dialog,
  type ExpectNewPageOptions,
  getBrowserWebSocketUrl,
  getBuildProvenance,
  normalizeProviderSelector,
  type Page,
  restoreCookieState,
  type Step,
  TargetNotFoundError,
  TimeoutError,
} from "browser-pilot/core";
import { type JevVisualEvidence, validateVisualEvidence } from "../ai/vision-evidence.ts";
import type { AuthConfig, ConnectConfig } from "../config/types.ts";
import { createRedactor, type Redactor } from "../redaction/index.ts";
import { ambientEnv } from "../runtime.ts";
import {
  AuthStateUnavailableError,
  buildAttachConnectArgs,
  buildLaunchPlan,
  normalizeBrowserUrl,
  type ResolvedAttachConnectArgs,
  resolveAuthPlan,
} from "./connect-resolution.ts";
import { normalizeBatchResult } from "./dispatch-metadata.ts";
import { FrameContext, FrameContextError } from "./frame-context.ts";
import { KeyboardPreflightError } from "./keyboard.ts";
import { clickStep, NavigationFailure, pressStep, submitOptions } from "./navigation.ts";
import { InvalidSelectorError, normalizeSelectorArg } from "./normalize-selector.ts";
import { retrySnapshotConflict } from "./snapshot-retry.ts";
import { captureTargetContainers } from "./target-containers.ts";
import type {
  ActionOpts,
  BatchOptions,
  BatchResult,
  BrowserPilotProvenance,
  Driver,
  ElementState,
  EmitCommandOptions,
  EmitCommandResult,
  EvalOptions,
  EvalResult,
  FillOpts,
  GotoOpts,
  NativeDialogPolicy,
  NewPageExpectation,
  NewPageResult,
  PageHandle,
  PageSnapshot,
  PageStateObservation,
  RankedCandidate,
  RecordOpts,
  RefMap,
  ResolveAllOpts,
  ScreenshotOpts,
  SignatureOpts,
  SnapshotOpts,
  SubmitOpts,
  TypeOpts,
  WebMcpCallOptions,
  WebMcpCallResult,
  WebMcpListResult,
} from "./types.ts";

/** Native-dialog policy: how the driver answers `alert`/`confirm`/`beforeunload` dialogs. */
export type DialogPolicy = NativeDialogPolicy;

/**
 * Default actionability/click ceiling (ms) applied to every batch + single action when the
 * caller/step sets none. It BOUNDS browser-pilot's own ~30s actionability default so a
 * disabled/wrong leading selector fails fast (≈5s) and escalates instead of dead-hanging (the
 * measured admin-crud 30s L0 stall). Overridable per driver via `BrowserPilotDriverOptions`
 * (`[timeouts] action_ms`) and per action via a per-step `Step.timeout` (browser-pilot honors a
 * step's own timeout over the batch-level default).
 */
export const DEFAULT_ACTION_TIMEOUT_MS = 5000;
/**
 * Default client-side settle ceiling (ms) for `goto` and post-`press`
 * `waitForNavigation({ optional:true })` wait (`[timeouts] nav_ms`).
 */
export const DEFAULT_NAV_TIMEOUT_MS = 2000;
/** Default document-navigation ceiling, independent of optional navigation settling. */
export const DEFAULT_GOTO_TIMEOUT_MS = 30000;

/** Read the browser-pilot package/source/build identity without opening a browser connection. */
export function getBrowserPilotProvenance(): BrowserPilotProvenance {
  return getBuildProvenance();
}

/** Constructor options for `BrowserPilotDriver`. */
export interface BrowserPilotDriverOptions {
  /**
   * How to auto-respond to native dialogs so flows never hang (PLAN §8 risk #2). Default
   * `'dismiss'` (cancels confirms, rejects beforeunload — the safe choice for automation).
   * `'accept'` confirms/OKs them.
   */
  dialogPolicy?: DialogPolicy;
  /**
   * Default actionability/click timeout (ms) applied to every `batch()` + single action when the
   * caller/step sets none — the resolved `[timeouts] action_ms` (default
   * {@link DEFAULT_ACTION_TIMEOUT_MS} = 5000). It becomes the batch-level `BatchOptions.timeout`,
   * so it BOUNDS browser-pilot's ~30s actionability default (the measured 30s L0/click hang) while
   * a per-step `Step.timeout` still overrides it. The runner passes `config.timeouts.action_ms`.
   */
  actionTimeoutMs?: number;
  /**
   * Optional post-`goto`/modified-`press` settle timeout (ms) — `[timeouts] nav_ms` (default
   * {@link DEFAULT_NAV_TIMEOUT_MS} = 2000). The runner passes `config.timeouts.nav_ms`. Direct constructors
   * that omit gotoTimeoutMs also use an explicitly supplied navTimeoutMs for legacy document loading.
   */
  navTimeoutMs?: number;
  /** Document load ceiling; an explicit legacy navTimeoutMs is the fallback when absent. */
  gotoTimeoutMs?: number;
  /**
   * Author-declared EXTRA attribute names (`[resolve] attributes`, e.g. `data-cmd`) the deterministic
   * resolver may use as selector hooks (Fix 2 BONUS). The driver merges these into EVERY enriched
   * `snapshot({ attributes:true })` (as `attributeNames`) and every `resolveAll` (as `testIdAttributes`),
   * so a site-specific hook is surfaced + ranked WITHOUT any caller (L0/L1/AI) having to thread it.
   * Empty/absent → behaviour identical to before (only the built-in testid attributes). The runner
   * passes `config.resolve.attributes`.
   */
  resolveAttributes?: readonly string[];
  acquisitionContext?: { signal: AbortSignal; deadline?: number; generation?: string };
  /** Host acquisition seam. Called during connect(), after runner admission. */
  acquire?: (
    config: Extract<ConnectConfig, { mode: "hosted" | "session" }>,
    context?: BrowserPilotDriverOptions["acquisitionContext"],
  ) => Promise<DriverAcquisition>;
  /** Explicit environment values for hosted token mode. */
  providerEnv?: Record<string, string | undefined>;
}

/** Internal record of how the connection was acquired (drives teardown semantics). */
interface AttachConnection {
  kind: "attach";
  foreground: boolean;
  /** Exact targets created by this driver; reused user tabs are never owned. */
  openedTargetIds: string[];
}
/** Minimal shape of chrome-launcher's `LaunchedChrome` — enough for kill()/port. */
interface LaunchedChrome {
  port: number;
  kill(): void | Promise<void>;
}
interface LaunchConnection {
  kind: "launch";
  chrome: LaunchedChrome;
}
export interface DriverAcquisition {
  browser: Browser | BorrowedBrowser;
  page: Page;
  detach(): Promise<void>;
}
interface HostedConnection {
  kind: "hosted";
  detach(): Promise<void>;
}
type Connection = AttachConnection | LaunchConnection | HostedConnection;

/** Turn an owner lease into one driver acquisition; failures always detach. */
export async function acquireDriverLease(
  lease: BrowserLease,
  targetId?: string,
): Promise<DriverAcquisition> {
  try {
    const page = await lease.browser.page(undefined, targetId ? { targetId } : undefined);
    return { browser: lease.browser, page, detach: () => lease.detach() };
  } catch (error) {
    await lease.detach();
    throw error;
  }
}

/** Bound host acquisition even if a custom host ignores cancellation. */
function acquireWithinContext(
  pending: Promise<DriverAcquisition>,
  context: BrowserPilotDriverOptions["acquisitionContext"],
): Promise<DriverAcquisition> {
  if (!context) return pending;
  return new Promise((resolve, reject) => {
    let settled = false;
    let admissionError: Error | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      context.signal.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      admissionError = error;
      cleanup();
      reject(error);
    };
    const onAbort = () =>
      fail(
        context.signal.reason instanceof Error
          ? context.signal.reason
          : Object.assign(new Error("Hosted acquisition cancelled"), { code: "RUN_CANCELLED" }),
      );
    const timeoutError = () =>
      Object.assign(new Error("Hosted acquisition deadline exceeded"), { code: "RUN_TIMEOUT" });
    const timer =
      context.deadline === undefined
        ? undefined
        : setTimeout(() => fail(timeoutError()), Math.max(0, context.deadline - Date.now()));
    context.signal.addEventListener("abort", onAbort, { once: true });
    if (context.signal.aborted) onAbort();
    else if (context.deadline !== undefined && context.deadline <= Date.now()) fail(timeoutError());
    void pending.then(
      (acquisition) => {
        if (!settled && context.signal.aborted) onAbort();
        if (!settled && context.deadline !== undefined && context.deadline <= Date.now())
          fail(timeoutError());
        if (settled) {
          // The host owns late cleanup; keep its failure attached to the same
          // cancellation error so callers retain the exact cleanup identity.
          void Promise.resolve()
            .then(() => acquisition.detach())
            .catch((error) => {
              if (admissionError)
                Object.assign(admissionError, {
                  acquisitionCleanupError: error,
                  ...(error && typeof error === "object" && "providerCleanup" in error
                    ? { providerCleanup: error.providerCleanup }
                    : {}),
                });
            });
          return;
        }
        settled = true;
        cleanup();
        resolve(acquisition);
      },
      (error) => {
        if (!settled) fail(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** Socket selection failed before the driver attempted to send a frame. */
export class EmitPreflightError extends Error {}

/** Connect to a page and own its cleanup through `teardown()`. */
export class BrowserPilotDriver implements Driver {
  private readonly jevEvidenceChecks = new WeakMap<JevVisualEvidence, () => Promise<boolean>>();

  async validateJevEvidence(evidence: JevVisualEvidence): Promise<boolean> {
    try {
      return (await this.jevEvidenceChecks.get(evidence)?.()) ?? false;
    } catch {
      return false;
    }
  }

  private dialogPolicy: DialogPolicy;
  private dialogFailure: string | undefined;
  /**
   * Default actionability/click ceiling (ms) for batches + single actions (`[timeouts] action_ms`).
   * Public + readonly so callers/diagnostics can observe the EFFECTIVE ceiling the runner threaded
   * (an author's `[timeouts] action_ms` override, or {@link DEFAULT_ACTION_TIMEOUT_MS}).
   */
  readonly actionTimeoutMs: number;
  /**
   * Optional navigation settle ceiling (ms), from `[timeouts] nav_ms`.
   * Public + readonly for the same reason as {@link actionTimeoutMs}.
   */
  readonly navTimeoutMs: number;
  readonly gotoTimeoutMs: number;
  /**
   * Author-declared extra selector-hook attributes (`[resolve] attributes`), merged into every
   * enriched snapshot + resolveAll (Fix 2 BONUS). Readonly for diagnostics; empty by default.
   */
  readonly resolveAttributes: readonly string[];
  private browser: Browser | BorrowedBrowser | undefined;
  private readonly hostOptions: BrowserPilotDriverOptions;
  private activePage: Page | undefined;
  private connection: Connection | undefined;
  /** Active opt-in recording (set by `startRecording`, cleared by `stopRecording`). */
  private recording: RecordOpts | undefined;
  private readonly frameContexts = new WeakMap<Page, FrameContext>();
  private pageOperations: Promise<void> = Promise.resolve();
  /**
   * The extra HTTP headers most recently applied by {@link applyAuth}, if any. Headers are
   * per-CDP-session (unlike cookies, which are browser-wide), so a new page/popup target
   * (`expectNewPage`) does not inherit them — this cache lets the driver reapply them onto the
   * newly-switched-to page automatically, without the caller re-invoking `applyAuth`.
   */
  private lastAuthHeaders: Record<string, string> | undefined;

  constructor(options: BrowserPilotDriverOptions = {}) {
    this.hostOptions = options;
    this.dialogPolicy = options.dialogPolicy ?? "dismiss";
    this.actionTimeoutMs = options.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
    this.navTimeoutMs = options.navTimeoutMs ?? DEFAULT_NAV_TIMEOUT_MS;
    this.gotoTimeoutMs = options.gotoTimeoutMs ?? options.navTimeoutMs ?? DEFAULT_GOTO_TIMEOUT_MS;
    this.resolveAttributes = options.resolveAttributes ?? [];
  }

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  async connect(cfg: ConnectConfig): Promise<void> {
    if (this.browser) {
      throw new Error("BrowserPilotDriver.connect: already connected (call teardown first)");
    }
    if (cfg.mode === "attach") {
      await this.connectAttach(cfg);
    } else if (cfg.mode === "launch") {
      await this.connectLaunch(cfg);
    } else {
      if (cfg.mode === "hosted") normalizeProviderSelector(cfg.provider);
      if (cfg.mode === "session" && cfg.target_policy === "exact" && !cfg.target_id)
        throw new Error("exact target policy requires target_id");
      const context = this.hostOptions.acquisitionContext;
      if (
        context?.signal.aborted ||
        (context?.deadline !== undefined && context.deadline <= Date.now())
      )
        throw new Error("Hosted acquisition cancelled or deadline exceeded before allocation");
      let acquisition: DriverAcquisition;
      if (this.hostOptions.acquire)
        acquisition = await acquireWithinContext(this.hostOptions.acquire(cfg, context), context);
      else if (cfg.mode === "session")
        throw new Error(
          "Session mode requires a host acquirer resolving session_ref to an owner lease",
        );
      else {
        acquisition = await acquireWithinContext(
          (async () => {
            normalizeProviderSelector(cfg.provider);
            const env = this.hostOptions.providerEnv ?? ambientEnv();
            if (!env?.[cfg.account_id_env] || !env[cfg.api_token_env])
              throw new Error(
                "Hosted mode requires providerEnv or a host acquirer; credential values must stay in trusted host configuration",
              );
            const browser = await this.connectNative({
              provider: cfg.provider,
              signal: context?.signal,
              ...(context?.deadline === undefined
                ? {}
                : { timeout: context.deadline - Date.now() }),
              apiKey: env[cfg.api_token_env],
              cloudflare: { accountId: env[cfg.account_id_env] },
            });
            const detach = async () => {
              const cleanup = await browser.close();
              if (cleanup?.status === "cleanup_pending") {
                throw Object.assign(new Error("Provider cleanup remains pending"), {
                  providerCleanup: cleanup,
                });
              }
            };
            try {
              return {
                browser,
                page: await browser.page(),
                detach,
              };
            } catch (error) {
              try {
                await detach();
              } catch (cleanupError) {
                if (cleanupError instanceof Error && cleanupError.cause === undefined)
                  cleanupError.cause = error;
                throw cleanupError;
              }
              throw error;
            }
          })(),
          context,
        );
      }
      this.browser = acquisition.browser;
      this.activePage = acquisition.page;
      this.connection = { kind: "hosted", detach: () => acquisition.detach() };
      try {
        await this.installDialogHandler();
      } catch (error) {
        await this.teardown();
        throw error;
      }
    }
  }

  private async connectNative(
    options: Parameters<typeof import("browser-pilot")["connect"]>[0],
  ): Promise<Browser> {
    // Native capabilities are loaded only by native attach/launch/token hosts.
    // Worker hosts inject a portable acquirer and never reach this branch.
    const entry = "browser-pilot";
    const native: typeof import("browser-pilot") = await import(entry);
    return native.connect(options);
  }

  /** Mode A — attach to an existing/BYO Chrome; open a fresh tab; never kill on teardown. */
  private async connectAttach(cfg: Extract<ConnectConfig, { mode: "attach" }>): Promise<void> {
    // Resolve the ws URL per precedence: explicit wsUrl → browserURL → autodiscover.
    let resolvedWsUrl: string | undefined;
    if (cfg.wsUrl) {
      resolvedWsUrl = cfg.wsUrl;
    } else if (cfg.browserURL) {
      resolvedWsUrl = await getBrowserWebSocketUrl(normalizeBrowserUrl(cfg.browserURL));
    } // else: leave undefined → browser-pilot auto-discovers (may throw multiple-local-browsers)

    const args: ResolvedAttachConnectArgs = buildAttachConnectArgs(cfg, resolvedWsUrl);
    const browser = await this.connectNative(args);
    this.browser = browser;
    const openedTargetIds: string[] = [];
    this.connection = { kind: "attach", openedTargetIds, foreground: cfg.foreground === true };

    // Acquire a page. Never hijack the user's current tab: open a fresh one unless an
    // explicit targetUrl asks to reuse a matching tab.
    if (cfg.targetUrl) {
      this.activePage = await this.browser.page(undefined, { targetUrl: cfg.targetUrl });
    } else {
      // Register ownership before page initialization, which can fail after target creation.
      const { targetId } = await browser.cdpClient.send<{ targetId: string }>(
        "Target.createTarget",
        { url: "about:blank", background: true },
        null,
      );
      openedTargetIds.push(targetId);
      this.activePage = await browser.page(undefined, { targetId });
    }
    await this.installDialogHandler();
  }

  /** Mode B — launch our own Chrome, connect, own the full lifecycle (kill on teardown). */
  private async connectLaunch(cfg: Extract<ConnectConfig, { mode: "launch" }>): Promise<void> {
    const plan = buildLaunchPlan(cfg);
    const launchOpts: { chromeFlags: string[]; userDataDir?: string; chromePath?: string } = {
      chromeFlags: plan.chromeFlags,
    };
    if (plan.userDataDir) launchOpts.userDataDir = plan.userDataDir;
    if (plan.channel) launchOpts.chromePath = plan.channel; // channel→path is best-effort

    // Lazy computed-specifier import so bundling for non-Node targets (e.g. Workers) neither
    // resolves nor ships chrome-launcher. Only the IMPORT failure gets the "unavailable"
    // message — a real launch error (Chrome missing, port in use) must propagate as-is.
    let launch: (opts: typeof launchOpts) => Promise<LaunchedChrome>;
    try {
      const spec = "chrome-launcher";
      const ChromeLauncher = (await import(/* @vite-ignore */ spec)) as {
        launch(opts: typeof launchOpts): Promise<LaunchedChrome>;
      };
      launch = (o) => ChromeLauncher.launch(o);
    } catch (err) {
      throw new Error(
        "Local Chrome launch requires Node/Bun (chrome-launcher unavailable); use attach mode (wsUrl/cdpUrl) instead.",
        { cause: err },
      );
    }
    const chrome = await launch(launchOpts);
    // Cleanup owns Chrome as soon as launch succeeds, including failed discovery/connect.
    this.connection = { kind: "launch", chrome };
    const version = (await (
      await fetch(`http://127.0.0.1:${chrome.port}/json/version`)
    ).json()) as { webSocketDebuggerUrl: string };

    this.browser = await this.connectNative({
      provider: "generic",
      wsUrl: version.webSocketDebuggerUrl,
    });
    // Fresh launched Chrome → its single blank tab.
    this.activePage = await this.browser.page();
    await this.installDialogHandler();
  }

  /** Register the dialog handler so native alert/confirm/beforeunload never hang the flow. */
  private async installDialogHandler(): Promise<void> {
    if (!this.activePage) return;
    await this.activePage.onDialog(async (dialog: Dialog) => {
      const policy = this.dialogPolicy;
      if (policy === "accept") {
        await dialog.accept();
      } else if (policy === "dismiss") {
        await dialog.dismiss();
      } else {
        this.dialogFailure = `native ${dialog.type} dialog requires manual handling: ${dialog.message}`;
        // The pinned browser-pilot handler must settle the CDP dialog. Dismissing after recording
        // the failure preserves fail-closed behavior without leaving the browser hung.
        await dialog.dismiss();
      }
    });
  }

  setDialogPolicy(policy: NativeDialogPolicy): void {
    this.dialogPolicy = policy;
    this.dialogFailure = undefined;
  }

  /**
   * Apply `[config.auth]` (Cloudflare Access wiring — `cloudflare-access-auth` proposal, Slice 6)
   * to the active page. Resolves every `*_env` name against `env` via the pure
   * {@link resolveAuthPlan} (throws {@link AuthEnvVarMissingError} naming the var, never a value,
   * on an unset one), then applies the result: `page.setExtraHTTPHeaders()` for any literal/
   * `cf_access` headers-mode headers, and `page.setCookie()` for any literal cookies plus — for
   * `cf_access` in the default `"cookie"` mode — the cookie minted by browser-pilot's
   * `mintCfAccessJwt`. A rejected mint surfaces its error unchanged (it already omits secret
   * values). Applying an empty/undefined `auth` is a no-op (no CDP calls at all).
   *
   * Throws `AuthStateUnavailableError` (exactly the four codes `not_found`/`expired`/`empty`/
   * `nothing_restored`) when the `cookie_file`/`cookie_file_env` snapshot can't be used to
   * restore a session. With `cookie_save` on, the rest of `[config.auth]` (mint / headers /
   * literal cookies) is still applied before that error is thrown, so a fresh snapshot can be
   * captured after a successful run; with `cookie_save` off, it throws immediately and applies
   * nothing else. Other snapshot errors (`invalid_format`, `io_error`, …) are wrapped in a plain
   * `Error` naming the snapshot file, with the original error kept as `cause`.
   */
  async applyAuth(
    auth: AuthConfig | undefined,
    env: Record<string, string | undefined>,
    paths?: { flowDir?: string; cwd?: string },
  ): Promise<void> {
    if (!auth) return;
    const page = this.requirePage();
    const plan = resolveAuthPlan(auth, env, paths);
    // A recoverable restore failure (mapped to `AuthStateUnavailableError`) is remembered here
    // instead of thrown immediately when `cookie_save` is on: the rest of `[config.auth]` (mint /
    // headers / literal cookies) must still be applied before the run proceeds without the stale
    // snapshot, so a fresh one can be captured after a successful run. `cookie_save` off keeps the
    // old fail-fast behavior (throw immediately, apply nothing else).
    let deferredAuthStateError: unknown;

    if (plan.cookieFileRef) {
      if (typeof restoreCookieState !== "function") {
        throw new Error(
          "[config.auth] cookie_file/cookie_file_env requires browser-pilot's " +
            "restoreCookieState export, which the connected browser-pilot build does not " +
            "provide. Upgrade browser-pilot to use saved-auth-state restore.",
        );
      }
      const { loadCookieStateFile } = await this.loadCookieStateNodeAdapter();
      const ref = plan.cookieFileRef;
      let state: CookieState | undefined;
      try {
        state = await loadCookieStateFile(ref);
      } catch (err) {
        const mapped = mapCookieStateError(err, ref);
        if (mapped instanceof AuthStateUnavailableError && plan.cookieSave) {
          deferredAuthStateError = mapped;
        } else {
          throw mapped;
        }
      }
      if (state !== undefined) {
        try {
          await restoreCookieState(page, state);
        } catch (err) {
          const mapped = mapCookieStateError(err, ref);
          if (mapped instanceof AuthStateUnavailableError && plan.cookieSave) {
            deferredAuthStateError = mapped;
          } else {
            throw mapped;
          }
        }
      }
    }

    if (plan.cfAccessMint) {
      const nativeEntry = "browser-pilot";
      const { mintCfAccessJwt } = (await import(nativeEntry)) as typeof import("browser-pilot");
      const { cookie } = await mintCfAccessJwt(plan.cfAccessMint);
      plan.cookies.push(cookie);
    }

    if (Object.keys(plan.headers).length > 0) {
      await page.setExtraHTTPHeaders(plan.headers);
      this.lastAuthHeaders = plan.headers;
    }
    for (const cookie of plan.cookies) {
      await page.setCookie(cookie);
    }

    if (deferredAuthStateError !== undefined) throw deferredAuthStateError;
  }

  /**
   * Capture the active page's cookie state and persist (overwrite) it to `filePath`, per
   * `Driver.saveAuthState`. Feature-detects browser-pilot's `captureCookieState` (throws a clear
   * upgrade error when unavailable, matching the `applyAuth` cookie-restore path) and loads the
   * Node-only file adapter lazily (see {@link loadCookieStateNodeAdapter}) so non-Node hosts never
   * pull it into their bundle. Never returns cookie values — only the path and a count.
   */
  async saveAuthState(filePath: string): Promise<{ path: string; cookieCount: number }> {
    const page = this.requirePage();
    if (typeof captureCookieState !== "function") {
      throw new Error(
        "[config.auth] cookie_save requires browser-pilot's captureCookieState export, " +
          "which the connected browser-pilot build does not provide. Upgrade browser-pilot to " +
          "use saved-auth-state capture.",
      );
    }
    const { saveCookieStateFile } = await this.loadCookieStateNodeAdapter();
    const state = await captureCookieState(page);
    const result = await saveCookieStateFile(filePath, state, { overwrite: true });
    return { path: result.path, cookieCount: state.cookies.length };
  }

  /**
   * Lazily load `browser-pilot/adapters/node`'s cookie-state file helpers via a
   * computed-specifier dynamic import — mirroring the chrome-launcher pattern in
   * {@link connectLaunch} — so a static import never lands in a non-Node bundle (the
   * worker-bundle fitness gate would fail otherwise). Only the IMPORT failure gets the
   * "unavailable" message; a real load/save failure (bad file, IO error) propagates as-is.
   */
  private async loadCookieStateNodeAdapter(): Promise<{
    loadCookieStateFile: (ref: string) => Promise<CookieState>;
    saveCookieStateFile: (
      ref: string,
      state: CookieState,
      opts?: { overwrite?: boolean },
    ) => Promise<{ path: string }>;
  }> {
    try {
      const spec = "browser-pilot/adapters/node";
      const adapter = (await import(/* @vite-ignore */ spec)) as {
        loadCookieStateFile: (ref: string) => Promise<CookieState>;
        saveCookieStateFile: (
          ref: string,
          state: CookieState,
          opts?: { overwrite?: boolean },
        ) => Promise<{ path: string }>;
      };
      return adapter;
    } catch (err) {
      throw new Error(
        "[config.auth] cookie_file requires a Node/Bun host (browser-pilot/adapters/node " +
          `unavailable): ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }

  async expectNewPage(
    expectation: NewPageExpectation,
    action: () => Promise<unknown>,
  ): Promise<NewPageResult> {
    const browser = this.browser;
    const active = this.activePage;
    if (!browser || !active || !("expectNewPage" in browser)) {
      return {
        matched: false,
        reason:
          browser && active
            ? "borrowed browser does not support new-page expectations"
            : "browser is not connected",
      };
    }

    // browser-pilot owns the target-created/info-changed race. It arms listeners before the
    // trigger, rejects pre-existing targets, keeps delayed about:blank candidates pending, and
    // returns a separately pinned Page. The callback is the sole dispatch owner: this method never
    // invokes it again after an observation failure.
    const openerTargetId = expectation.openerTargetId ?? expectation.opener ?? active.targetId;
    const options: ExpectNewPageOptions = {
      ...(openerTargetId !== undefined ? { openerTargetId } : {}),
      type: expectation.type ?? "page",
      ...(expectation.url !== undefined ? { url: expectation.url } : {}),
      ...(expectation.title !== undefined ? { title: expectation.title } : {}),
      ...(expectation.timeoutMs !== undefined ? { timeout: expectation.timeoutMs } : {}),
    };

    try {
      const popup = await browser.expectNewPage(action, options);
      const targetProvenance = popup.getTargetProvenance();
      if (expectation.targetId !== undefined && popup.targetId !== expectation.targetId) {
        return {
          matched: false,
          targetId: popup.targetId,
          ...(targetProvenance.type !== undefined ? { type: targetProvenance.type } : {}),
          opener: targetProvenance.openerTargetId ?? openerTargetId,
          openerTargetId: targetProvenance.openerTargetId ?? openerTargetId,
          ...(targetProvenance.url !== undefined ? { url: targetProvenance.url } : {}),
          ...(targetProvenance.title !== undefined ? { title: targetProvenance.title } : {}),
          reason:
            `new page ${JSON.stringify(popup.targetId)} did not match targetId ` +
            JSON.stringify(expectation.targetId),
        };
      }

      if (
        this.connection?.kind === "attach" &&
        (targetProvenance.openerTargetId ?? openerTargetId) === active.targetId
      )
        this.connection.openedTargetIds.push(popup.targetId);

      // Switch only after the dependency has attached and initialized the pinned popup. All
      // subsequent Driver operations therefore target the matched popup, while the opener's page
      // session remains intact inside browser-pilot.
      this.activePage = popup;
      await this.installDialogHandler();
      // Headers are per-CDP-session: the popup's fresh page session does not inherit the opener's
      // `Network.setExtraHTTPHeaders`, so reapply the last-applied auth headers here (cookies are
      // browser-wide and need no reapplication). Best-effort: an auth-header reapply failure must
      // not turn an otherwise-successful popup observation into a hard error.
      if (this.lastAuthHeaders) {
        try {
          await popup.setExtraHTTPHeaders(this.lastAuthHeaders);
        } catch {
          // non-fatal — the popup is still usable without the reapplied headers.
        }
      }
      const matchedOpener = targetProvenance.openerTargetId ?? openerTargetId;
      return {
        matched: true,
        targetId: popup.targetId,
        ...(targetProvenance.type !== undefined ? { type: targetProvenance.type } : {}),
        ...(targetProvenance.url !== undefined ? { url: targetProvenance.url } : {}),
        ...(targetProvenance.title !== undefined ? { title: targetProvenance.title } : {}),
        ...(matchedOpener !== undefined
          ? { opener: matchedOpener, openerTargetId: matchedOpener }
          : {}),
      };
    } catch (error) {
      // A declared popup that was not observed is an observation failure, not a second chance to
      // dispatch. Preserve genuine trigger/harness errors for the runner's existing error path.
      if (!(error instanceof TargetNotFoundError)) throw error;
      return {
        matched: false,
        ...(openerTargetId !== undefined ? { opener: openerTargetId, openerTargetId } : {}),
        reason: error.message,
      };
    }
  }

  provenance(): BrowserPilotProvenance {
    return this.browser && "provenance" in this.browser
      ? this.browser.provenance
      : getBrowserPilotProvenance();
  }

  async pageState(): Promise<PageStateObservation> {
    const browser = this.browser;
    const active = this.activePage;
    if (!browser || !active) return {};
    const targets = await browser.listTargets();
    return {
      activeTargetId: active.targetId,
      popupCount: targets.filter((target) => target.targetId !== active.targetId).length,
      ...(this.dialogFailure ? { dialogOpen: true } : {}),
    };
  }

  async page(): Promise<PageHandle> {
    return this.requirePage();
  }

  /**
   * Clear the current origin's client-side state (localStorage + sessionStorage + cookies) for
   * per-run/per-scenario ISOLATION. Best-effort and defensive: each clear is attempted independently
   * and a failure of one (or no active page) never throws — isolation must not break a run. Uses
   * browser-pilot's `clearLocalStorage`/`clearSessionStorage`/`clearCookies`.
   */
  async clearBrowserState(): Promise<void> {
    const page = this.activePage;
    if (!page) return;
    try {
      await page.clearLocalStorage();
    } catch {
      /* origin may deny storage access; non-fatal */
    }
    try {
      await page.clearSessionStorage();
    } catch {
      /* non-fatal */
    }
    try {
      await page.clearCookies();
    } catch {
      /* non-fatal */
    }
  }

  async teardown(): Promise<void> {
    const conn = this.connection;
    const browser = this.browser;
    try {
      if (conn?.kind === "attach" && browser && "cdpClient" in browser) {
        // Failed/undeclared popup observations still leave targets owned by our opener.
        // Resolve descendants before closing parents; unrelated and reused tabs stay intact.
        const owned = new Set(conn.openedTargetIds);
        try {
          const { targetInfos } = await browser.cdpClient.send<{
            targetInfos: Array<{ targetId: string; openerId?: string; type: string }>;
          }>("Target.getTargets", {}, null, { timeout: 5000 });
          let changed = true;
          while (changed) {
            changed = false;
            for (const target of targetInfos) {
              if (
                target.type === "page" &&
                target.openerId &&
                owned.has(target.openerId) &&
                !owned.has(target.targetId)
              ) {
                owned.add(target.targetId);
                changed = true;
              }
            }
          }
        } catch {
          // A broken connection must not prevent cleanup of already-known targets.
        }
        for (const targetId of [...owned].reverse()) {
          try {
            await browser.cdpClient.send("Target.closeTarget", { targetId }, null, {
              timeout: 5000,
            });
          } catch {
            // tab may already be gone; non-fatal
          }
        }
      }
      if (conn?.kind === "hosted") await conn.detach();
      else if (browser && "disconnect" in browser) {
        try {
          await browser.disconnect(); // drops our CDP socket
        } catch {
          // socket may already be dead (Chrome crashed); non-fatal — chrome.kill() must still run
        }
      }
      if (conn?.kind === "launch") {
        try {
          await conn.chrome.kill();
        } catch {
          // process may already be gone; non-fatal
        }
      }
    } finally {
      if (this.activePage) this.frameContexts.delete(this.activePage);
      this.browser = undefined;
      this.activePage = undefined;
      this.connection = undefined;
      this.pageOperations = Promise.resolve();
      this.lastAuthHeaders = undefined;
    }
  }

  // -------------------------------------------------------------------------
  // navigation
  // -------------------------------------------------------------------------

  async goto(url: string, opts?: GotoOpts): Promise<void> {
    return this.withPage((page) => this.navigate(page, url, opts));
  }

  private async navigate(page: Page, url: string, opts?: GotoOpts): Promise<void> {
    // browser-pilot's `goto` accepts only ActionOptions (timeout/optional); it awaits the load
    // event internally. Always pass the driver's navigation ceiling so the raw CDP
    // Page.navigate command is bounded by `[timeouts].nav_ms` even when the runner calls
    // driver.goto(url) without per-step options.
    const timeout = opts?.timeout ?? this.gotoTimeoutMs;
    try {
      await page.goto(url, { timeout });
    } catch (cause) {
      // A rejected CDP command (for example an invalid URL) must not be rescued by
      // postconditions that still describe the previous page. Only uncertain outcomes qualify.
      if (
        !(cause instanceof ActionDispatchUncertainError) &&
        !(cause instanceof TimeoutError) &&
        !(cause instanceof Error && /timed?\s*out|timeout|outcome unknown/i.test(cause.message))
      )
        throw cause;
      throw new NavigationFailure(cause, timeout);
    }
    // A step's document timeout never extends the optional client-side settle window.
    if (opts?.waitForNavigation ?? true) {
      try {
        await page.waitForNavigation({ optional: true, timeout: this.navTimeoutMs });
      } catch (cause) {
        throw new NavigationFailure(cause, this.navTimeoutMs, "settle");
      }
    }
    // A top-level navigation resets any frame context (browser-pilot resets its own frame state on
    // navigation); drop our re-entry selector so a later snapshot never tries to re-enter a frame
    // that no longer exists (PLAN frame-scoping: goto returns to the top document).
    this.frameContexts.get(page)?.reset();
  }

  async extract(spec: import("./extract.ts").ExtractionSpec): Promise<unknown> {
    const { extractionExpression, validateExtraction } = await import("./extract.ts");
    const before = await this.pageState();
    const documentBefore = await this.evaluateExpression(
      "({ url: location.href, timeOrigin: performance.timeOrigin })",
    );
    const result = await this.evaluateExpression(extractionExpression(spec));
    const documentAfter = await this.evaluateExpression(
      "({ url: location.href, timeOrigin: performance.timeOrigin })",
    );
    const after = await this.pageState();
    if (
      JSON.stringify(before) !== JSON.stringify(after) ||
      JSON.stringify(documentBefore) !== JSON.stringify(documentAfter)
    )
      throw new Error("extract page identity changed");
    if (result && typeof result === "object" && "__flightplanExtractionError" in result)
      throw new Error(String(result.__flightplanExtractionError));
    validateExtraction(result, spec);
    return result;
  }
  async documentIdentity(): Promise<string> {
    return JSON.stringify({
      page: await this.pageState(),
      frame: this.currentFrame(),
      document: await this.evaluateExpression(
        "({ url: location.href, timeOrigin: performance.timeOrigin })",
      ),
    });
  }
  async extractionCandidates(
    selector: string,
  ): Promise<import("./extract.ts").ExtractionCandidate[]> {
    const { extractionCandidatesExpression } = await import("./extract.ts");
    return (await this.evaluateExpression(
      extractionCandidatesExpression(selector),
    )) as import("./extract.ts").ExtractionCandidate[];
  }

  async currentUrl(): Promise<string> {
    return this.inSelectedFrame((page, frame) =>
      frame.id ? frame.read(() => page.evaluate<string>("location.href")) : page.url(),
    );
  }

  // -------------------------------------------------------------------------
  // frame switching (same-origin iframe / OOPIF context)
  // -------------------------------------------------------------------------

  /** Enter the iframe in the current document and retain its identity for later operations. */
  async switchToFrame(selector: string | string[]): Promise<boolean> {
    return this.withPage((_page, frame) => frame.enter(normalizeSelectorArg(selector)));
  }

  /** Return to the top document (browser-pilot's `Page.switchToMain`). */
  async switchToMain(): Promise<void> {
    return this.withPage((_page, frame) => frame.leave());
  }

  /** The flow's selected frame, including during a temporary main-document read. */
  currentFrame(): string | null {
    const page = this.activePage;
    return page
      ? (this.frameContexts.get(page)?.selector ?? page.getCurrentFrame?.() ?? null)
      : null;
  }

  // -------------------------------------------------------------------------
  // page operations
  // -------------------------------------------------------------------------

  async snapshot(opts?: SnapshotOpts): Promise<PageSnapshot> {
    // Phase 7 Change 3a: `attributes` is now a REAL browser-pilot 0.1.0 `SnapshotOptions` field.
    // When set, bp enriches each `interactiveElements[]` with real DOM `attributes`
    // (data-testid/id/class/name/type/…). We forward only the options the caller asked for, so
    // the default path (no roles/attributes) is byte-identical to before the bump.
    const bpOpts: { roles?: string[]; attributes?: boolean; attributeNames?: string[] } = {};
    if (opts?.roles) bpOpts.roles = opts.roles;
    if (opts?.attributes) bpOpts.attributes = true;
    // Merge author-declared `[resolve] attributes` with any caller-supplied `attributeNames` so a
    // hook like `data-cmd` is surfaced on EVERY enriched snapshot (L0/L1/AI) without the caller
    // threading it (Fix 2 BONUS). Only forwarded when attribute enrichment is on.
    if (bpOpts.attributes) {
      const names = dedupeAttributeNames(this.resolveAttributes, opts?.attributeNames);
      if (names.length > 0) bpOpts.attributeNames = names;
    }
    return this.withPage((page, frame) => {
      const scope = opts?.scope ?? (opts?.attributes ? "main" : "current");
      if (scope === "current" && frame.selector !== null) {
        return retrySnapshotConflict(
          async () => {
            await frame.ensureSelected();
            this.admitPageOperation(page);
            return frame.snapshot(opts?.roles);
          },
          this.hostOptions.acquisitionContext,
          opts?.retryTimeoutMs,
        );
      }
      return frame.inMain(() =>
        retrySnapshotConflict(
          async () => {
            const snapshot = await (Object.keys(bpOpts).length > 0
              ? page.snapshot(bpOpts)
              : page.snapshot());
            if (opts?.targetContainers) await captureTargetContainers(page, snapshot);
            return snapshot;
          },
          this.hostOptions.acquisitionContext,
          opts?.retryTimeoutMs,
        ),
      );
    });
  }

  async resolveAll(intent: string, opts?: ResolveAllOpts): Promise<RankedCandidate[]> {
    // Phase 7 Change 3: delegate to browser-pilot 0.1.0's native `page.resolveAll`. Options map
    // 1:1 to bp's (our `strategies` is the shared `Strategy` union = bp's `CandidateStrategy`;
    // our `snapshot` is the re-exported bp `PageSnapshot`), so we pass them straight through.
    // Merge author-declared `[resolve] attributes` into `testIdAttributes` so the native ranker
    // turns a unique hook value (`data-cmd="c2"`) into a high-confidence deterministic candidate,
    // again without any caller threading it (Fix 2 BONUS).
    const mergedNames = dedupeAttributeNames(this.resolveAttributes, opts?.testIdAttributes);
    const effectiveOpts =
      mergedNames.length > 0 ? { ...opts, testIdAttributes: mergedNames } : opts;
    const ranked = await this.withPage((page, frame) =>
      frame.inMain(() =>
        retrySnapshotConflict(
          () => (effectiveOpts ? page.resolveAll(intent, effectiveOpts) : page.resolveAll(intent)),
          this.hostOptions.acquisitionContext,
        ),
      ),
    );
    // Map bp's `RankedCandidate` into the driver boundary shape field-for-field so the boundary
    // never leaks bp's type identity (the `_RankedCandidateMatchesBp` guard keeps this total).
    return ranked.map((c) => ({
      ref: c.ref,
      role: c.role,
      name: c.name,
      selector: c.selector,
      strategy: c.strategy,
      score: c.score,
    }));
  }

  /**
   * Inspect the live-DOM state of an arbitrary `selector`, delegating straight to
   * browser-pilot's `Page.elementState`. The returned `ElementState` is the re-exported bp
   * shape (`exists`/`visible`/`count`/`text`/`boundingBox`), so it passes through 1:1 — the
   * assertion engine reads it to resolve synthetic/CSS selectors the AX snapshot can't surface.
   */
  async elementState(selector: string): Promise<ElementState> {
    return this.inSelectedFrame((page, frame) =>
      frame.read(() => this.readElementState(page, selector)),
    );
  }

  private async readElementState(page: Page, selector: string): Promise<ElementState> {
    const normalized = normalizeSelectorArg(selector);
    // BP 0.8 treats CSS syntax errors as no matches. Validate syntax before an absence check.
    const scoped =
      /^within\(\s*([\s\S]+?)\s*\)\s+(?:role:|text:)/.exec(normalized) ??
      /^([\s\S]+?)\s*>>\s*(?:role:|text:)/.exec(normalized);
    const css = scoped?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2") ?? normalized;
    if (scoped || /^css:/i.test(selector.trim()) || !/^(?:role:|text:)/.test(normalized)) {
      const valid = await page.evaluate<boolean>(`(() => {
        try { document.createDocumentFragment().querySelector(${JSON.stringify(css)}); return true; }
        catch { return false; }
      })()`);
      if (valid !== true)
        throw new InvalidSelectorError(`Invalid CSS selector ${JSON.stringify(normalized)}`);
    }
    return page.elementState(normalized);
  }

  /**
   * Probe which browsing context a plain CSS `selector` matches in (main document vs a same-origin
   * iframe vs nowhere reachable), delegating to browser-pilot's `Page.locateSelectorFrame`. Used by
   * L1's iframe mis-resolution guard on the failure path only (one `Runtime.evaluate`). Any bp shape
   * that predates the method degrades to `'none'` (defensive) so the guard never throws.
   */
  async locateSelectorFrame(selector: string): Promise<"main" | "iframe" | "none"> {
    return this.inSelectedFrame(async (page) => {
      if (typeof page.locateSelectorFrame !== "function") return "none";
      return page.locateSelectorFrame(normalizeSelectorArg(selector));
    });
  }

  async batch(steps: Step[], opts?: BatchOptions): Promise<BatchResult> {
    try {
      return await this.inSelectedFrame((page) => this.batchOnPage(page, steps, opts));
    } catch (error) {
      if (error instanceof FrameContextError) return failedBatchBeforeInput(steps, error);
      throw error;
    }
  }

  private async batchOnPage(page: Page, steps: Step[], opts?: BatchOptions): Promise<BatchResult> {
    if (
      this.connection?.kind === "attach" &&
      steps.some((step) => step.action === "press" || step.action === "shortcut")
    ) {
      try {
        // A single batch call cannot recheck focus between its actions. Reject before any
        // earlier click can dispatch; splitting would destroy the batch's receipt semantics.
        if (steps.length !== 1)
          throw new KeyboardPreflightError(
            "Raw attach requires keyboard actions in separate steps.",
          );
        await this.prepareKeyboard(page);
      } catch (error) {
        if (!(error instanceof KeyboardPreflightError)) throw error;
        return failedBatchBeforeInput(steps, error);
      }
    }
    // DRIVER DEFAULT: any navigating step (click/submit/press) that did not set
    // `waitForNavigation` is defaulted to `true` so browser-pilot's `'auto'` never leaks.
    // Also normalize each step's `selector` (strip Flightplan's `css:` authoring prefix) so a
    // batch authored with Flightplan selector conventions reaches browser-pilot in a form it
    // understands — the same rewrite the single-action methods apply. Native role bracket syntax
    // is preserved because browser-pilot 0.1.0 supports it directly.
    const settled = steps.map((s) => {
      const step = withNavigationDefault(s);
      return step.selector === undefined
        ? step
        : { ...step, selector: normalizeSelectorArg(step.selector) };
    });
    // BOUND THE ACTIONABILITY WAIT (fixes the measured 30s L0/L1 hang): default the batch-level
    // `timeout` to the configured action ceiling (5000) so browser-pilot's ~30s default never
    // applies to the L0 replay / L1 race / any batch. A per-step `Step.timeout` still WINS (bp
    // reads `step.timeout ?? batchTimeout`), so a slow step's own `timeout_ms` overrides this.
    // OPT-IN RECORDING (Phase 5, Unit F): when a recording session is active, enable
    // browser-pilot's screenshot-frame `record` mode so per-step frames + a `recording.json`
    // manifest land in the recording dir. A caller that already passed an explicit `record`/
    // `timeout` wins (we only fill the gaps).
    const effective: BatchOptions = { ...opts };
    if (effective.timeout === undefined) effective.timeout = this.actionTimeoutMs;
    if (this.recording && effective.record === undefined) {
      effective.record = { outputDir: this.recording.dir };
    }
    const result = await page.batch(settled, effective);
    const normalized = normalizeBatchResult(result);
    // BP 0.8 can exhaust the CDP action deadline before returning the last actionability
    // check. Recover the cover for diagnostics with a read, after input has been refused.
    const rejected = normalized.steps[0];
    if (
      settled.length === 1 &&
      rejected?.dispatchState === "not_dispatched" &&
      rejected.error === "Action deadline exceeded before dispatch" &&
      page.getCurrentFrame() === null
    ) {
      const value = settled[0]?.selector;
      const selector = typeof value === "string" ? value : value?.[0];
      if (selector) {
        const diagnostic = await page.diagnose(selector).catch(() => undefined);
        const cover =
          diagnostic && "interactivity" in diagnostic
            ? diagnostic.interactivity.coveringElement
            : undefined;
        if (cover) {
          rejected.failureReason = "covered";
          rejected.coveringElement = {
            tag: cover.tagName,
            ...(cover.id ? { id: cover.id } : {}),
            ...(cover.className ? { className: cover.className } : {}),
          };
        }
      }
    }
    if (this.dialogFailure) {
      const failure = this.dialogFailure;
      this.dialogFailure = undefined;
      return {
        ...normalized,
        success: false,
        steps: normalized.steps.map((step) => ({
          ...step,
          success: false,
          outcomeStatus: "failed",
          retrySafe: false,
          retryReason: failure,
        })),
      };
    }
    return normalized;
  }

  // --- single actions ---

  async click(sel: string | string[], opts?: ActionOpts): Promise<boolean> {
    // Route through a one-step batch so `waitForNavigation` (default true) is honoured —
    // single-action `page.click` has no such option (its ActionOptions lacks the field). The
    // batch-level `timeout` bounds the actionability wait to the action ceiling (5000, not bp's
    // ~30s); `clickStep` still sets a per-step `Step.timeout` from `opts.timeout`, which wins.
    return this.inSelectedFrame(async (page) => {
      const result = await page.batch([clickStep(normalizeSelectorArg(sel), opts)], {
        timeout: this.actionTimeoutMs,
      });
      return firstStepSucceeded(result);
    });
  }

  async fill(sel: string | string[], value: string, opts?: FillOpts): Promise<boolean> {
    const fillOpts: {
      timeout?: number;
      optional?: boolean;
      blur?: boolean;
      verify?: boolean | "exact" | "normalized";
    } = {
      timeout: opts?.timeout ?? this.actionTimeoutMs,
    };
    if (opts?.optional !== undefined) fillOpts.optional = opts.optional;
    if (opts?.blur !== undefined) fillOpts.blur = opts.blur;
    if (opts?.verify !== undefined) fillOpts.verify = opts.verify;
    return this.inSelectedFrame((page) => page.fill(normalizeSelectorArg(sel), value, fillOpts));
  }

  async type(sel: string | string[], text: string, opts?: TypeOpts): Promise<boolean> {
    const typeOpts: { timeout?: number; optional?: boolean; blur?: boolean; delay?: number } = {
      timeout: opts?.timeout ?? this.actionTimeoutMs,
    };
    if (opts?.optional !== undefined) typeOpts.optional = opts.optional;
    if (opts?.blur !== undefined) typeOpts.blur = opts.blur;
    if (opts?.delay !== undefined) typeOpts.delay = opts.delay;
    return this.inSelectedFrame((page) => page.type(normalizeSelectorArg(sel), text, typeOpts));
  }

  async select(
    sel: string | string[],
    value: string | string[],
    opts?: ActionOpts,
  ): Promise<boolean> {
    const actionOpts = passThroughActionOpts(opts, this.actionTimeoutMs);
    return this.inSelectedFrame((page) =>
      page.select(normalizeSelectorArg(sel), value, actionOpts),
    );
  }

  async check(sel: string | string[], opts?: ActionOpts): Promise<boolean> {
    return this.inSelectedFrame((page) =>
      page.check(normalizeSelectorArg(sel), passThroughActionOpts(opts, this.actionTimeoutMs)),
    );
  }

  async hover(sel: string | string[], opts?: ActionOpts): Promise<boolean> {
    return this.inSelectedFrame((page) =>
      page.hover(normalizeSelectorArg(sel), passThroughActionOpts(opts, this.actionTimeoutMs)),
    );
  }

  private async prepareKeyboard(page: Page): Promise<void> {
    if (this.connection?.kind !== "attach") return;
    try {
      // This method is reached through the guarded action boundary, after approval.
      if (this.connection.foreground) await page.cdpClient.send("Page.bringToFront");
      // Chrome may acknowledge activation before its focus event reaches the renderer.
      const checks = this.connection.foreground ? 10 : 1;
      for (let attempt = 0; attempt < checks; attempt++) {
        const ready = await page.evaluate<boolean>(
          'document.visibilityState === "visible" && document.hasFocus()',
        );
        if (ready === true) return;
        if (attempt + 1 < checks) await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } catch {
      throw new KeyboardPreflightError("Could not verify keyboard focus; no key was sent.");
    }
    throw new KeyboardPreflightError(
      "Selected tab is not visible and focused; focus it or set [config.connect] foreground = true. No key was sent.",
    );
  }

  async press(
    key: string,
    opts?: { modifiers?: Array<"Control" | "Shift" | "Alt" | "Meta"> },
  ): Promise<boolean> {
    // Route through batch so navigation settles (Enter often submits). `page.press` returns
    // void and never settles navigation; the one-step batch gives us both a boolean and the
    // forced `waitForNavigation`. Modifiers (if any) are applied via the direct press first.
    return this.inSelectedFrame(async (page) => {
      await this.prepareKeyboard(page);
      if (opts?.modifiers && opts.modifiers.length > 0) {
        await page.press(key, { modifiers: opts.modifiers });
        await page.waitForNavigation({ optional: true, timeout: this.navTimeoutMs });
        return true;
      }
      const result = await page.batch([pressStep(key, true)], { timeout: this.actionTimeoutMs });
      return firstStepSucceeded(result);
    });
  }

  async submit(sel?: string | string[], opts?: SubmitOpts): Promise<boolean> {
    const sopts = submitOptions(opts);
    // Bound submit's actionability wait to the action ceiling (5000) when the caller set none.
    if (sopts.timeout === undefined) sopts.timeout = this.actionTimeoutMs;
    // browser-pilot's submit signature requires a selector; when none is given, submit the
    // ambient form via the empty-string selector (browser-pilot resolves the active form).
    const selector = sel === undefined ? "" : normalizeSelectorArg(sel);
    return this.inSelectedFrame((page) => page.submit(selector, sopts));
  }

  // --- emit (WebSocket command injection) ---

  /**
   * Delegate to browser-pilot's `page.emitMessage` (>=0.2.0). Feature-detected: a `Page` from an
   * older browser-pilot lacks `emitMessage`, and this throws a clear upgrade error rather than
   * silently misbehaving. Only a socket-selection error proves that the send never started.
   */
  async emitCommand(opts: EmitCommandOptions): Promise<EmitCommandResult> {
    return this.inSelectedFrame(
      async (
        page: Page & {
          emitMessage?(payload: string, options?: BpEmitWsOptions): Promise<EmitCommandResult>;
        },
      ) => {
        if (typeof page.emitMessage !== "function") {
          throw new EmitPreflightError(
            "emit step requires browser-pilot >=0.2.0 (page.emitMessage is not available on the " +
              "connected browser-pilot Page) — upgrade the pinned browser-pilot dependency.",
          );
        }
        const { channel: _channel, payload, ...wsOpts } = opts;
        try {
          return await page.emitMessage(payload, wsOpts);
        } catch (error) {
          if (error instanceof Error && error.name === "EmitTargetError")
            throw new EmitPreflightError(error.message, { cause: error });
          throw error;
        }
      },
    );
  }

  // --- WebMCP tool invocation ---

  /**
   * Discover and invoke one exact WebMCP tool on the active page. Discovery is performed here
   * before delegating to browser-pilot's call helper so a missing/ambiguous/unapproved tool is
   * classified as a clean preflight failure. Once the helper is entered, any rejection is
   * conservatively classified as uncertain because the page may already have started executing
   * the tool and WebMCP exposes no dispatch receipt.
   */
  async webmcpCall(opts: WebMcpCallOptions): Promise<WebMcpCallResult> {
    return this.inSelectedFrame((page) => this.callPageTool(page, opts));
  }

  private async callPageTool(page: Page, opts: WebMcpCallOptions): Promise<WebMcpCallResult> {
    const fromOrigins = [
      ...new Set([...(opts.fromOrigins ?? []), ...(opts.origin ? [opts.origin] : [])]),
    ];
    let listed: WebMcpListResult;
    try {
      listed = await bpWebmcpList(page, fromOrigins);
    } catch (error) {
      return {
        ok: false,
        phase: "preflight",
        dispatchState: "not_dispatched",
        retrySafe: true,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (!listed.status.available) {
      return {
        ok: false,
        phase: "preflight",
        dispatchState: "not_dispatched",
        retrySafe: true,
        status: listed.status,
        error: `WebMCP is unavailable on ${listed.status.url}${
          listed.status.reason ? `: ${listed.status.reason}` : "."
        }`,
      };
    }
    const matching = listed.tools.filter(
      (tool) =>
        tool.name === opts.tool && (opts.origin === undefined || tool.origin === opts.origin),
    );
    if (matching.length === 0) {
      return {
        ok: false,
        phase: "preflight",
        dispatchState: "not_dispatched",
        retrySafe: true,
        status: listed.status,
        error:
          "WebMCP tool " +
          JSON.stringify(opts.tool) +
          " was not found on " +
          listed.status.url +
          ".",
      };
    }
    if (matching.length > 1 && opts.origin === undefined) {
      return {
        ok: false,
        phase: "preflight",
        dispatchState: "not_dispatched",
        retrySafe: true,
        status: listed.status,
        error:
          "WebMCP tool " +
          JSON.stringify(opts.tool) +
          " is exposed by multiple origins; set origin to select one exactly.",
      };
    }
    const tool = matching[0]!;
    if (!opts.allowMutation && tool.annotations?.readOnlyHint !== true) {
      return {
        ok: false,
        phase: "preflight",
        dispatchState: "not_dispatched",
        retrySafe: true,
        status: listed.status,
        tool,
        error:
          "WebMCP tool " +
          JSON.stringify(opts.tool) +
          ' is not marked read-only; set effect = "idempotent" or "at_most_once" to acknowledge mutation.',
      };
    }
    try {
      const called = await bpWebmcpCall(page, opts.tool, opts.input, {
        ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
        ...(fromOrigins.length > 0 ? { fromOrigins } : {}),
        allowMutation: opts.allowMutation,
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      });
      return {
        ok: true,
        phase: "invoke",
        dispatchState: "dispatched",
        retrySafe: false,
        tool: called.tool,
        result: called.result,
        status: listed.status,
      };
    } catch (error) {
      return {
        ok: false,
        phase: "invoke",
        dispatchState: "uncertain",
        retrySafe: false,
        status: listed.status,
        tool,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // --- eval (escape-hatch JS execution) ---

  /**
   * Enter `opts.frame` (if given), run `opts.script` via browser-pilot's `Page.evaluate` — which
   * routes to the active OOPIF child session when one is switched into, unlike the element verbs
   * that cannot yet resolve a SELECTOR inside a real cross-origin child session — then restore
   * whatever frame context was active before the call (this is a one-shot escape hatch, not a
   * stateful switch like {@link switchToFrame}). `args` is JSON-serialized and spliced into an
   * async-function-call wrapper around `script`. A missing frame or a script exception returns
   * `{ ok: false, error }`. A failed restore also preserves the script's dispatch state.
   */
  async evalInFrame(opts: EvalOptions): Promise<EvalResult> {
    const attempt: { result?: EvalResult } = {};
    try {
      return await this.inSelectedFrame(async (page, frame) => {
        const run = async (): Promise<EvalResult> => {
          try {
            const argsJson = JSON.stringify(opts.args ?? {});
            const wrapped = `(async function (args) {\n${opts.script}\n})(${argsJson})`;
            attempt.result = { ok: true, value: await page.evaluate(wrapped) };
          } catch (error) {
            attempt.result = {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
              phase: "script",
            };
          }
          return attempt.result;
        };
        if (opts.frame === undefined) return run();
        return (
          (await frame.inChild(opts.frame, run)) ?? {
            ok: false,
            error: `evalInFrame: could not enter frame (${opts.frame})`,
            phase: "frame",
          }
        );
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!attempt.result) return { ok: false, error: message, phase: "frame" };
      return {
        ok: false,
        phase: "restore",
        dispatchState: attempt.result.ok ? "dispatched" : "uncertain",
        error: `Could not restore frame: ${message}`,
      };
    }
  }

  // --- evaluate (bare escape-hatch JS expression) ---

  /**
   * Delegate directly to browser-pilot's `page.evaluate` — no frame targeting, no args/expect
   * wrapper. browser-pilot's `page.evaluate` already routes into whatever OOPIF child session a
   * prior `switch_frame` step entered, so this needs no extra frame handling of its own.
   */
  async evaluateExpression(expression: string): Promise<unknown> {
    return this.inSelectedFrame((page) => page.evaluate(expression));
  }

  /** Conservative DOM-only capture policy. Opaque pixels and secret-bearing runs abstain. */
  async captureJevEvidence(opts: {
    refs: string[];
    redactor?: Redactor;
  }): Promise<JevVisualEvidence> {
    const page = this.requirePage();
    if (this.currentFrame() !== null) throw new Error("jev_transform_unknown");
    if (opts.refs.length > 200) throw new Error("jev_result_invalid");
    // A known secret might be rendered through CSS, a glyph, or a previous operation. Until
    // region masking has a verified contract, never upload pixels from such a run.
    if ((opts.redactor?.secretCount ?? 0) > 0) throw new Error("jev_pixels_unsafe");
    const redactor = opts.redactor ?? createRedactor({ maskText: true });
    const observedAtMs = Date.now();
    const inspect = async () => {
      const view = await page.evaluate<{
        url: string;
        width: number;
        height: number;
        scrollX: number;
        scrollY: number;
        dpr: number;
        visualScale: number;
        unsafe: boolean;
        content: string;
        structure: string;
        layout: string;
      }>(`(() => {
        const nodes = Array.from(document.querySelectorAll('*'));
        const unsafe = nodes.length > 10000 || nodes.some(el =>
          /^(IFRAME|FRAME|IMG|CANVAS|VIDEO|OBJECT|EMBED)$/.test(el.tagName) || el.shadowRoot ||
          el.matches('input[type=password], [data-secret], [data-sensitive], svg image, svg use') ||
          ['backgroundImage','borderImageSource','listStyleImage','maskImage'].some(k => getComputedStyle(el)[k]?.includes('url(')) ||
          ['::before','::after'].some(p => getComputedStyle(el,p).content?.includes('url('))
        ) || document.getAnimations().some(a => a.playState === 'running');
        return { url: location.href, width: innerWidth, height: innerHeight, scrollX, scrollY,
          dpr: devicePixelRatio, visualScale: window.visualViewport?.scale ?? 1, unsafe,
          structure: document.documentElement.outerHTML,
          content: document.body.innerText + nodes.map(el => [
            'value' in el ? String(el.value) : '',
            el.matches('svg text, svg tspan') ? el.textContent : '',
            ...['::before','::after'].map(p => getComputedStyle(el,p).content ?? '')
          ].join(' ')).join('\\n'),
          layout: JSON.stringify(nodes.map(el => { const r=el.getBoundingClientRect(); const c=getComputedStyle(el); return [el.tagName,r.x,r.y,r.width,r.height,c.visibility,c.opacity,c.color,c.backgroundColor,c.transform]; })) };
      })()`);
      if (!view || view.unsafe || redactor.redactText(view.content) !== view.content)
        throw new Error("jev_pixels_unsafe");
      if (view.visualScale !== 1) throw new Error("jev_transform_unknown");
      const geometry: JevVisualEvidence["geometry"] = {};
      const identities: Record<string, number> = {};
      for (const ref of opts.refs) {
        if (!/^e\d+$/.test(ref) && !/^ref:e\d+$/.test(ref)) throw new Error("jev_result_invalid");
        const key = ref.replace(/^ref:/, "");
        const backendNodeId = page.exportRefMap()[key];
        if (!backendNodeId) throw new Error("jev_snapshot_stale");
        identities[ref] = backendNodeId;
        const resolved = await page.cdpClient.send<{ object: { objectId?: string } }>(
          "DOM.resolveNode",
          { backendNodeId },
        );
        const objectId = resolved.object.objectId;
        if (!objectId) throw new Error("jev_snapshot_stale");
        try {
          const result = await page.cdpClient.send<{
            result: { value?: { x: number; y: number; width: number; height: number } };
          }>("Runtime.callFunctionOn", {
            objectId,
            returnByValue: true,
            functionDeclaration: `function() {
              if (!this.isConnected || this.ownerDocument !== document || this.disabled || this.getAttribute('aria-disabled') === 'true') return null;
              const r = this.getBoundingClientRect(), style = getComputedStyle(this);
              const hit = document.elementFromPoint(r.x+r.width/2, r.y+r.height/2);
              if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0 || r.width <= 0 || r.height <= 0 || !(hit === this || this.contains(hit))) return null;
              return {x:r.x,y:r.y,width:r.width,height:r.height};
            }`,
          });
          if (!result.result.value || page.exportRefMap()[key] !== backendNodeId)
            throw new Error("jev_snapshot_stale");
          geometry[ref] = result.result.value;
        } finally {
          await page.cdpClient.send("Runtime.releaseObject", { objectId });
        }
      }
      return { view, geometry, identities };
    };
    const before = await inspect();
    const data_base64 = await page.screenshot({ format: "png" });
    const after = await inspect();
    if (
      page !== this.requirePage() ||
      page.getCurrentFrame() !== null ||
      JSON.stringify(before) !== JSON.stringify(after)
    )
      throw new Error("jev_snapshot_stale");
    // Read the PNG IHDR, rather than assuming screenshot pixels equal CSS viewport units.
    let header: string;
    try {
      header = atob(data_base64.slice(0, 44));
    } catch {
      throw new Error("jev_result_invalid");
    }
    if (header.slice(0, 8) !== "\x89PNG\r\n\x1a\n" || header.slice(12, 16) !== "IHDR")
      throw new Error("jev_result_invalid");
    const dimension = (offset: number) =>
      header.charCodeAt(offset) * 0x1000000 +
      (header.charCodeAt(offset + 1) << 16) +
      (header.charCodeAt(offset + 2) << 8) +
      header.charCodeAt(offset + 3);
    const { view } = before;
    const evidence: JevVisualEvidence = {
      captureId: crypto.randomUUID(),
      url: view.url,
      frameId: page.targetId,
      signature: crypto.randomUUID(),
      observedAtMs,
      image: { format: "png", data_base64, width: dimension(16), height: dimension(20) },
      geometry: before.geometry,
      viewport: {
        width: view.width,
        height: view.height,
        scrollX: view.scrollX,
        scrollY: view.scrollY,
        dpr: view.dpr,
      },
      pixelsSafe: true,
    };
    validateVisualEvidence(evidence, opts.refs);
    this.jevEvidenceChecks.set(
      evidence,
      async () =>
        page === this.requirePage() &&
        this.currentFrame() === null &&
        JSON.stringify(before) === JSON.stringify(await inspect()),
    );
    return evidence;
  }

  // --- screenshot ---

  async screenshot(opts?: ScreenshotOpts): Promise<string> {
    const page = this.requirePage();
    return opts ? page.screenshot(opts) : page.screenshot();
  }

  // -------------------------------------------------------------------------
  // video / frame recording (opt-in; gated by `[browser] record` in the runner — Unit E)
  // -------------------------------------------------------------------------

  /**
   * Begin recording into `opts.dir`. Stores the dir; subsequent `batch()` calls then enable
   * browser-pilot's screenshot-frame `record` mode into it (see `batch`). Does NOT require a
   * live page or throw — recording only engages once batches run (post-connect). Video must
   * never break a run, so this is always safe to call.
   */
  async startRecording(opts: RecordOpts): Promise<void> {
    this.recording = { dir: opts.dir };
  }

  /**
   * Stop recording. browser-pilot v0.0.18 records per-step screenshot frames + a
   * `recording.json` manifest (`BatchResult.recordingManifest`) into the recording dir — it
   * does NOT emit a single webm video (Risk V1). We therefore return `null` (no video
   * artifact); the captured frames remain on disk. When bp gains real video export, resolve and
   * return the produced video path here. Never throws.
   */
  async stopRecording(): Promise<string | null> {
    this.recording = undefined;
    return null;
  }

  /**
   * Persist one screenshot frame to `path`. `page.screenshot()` returns base64 (FINDINGS §7);
   * we decode and write the bytes, creating parent dirs as needed. FAIL-SAFE: any error (no
   * active page, IO failure) returns `null` and never throws — a screenshot failure must not
   * break a run.
   */
  async saveScreenshot(path: string, opts?: ScreenshotOpts): Promise<string | null> {
    try {
      const page = this.requirePage();
      const b64 = opts ? await page.screenshot(opts) : await page.screenshot();
      const fsSpec = "node:fs/promises";
      const pathSpec = "node:path";
      const { mkdir, writeFile } = (await import(/* @vite-ignore */ fsSpec)) as {
        mkdir: (path: string, options: { recursive: true }) => Promise<unknown>;
        writeFile: (path: string, bytes: Uint8Array) => Promise<void>;
      };
      const { dirname } = (await import(/* @vite-ignore */ pathSpec)) as {
        dirname: (path: string) => string;
      };
      await mkdir(dirname(path), { recursive: true });
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      await writeFile(path, bytes);
      return path;
    } catch {
      return null;
    }
  }

  // --- ref persistence ---

  exportRefMap(): RefMap {
    return this.requirePage().exportRefMap();
  }

  importRefMap(map: RefMap): void {
    this.requirePage().importRefMap(map);
  }

  // --- page signature ---

  async captureStateSignature(opts?: SignatureOpts): Promise<string> {
    const structure = opts?.mode === "structure";
    const mask = opts?.maskSelectors?.length ? { maskSelectors: opts.maskSelectors } : undefined;
    // Hash the caller's main-page snapshot without changing its refs or the selected frame.
    if (structure && opts.snapshot) return bpCaptureStructureSignature(opts.snapshot, mask);
    return this.withPage((page, frame) =>
      frame.inMain(() =>
        retrySnapshotConflict(
          () =>
            structure ? bpCaptureStructureSignature(page, mask) : bpCaptureStateSignature(page),
          this.hostOptions.acquisitionContext,
        ),
      ),
    );
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  /** Serialize the whole operation, including restoration if the caller stops awaiting a read. */
  private withPage<T>(work: (page: Page, frame: FrameContext) => Promise<T>): Promise<T> {
    const page = this.requirePage();
    const operation = this.pageOperations.then(() => {
      this.admitPageOperation(page);
      let frame = this.frameContexts.get(page);
      if (!frame) {
        frame = new FrameContext(page, this.actionTimeoutMs);
        this.frameContexts.set(page, frame);
      }
      return work(page, frame);
    });
    this.pageOperations = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private inSelectedFrame<T>(work: (page: Page, frame: FrameContext) => Promise<T>): Promise<T> {
    return this.withPage(async (page, frame) => {
      await frame.ensureSelected();
      this.admitPageOperation(page);
      return work(page, frame);
    });
  }

  private admitPageOperation(page: Page): void {
    const context = this.hostOptions.acquisitionContext;
    context?.signal.throwIfAborted();
    if (
      this.activePage !== page ||
      (context?.deadline !== undefined && Date.now() >= context.deadline)
    )
      throw Object.assign(new Error("Page operation cancelled before dispatch"), {
        dispatchState: "not_dispatched",
      });
  }

  private requirePage(): Page {
    if (!this.activePage) {
      throw new Error("BrowserPilotDriver: no active page (call connect() first)");
    }
    return this.activePage;
  }
}

// ---------------------------------------------------------------------------
// pure helpers (module-private)
// ---------------------------------------------------------------------------

function failedBatchBeforeInput(steps: Step[], error: Error): BatchResult {
  return {
    success: false,
    totalDurationMs: 0,
    steps: steps.map((step, index) => ({
      index,
      action: step.action,
      success: false,
      durationMs: 0,
      error: error.message,
      dispatchState: "not_dispatched",
      retrySafe: true,
      attempts: 0,
    })),
  };
}

/**
 * Build the `ActionOptions` (optional/timeout) browser-pilot single-actions accept. The action
 * `timeout` defaults to `defaultTimeoutMs` (the driver's `[timeouts] action_ms`) so a missing/
 * non-actionable target fails fast (≈5s) instead of at bp's ~30s default; a caller-supplied
 * `opts.timeout` (per-step override) still wins.
 */
function passThroughActionOpts(
  opts: ActionOpts | undefined,
  defaultTimeoutMs: number,
): { timeout?: number; optional?: boolean } {
  const out: { timeout?: number; optional?: boolean } = {
    timeout: opts?.timeout ?? defaultTimeoutMs,
  };
  if (opts?.optional !== undefined) out.optional = opts.optional;
  return out;
}

/**
 * Merge the driver's construction-time `resolveAttributes` with a caller's per-call attribute names
 * into a de-duplicated list (first-seen order, non-empty entries only). Returns `[]` when both are
 * empty so callers can skip forwarding the option entirely (byte-identical default behaviour).
 */
function dedupeAttributeNames(
  base: readonly string[],
  extra: readonly string[] | undefined,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const n of [...base, ...(extra ?? [])]) {
    if (n.length === 0 || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

/**
 * Map a `CookieStateError` thrown while loading/restoring a saved-auth-state cookie snapshot
 * into the driver's public `AuthStateUnavailableError`, for the codes the `Driver.applyAuth`
 * contract documents as caller-recoverable (`not_found`/`expired`/`empty`/`nothing_restored`).
 * Any other error (a different `CookieStateError` code — e.g. `invalid_format`, `io_error`,
 * `invalid_cookie` — or a non-`CookieStateError` at all, such as a raw CDP error) is NOT
 * caller-recoverable, so it is wrapped in a plain `Error` that names the snapshot file and
 * keeps the original as `cause` (so `error.cause instanceof CookieStateError` still works for
 * callers that want the code). The wrapped message only reuses the original error's `message`,
 * which browser-pilot guarantees is free of cookie values.
 */
function mapCookieStateError(err: unknown, ref: string): unknown {
  if (
    err instanceof CookieStateError &&
    (err.code === "not_found" ||
      err.code === "expired" ||
      err.code === "empty" ||
      err.code === "nothing_restored")
  ) {
    return new AuthStateUnavailableError(err.code, ref);
  }
  const message = err instanceof Error ? err.message : String(err);
  return new Error(
    `[config.auth] saved auth state at ${ref} could not be loaded/restored: ${message}`,
    { cause: err },
  );
}

/** The action verbs that can trigger navigation and so get the settle default. */
const NAVIGATING_ACTIONS = new Set(["click", "submit", "press"]);

/**
 * Apply the driver's navigation-settling default to a BATCH step (the ladder-driven path):
 * if it is a navigating action that did not set `waitForNavigation`, default it to `'auto'`.
 *
 * Why `'auto'` here (and NOT the single-action `true` from `resolveWaitForNavigation`): the
 * `batch` path is fed ladder-built steps where the click MAY be a real top-level navigation OR a
 * purely client-side handler (e.g. a wizard "Next" that just toggles `[hidden]` — extremely
 * common in SPA-style fixtures). Forcing `waitForNavigation:true` on a non-navigating click
 * blocks until a navigation that never happens → a hard `Navigation timeout` failure (verified
 * empirically against the /wizard fixture: `true` → 30s timeout+fail, `'auto'` → 29ms success).
 * browser-pilot's `'auto'` is purpose-built for exactly this: it RACES navigation detection
 * against a short settle delay, so it settles real navigations yet returns promptly for
 * client-side ones. The single-action `click`/`press`/`submit` wrappers keep the stricter `true`
 * default (the caller there directly intends to navigate); the batch path — which the L1 ladder
 * uses — needs the robust race. (FINDINGS §5; PLAN §3 gotchas.)
 */
export function withNavigationDefault(step: Step): Step {
  if (!NAVIGATING_ACTIONS.has(step.action) || step.waitForNavigation !== undefined) {
    return step;
  }
  return { ...step, waitForNavigation: "auto" };
}

/** Whether the first (only) step of a one-step batch result succeeded. */
function firstStepSucceeded(result: BatchResult): boolean {
  const first = result.steps[0];
  return first ? first.success : result.success;
}
