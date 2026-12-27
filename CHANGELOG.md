# Changelog

## [0.8.0] - 2026-12-27

- Require browser-pilot `^0.11.0`.
- Retry snapshot navigation conflicts for up to 3 seconds, within assertion deadlines.
- Read iframe assertions in the selected document and verify its identity after navigation or main-page reads.
- Allow up to 3 seconds for interrupted-run cleanup.
- Deterministic targeting requires a unique control name or an authored selector. It preserves meaningful symbols and checks identifiers and capitalized names after "for" or "of" in the nearest row, list item or article. Selected frames require authored selectors.
- Replay checks the bound target and confirmed selectors. Generated name selectors use exact matching and dispatch only the verified ref. A different bound target is a cache miss in frozen runs. Old AI choices with a different control name need to be relearned before frozen replay.
- Wait within `action_ms` for transient covers. Use an explicit dismiss step when a cover requires input.
- An uncertain write needs an observed postcondition change to pass. Flightplan retains dispatch evidence if the browser disappears after input.

## [0.7.0] - 2026-12-15

- Keep section labels available to child controls when a browser-pilot snapshot
  omits the parent’s ref. Ignore rules can still match the parent by role or name.
- Derive driver failure reasons from the installed browser-pilot version so new
  reasons such as `ambiguous_target` work without a separate Flightplan type update.
  The browser-pilot dependency remains `^0.8.0`.

## [0.6.1] - 2026-11-26

- Add a [browser walkthrough guide](docs/BROWSER_PILOT_INTEGRATION.md#record-a-browser-walkthrough)
  and the `recording-pr-walkthroughs` skill. Record a named tab with browser-pilot
  CLI 0.9.0 or newer while Flightplan replays the flow.

## [0.6.0] - 2026-11-06

- Require explicit AI permission with `[config.ai] enabled = true`. See [migration details](docs/EXECUTION_POLICY.md).
- Require Node.js 20.19.0+ to match the installed hashing dependency; CI exercises the packed consumer at this minimum and on current Node.
- Reject ambiguous CSS-like assertion selectors unless prefixed with `css:` or `text:`. Explicit semantic assertion selectors match full accessible names; `Paid` no longer selects `Unpaid`.
- Require an explicit selector for `hidden`, `state = "hidden"`, and `count = 0`. CSS absence requires live DOM observation.
- Count matching accessibility nodes for semantic selectors, including distinct heading and link nodes with the same name. Use CSS for DOM element counts.
- Add separate document-navigation and optional-settle deadlines. Timed-out navigation requires an exact or origin/path destination URL assertion for recovery.
- Check focus before raw-attach keyboard input, with opt-in selected-tab activation. Reject mixed batches containing keyboard input before dispatch; failed Escape preflight can continue repair without claiming input was delivered.
- Add strict lint and sweep preflight. Keep frozen live fallback without a lock and wholesale `[run]` replacement.
- Prevent backward jumps across dispatched `at_most_once` steps and reject planner enablement for prepared flows or hooks containing them.
- Reject popup declarations on verbs that cannot arm observation before dispatch, including `press`.
- Run teardown hooks after admitted setup or flow failures when connected; rejected root entry contracts skip authored teardown. Bound cancellation cleanup and stop sweeps on interruption. SIGINT and SIGTERM exit with 130 and 143.
- Fix invocation replay, composed secret handling, assertions and browser cleanup. Secret-marked raw URL changes conflict conservatively; declared secret inputs retain reference-based rotation.
- Existing invocation keys can return `INVOCATION_CONFLICT` after upgrading; reconcile the previous outcome before choosing a new key.

## [0.5.0] - 2026-10-18

- Build reusable recipes with typed inputs, page data extraction, and JSON outputs. Discover recipes with `list` and `describe`; inspect their starting state with `check`.
- Reuse an existing browser-pilot session and hand control back after a workflow or host task.
- Set action policies to monitor or block browser actions, and use idempotency keys to prevent duplicate workflow execution.
- Choose JEV text, visual, or shadow mode with request and cost limits. Inspect settings with `flightplan config`. Visual mode remains experimental.
- Catch invalid recipe inputs before connecting to the browser.
- Requires browser-pilot `^0.8.0`.

## [0.4.0] - 2026-10-04

### Added

- Hosted Cloudflare connection configuration and host-injected borrowed sessions
  with explicit target selection, cancellation and deadlines.
- Portable `acquireDriverLease` and driver-acquisition hooks for host-owned browser
  reuse, including Workers embeddings and binary artifacts.
- SauceDemo checkout and locked-user examples validated through source and built
  CLI runs, with isolated profiles and password-redaction checks.
- Repeated real-browser borrower stress tests, contention/cancellation regressions,
  and updated hosted-session documentation and authoring skills.

### Changed

- Includes `ws` for authenticated Node connections.
- Failed normal-run teardown now rejects with the cleanup cause, exact provider
  cleanup identity when available, and the workflow result/artifact paths.

### Fixed

- Default hosted runs honor injected environment credentials and forward cancellation
  and deadlines; setup and interrupted cleanup preserve provider allocation details.
- Acquisition after cancellation or deadline is rejected; late leases detach
  without a second acquisition and retain asynchronous cleanup failures.
- Borrowed driver teardown preserves the host owner and failed setup detaches its
  acquired lease.
- Piped CLI JSON drains fully before process termination instead of truncating
  successful results at 8,192 bytes.

## [0.3.0] - 2026-09-16

### Added

- `[config.auth]` now accepts a saved browser-pilot cookie snapshot via `cookie_file` /
  `cookie_file_env`, restored right after connect and before the first navigation (before
  Cloudflare Access minting and literal `cookies`). `cookie_save = true` turns a missing/expired
  snapshot into a warning instead of a fatal error and recaptures the snapshot after a successful
  run.
- `examples/flows/auth-state-example.toml` demonstrating the `cookie_file` + `cookie_save` shape.
- `[config.ai] classifier = "auto" | "heuristic" | "jev" | "llm"` (default `"auto"`) selects the
  L2 element-choice backend. The new `jev` option calls TypeSafe's non-generative JEV classifier
  (keys: https://console.typesafe.ai/keys) for a fast element pick; the key is read from
  `jev_api_key_env` (default `TYPESAFE_API_KEY`, with `JEV_API_KEY` accepted as an alias when the
  field is left unset). `"auto"` prefers JEV over the existing LLM resolver by key availability,
  and an explicit `classifier` with a missing key/provider fails fast at runtime build instead of
  falling back silently.
- A deterministic, zero-key heuristic chooser now runs as a fallback rung after JEV/LLM before
  escalating further, so `"auto"` chains no longer give up as early on an L2 abstain.
- A JEV-only setup (no generative provider key) can resolve L2 element choices on its own; higher
  AI tiers and `ai_judge` remain unavailable and an `ai_judge` assertion under that setup fails
  clearly instead of being silently skipped.

### Changed

- Fatal saved-auth-state errors now include the snapshot path (e.g. invalid format, unsupported
  version, cookie rejected by the browser).
- L2 escalation/abstain reason strings are now prefixed by the chooser that produced them (e.g.
  `llm: give_up` instead of `L2: give_up`); cosmetic for log/report consumers that string-match
  `error`/`reason` text.
- `flightplan run` now prints `Error: <reason>` for verdict `error`, and the `--json` output /
  `summary.json` include an `error` field.

## [0.2.0] - 2026-09-09

### Added

- Generic `./shell` entry for host-provided command dispatch, filesystem, and browser capabilities. Just-bash is a dev dependency used only for consumer integration tests.
- Embedding API with an exported `FileSystemPort`, in-memory root flows, VFS screenshots, and cancellation/deadlines with bounded cleanup and pending-operation reports.
- Quiet check wrappers retain per-leg logs, report their paths on success, and print diagnostics on failure.
- Worker-portability fitness gates: a hardened static-import walker (relative-extension and directory-index resolution, loud failure on an unresolvable specifier), a `browser-pilot` dist chunk gate with a documented expected-offenders snapshot, a `Bun.build({ target: "browser" })` bundle-size gate for `./worker`, and a packed-exports smoke covering `./worker`, `./adapters/node`, `./adapters/memory`, and `./shell`.
- `./ai-sdk` subpath export (`@svilupp/flightplan/ai-sdk`) for the AI SDK provider-construction helpers, outside the worker-portable graph.

### Removed

- `createProvider`, `defaultGenerate`, `createGoogleGenerate`, `createOpenAiGenerate`, `createOpenRouterGenerate` and the types `CreateProviderOptions`, `DefaultGenerateOptions`, `ProviderFamily` left the AI module barrel (`src/ai/index.ts`, which the worker-portable `runFlow` graph statically reaches) so that graph stays free of `ai`/`@ai-sdk/*`/`@openrouter/*`. They moved to the new `./ai-sdk` subpath export (`@svilupp/flightplan/ai-sdk`) and are still available on the root `.` export — only the AI module barrel dropped them. Worker hosts should inject `RunOptions.aiRuntimeFactory` (or configure a provider + API key env) instead of relying on either surface.

### Fixed

- Normalize hook paths for virtual filesystems, keep recording artifacts in injected storage, and stop AI fallbacks after cancellation.
- The real driver now sources `Page`/`TargetNotFoundError`/`Browser` from the portable `browser-pilot/core` entry and everything else from the root entry, with a packed-package compatibility check for release candidates.

## [0.1.0] - 2026-08-29

### Added

- `webmcp_call` steps for invoking exact page-provided WebMCP tools through browser-pilot.
- Typed WebMCP result assertions and runtime captures, including secret-aware artifact redaction.
- Effect-aware WebMCP dispatch safety: read-only preflight by default, explicit mutation acknowledgement, and conservative uncertain outcomes.

### Changed

- The published package now supports Node.js 18+, includes declarations, and builds automatically during `npm pack`.
- Published files include the operator documentation and examples needed to start a consumer project.

### Fixed

- Command-specific flags and positional arguments are rejected instead of being silently ignored.
- Updated the AI SDK dependency chain to remove the known vulnerable undici version from the release lockfile.

## [0.0.4] - 2026-08-23

### Fixed

- Propagate configured navigation timeouts through browser-pilot `goto` calls.

## [0.0.3] - 2026-08-21

### Added

- `[config.auth]` block for Cloudflare Access-protected targets (service token, extra headers, cookies — env var names only)
- Driver `applyAuth()` — applies auth after connect, before the first step (headers reapplied on popups)

## [0.0.2] - 2026-08-12

### Added

- **Native Google and OpenAI providers.** `[ai].provider = "google" | "openai"` routes through the native SDKs (provider-matched `api_key_env` defaults); model ids may carry a `:effort` suffix (`minimal|low|medium|high|xhigh`) to set reasoning effort. Default output-token cap raised to 4000 to make room for reasoning tokens.
- **`emit` step verb.** Send a message on a WebSocket the page already owns (via browser-pilot's `page.emitMessage`), optionally waiting for a correlated reply; always `at_most_once` and never persisted to lock files.
- **`[config.ai.models.default]` block.** One model block that serves as the default for every AI role (`resolver`, `advisor`, `vision`, `planner`, `planner_capable`) unless a specific role block overrides it. Precedence per role, field-by-field: explicit role field > `default` field > built-in registry; role blocks deep-merge over `default`. `fallbacks` arrays replace wholesale rather than merging — if `default` sets `model` but omits `fallbacks`, roles keep the built-in OpenRouter fallback slugs, so set `fallbacks = []` in `default` when routing to a non-OpenRouter provider.

### Changed

- **Browser-pilot 0.1.0 → 0.2.1.** Required for the new `emit` step verb.

### Compatibility

- Older flightplan versions reject `[config.ai.models.default]` as an unknown key under strict schema validation; this is not forward-compatible with older CLIs.

## [0.0.1] - 2026-07-12

### Added

- **Layered selector resolution and healing.** Flightplan replays learned selectors deterministically, falls back through DOM, text, vision, and bounded path repair, and records successful strategies for later runs.
- **Optional AI recovery.** Text, vision, and advisor tiers, batched vision resolution, advisory target memory, and opt-in path repair extend recovery when deterministic resolution cannot settle a target.
- **Safer browser execution.** Effect-aware steps, dispatch evidence, postconditions, and popup expectations prevent uncertain clicks from being repeated. Runs can attach to an existing Chrome session for background operation or launch an isolated headless browser.
- **Flow authoring and composition.** Locator lists, exact and scoped assertions, imports with `run` steps, bounded path repair, and `--from` / `--to` slices make flows easier to author and operate.
- **Browser-pilot authoring path.** Record and inspect a manual workflow with `bp record`, use `summary`, `inspect`, and `derive` as translation aids, then write and review durable Flightplan TOML and locks. Session-scoped refs are not persisted.
- **Repeatable validation and examples.** Bun checks, dependency-boundary verification, example linting, run artifacts, and benchmark reporting cover deterministic and AI-backed fixture flows.

### Changed

- **Lock and cache behavior.** Existing locks migrate to the current format; ranked selector strategies account for successful runs and drift, volatile page regions can be ignored, and a valid cached selector can be revalidated after a signature change.
- **Assertions.** CSS and test-id selectors can target non-interactive DOM nodes through live element state, with exact text and state or transition checks for clearer outcomes.
- **Documentation and release guidance.** Consumer guidance uses released browser-pilot packages and covers attach or launch setup, recording-to-TOML translation, lock promotion, frozen replay, examples, and benchmark interpretation.
- **Operating limits are explicit.** Same-origin iframe actions require an explicit frame switch; direct targeting inside an unentered frame is unsupported. Vision, AI assertions, and planner paths require `OPENROUTER_API_KEY`; visual occlusion and mid-run reconnect are outside deterministic guarantees.

### Fixed

- **Lock safety.** Frozen replay is read-only and fails closed for invalid locks or changed flows, and lock updates are credited only after the full step passes its assertions.
- **Action and assertion correctness.** `visible` and `hidden` checks honor text, secret navigation and selection values stay redacted, and imported step-id collisions are reported instead of silently selecting one.
