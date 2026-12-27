# Browser-pilot integration

Flightplan uses browser-pilot for live browser access. Browser-pilot records and inspects a
manual workflow; Flightplan owns the reusable TOML flow, assertions, resolution ladder, and
learned lock.

## Package boundary

### Consumers

Install the released Flightplan package in the consumer project and keep the lockfile committed:

```sh
npm install @svilupp/flightplan browser-pilot
# In a Flightplan checkout, use `bun install` instead.
```

The direct `browser-pilot` install exposes the `bp` discovery CLI used below; Flightplan also
declares the same package as its runtime driver dependency. Do not use a `file:` path, a workspace
reference, or a sibling checkout in a consumer install. Flightplan uses the package-resolved
browser-pilot capabilities and feature-detects optional driver APIs at runtime.

## Canonical authoring flow

Use browser-pilot to discover the workflow, then translate it into Flightplan TOML:

```sh
mkdir -p artifacts
bp record -s flightplan-dev --profile automation -f artifacts/order.recording.json
# Perform the workflow manually, then stop with Ctrl+C.
bp record summary artifacts/order.recording.json
bp record inspect artifacts/order.recording.json
bp record derive artifacts/order.recording.json -o artifacts/order.workflow.json
```

Treat the recording as the browser-side source of truth and the derived JSON as an inspection and
mapping aid. Do not feed the derived workflow directly to Flightplan. Translate the actions and
assertions manually so the flow has stable intent, Flightplan-compatible selectors, and explicit
postconditions:

```toml
version = 1
kind = "flow"
id = "orders.create"
description = "Create an order and verify the confirmation"

[inputs]
base_url = "${env.ORDERS_BASE_URL}"
customer_name = "Ada Lovelace"

[[steps]]
id = "open_orders"
do = "goto"
url = "${inputs.base_url}/orders"

[[steps]]
id = "customer_name"
do = "fill"
effect = "at_most_once"
target = ["css:input[name='customer']", "role:textbox:Customer", "the customer name field"]
value = "${inputs.customer_name}"

[[steps]]
id = "submit_order"
do = "click"
effect = "at_most_once"
target = ["[data-testid='submit-order']", "role:button:Submit order", "the submit order button"]

[[steps.assert]]
type = "text"
selector = "[data-testid='order-created']"
text = "Order created"
```

Then lint, learn locally, and replay against the reviewed lock. Replace the clearly marked example
path below with the flow you authored:

The examples use `flightplan` on `PATH`; `npx flightplan` and `bunx flightplan` are equivalent
package runners, and a checkout can use `bun run flightplan`.

```sh
flightplan lint path/to/your-flow.toml
flightplan run path/to/your-flow.toml
flightplan run path/to/your-flow.toml --frozen
```

The first unlocked run can create or update the collocated `<your-flow>.lock.toml`. Inspect the run
result and the lock diff. Promote the flow and its matching lock together only after the
assertions prove that each action reached the intended state. Use `--frozen` in CI or shared replay
to make the promoted lock read-only. A required heal is reported as drift and fails the frozen run
without writing the lock; rerun unlocked locally, review the new lock, then promote the pair.
Frozen mode permits live fallback when no lock exists. CI that requires a promoted baseline must
check that `<your-flow>.lock.toml` exists before running.
Replay checks the bound target and uses previously confirmed selectors. New locks bind mixed
locator lists to all resolved entries. If an old AI entry has a different control name, run unlocked
with AI enabled to relearn it before frozen replay.

## Selector translation

Put durable selectors first and natural-language intent last in a locator list. The deterministic
name fallback needs a unique full accessible name, label, or test ID. It ignores case, ordinary
punctuation, spacing, and a leading article while preserving meaningful symbols such as `+` and
`#`. A field can also match by its name attribute. A control in a row, list item
or article must find target identifiers, and capitalized names after "for" or "of", in its
nearest container. For controls
outside those containers, identifiers can come from the page text or URL.

Flightplan uses exact matching for learned names, such as `role:button:=Save` and `text:=Save`, and
sends only the verified ref for a target it resolves. Author-written selectors retain their
matching rules. After `switch_frame`, use an authored selector for that frame.

Add an explicit dismiss step when a cover needs input. Flightplan gives transient covers up to
`action_ms` to clear and reports a persistent cover before dispatch.

| Browser-pilot value | Flightplan value | Rule |
| --- | --- | --- |
| `ref:e5` | `css:...`, `[data-testid='...']`, `role:...`, `text:...`, or intent | Refs are session-scoped and must not enter a lock. |
| `#submit`, `.primary`, `button.primary` | `css:#submit`, `css:.primary`, `css:button.primary` | Prefix bare CSS with `css:`. |
| `[data-testid='submit-order']` | `[data-testid='submit-order']` | Attribute selectors beginning with `[` are recognized as CSS. |
| `role:button:Save` | `role:button:Save` | Pass through unchanged. |
| `text:Save` | `text:Save` | Pass through unchanged for interactive text. |
| `the Save button in Billing address` | Same string, preferably last | Unprefixed text is natural-language intent. |
| `label:Email` | `[aria-label='Email']` or intent | `label:` is not a browser-pilot selector or Flightplan authoring prefix. |

Flightplan strips its authoring-only `css:` prefix before sending the selector to browser-pilot.
`fingerprint:`, `fp:`, and `structure:` are internal lock identity tokens, not author-facing target
prefixes. Keep a stable natural-language intent even when a selector is available; the intent is
used when the recorded selector drifts.

CSS inference is heuristic; use `css:` or `text:` when a tag name could also be literal text.
Explicit `role:` and `text:` assertion selectors match the full accessible name. Use a text
assertion's `match = "contains"` for substring checks after selecting the intended element.

## Fill verification (`verify`) passthrough

A `fill` step's `verify` option (`"exact" | "normalized" | "off"`, default `"normalized"`) is
forwarded straight into the batch `Step.verify` browser-pilot dispatches: `"exact"` maps to
browser-pilot's `"exact"`, `"off"` maps to `false`, and
`"normalized"`/unset maps to `"normalized"`. browser-pilot itself performs the NFKC +
whitespace-collapse (then whitespace-stripped) comparison and skips the char-by-char retype when
only formatting differs — Flightplan no longer parses or recovers from a "did not stick" error
message.

## `emit` — WebSocket command injection

`do = "emit"` sends a message on a WebSocket the page itself already owns, delegating to
browser-pilot's `page.emitMessage`. It travels the app's real
connection with its real headers/cookies/session token, so it is the mechanism for driving a
client's own realtime protocol (e.g. a chat app's `client.response.text` command) without faking a
server:

```toml
[[steps]]
id = "send"
do = "emit"
channel = "ws"                       # only "ws" is supported
match = "wss://*/session/*"          # optional URL glob; required only when the page owns >1 socket
payload = { type = "client.response.text", content = "say hi" }   # a string or an inline table
base64 = false                        # optional; treat payload as base64 for a binary frame

[steps.await_reply]                   # optional — wait for a correlated reply frame
where = { type = "response.end" }     # dot-path field-equality against the parsed JSON reply
match = "*done*"                      # optional glob against the raw reply payload text
timeout_ms = 10000
```

A table `payload` is JSON-serialized before it reaches browser-pilot (which only accepts a string
payload); templating (`${inputs.*}`/`${env.*}`) works in a string payload and in string values
nested inside a table payload. `secret = true` redacts the (templated) payload everywhere the same
way a secret `fill`/`select`/`goto` does.

**`emit` is inherently `effect = "at_most_once"`.** The field is forced/defaulted to
`"at_most_once"` at the schema level — an explicit different value is a schema error — because a
dispatched frame is an irreversible side effect on the server that browser-pilot never retries.
`steps/emit-no-retry` (lint, error) rejects `retry.max > 0` on an `emit` step for the same reason,
and the existing `effect/at-most-once-postcondition` rule still requires a deterministic
after-assertion so the step's real-world effect is verified rather than assumed. A failed delivery
(unconfirmed dispatch) or a missing awaited reply is a normal step failure — `on_fail`/verdict
handling applies exactly as for any other verb — never an infra `error` verdict.

`emit` has **no ladder, no lock, and produces no lock entries**: there is no selector to resolve or
learn, so nothing about an `emit` step is ever persisted into `<flow>.lock.toml`. This also means
the never-persist-`ref:eN` rule extends trivially here — an `emit` step carries no
session-scoped browser-pilot identifiers (socket ids, target ids) into any artifact; only the
templated payload (redacted per `secret`) and the delivery outcome are traced.

## `webmcp_call` — page-provided tools

Browser-pilot exposes the page's WebMCP tools. Flightplan maps that capability to an exact,
structured step; it does not send the call through the selector ladder or persist a selector lock:

WebMCP is experimental and page-scoped. Use a recent Chrome build that exposes WebMCP (the current
origin-trial milestone is Chrome 149), enable the local testing flag at
`chrome://flags/#enable-webmcp-testing` when needed, and verify the browser-pilot boundary with
`bp webmcp status` before authoring a flow. Flightplan delegates discovery, invocation, and browser
compatibility to browser-pilot; it does not provide a second WebMCP transport.

```toml
[[steps]]
id = "lookup_order"
do = "webmcp_call"
tool = "orders.lookup"
input = { order_id = "${inputs.order_id}" }
origin = "https://shop.example"       # optional exact origin disambiguation
effect = "observe"                    # default; requires readOnlyHint = true

[[steps.assert]]
type = "result"
path = "order.status"
equals = "ready"

[[steps.capture]]
name = "order_id"
type = "result"
path = "order.id"
```

`tool` is matched exactly. `origin` selects one tool when several allowed origins expose the same
name; `from_origins` can opt additional origins into discovery. The default `effect = "observe"`
is fail-closed: the tool must advertise `annotations.readOnlyHint = true`. Use `effect =
"idempotent"` or `"at_most_once"` only after reviewing the tool's mutation behavior. A failure
before invocation is `not_dispatched` and retry-safe; once invocation begins, a rejection is
reported as `uncertain` and Flightplan never automatically redispatches it. An at-most-once call
with an unconfirmed result therefore becomes `inconclusive` unless all after-assertions pass and
Flightplan observed at least one deterministic postcondition false before the call.

Result assertions support a dot path plus either typed `equals` (string, number, boolean, or null) or
`exists = true|false`. Result captures retain the structured value in memory for later templating,
while `secret = true` masks the capture in `run.jsonl` and `summary.json`. Raw WebMCP inputs and
results are never written to artifacts; only safe tool/effect/dispatch metadata is recorded.

## `[config.auth]` — Cloudflare Access wiring

`[config.auth]` is a driver capability, not a step verb: `driver.applyAuth` runs once, right after
`connect()` and before the setup hook / first `goto`, and again on any popup so a newly opened tab
inherits the same headers. It is feature-detected against the connected browser-pilot build:

- `cf_access` (Method B, default `mode = "cookie"`) calls browser-pilot's `mintCfAccessJwt` to run
  the out-of-band service-token exchange, then applies the resulting `CF_Authorization` JWT via
  `Page.setCookie`. `mode = "headers"` (Method A) instead sends the raw client id/secret via
  `Page.setExtraHTTPHeaders` on every request.
- `extra_headers.from_env` maps header name -> env var name and is applied verbatim via
  `Page.setExtraHTTPHeaders`, usable standalone without `cf_access`.
- `[[cookies]]` entries map 1:1 onto browser-pilot's `SetCookieOptions` via `Page.setCookie`.

These capabilities are feature-detected; when an optional API is unavailable the driver leaves
`[config.auth]` parsed but un-applied rather than failing the run. An unset `*_env` name or a
rejected service token fails the run before any navigation happens. See `README.md`'s "Cloudflare
Access auth" section and `src/config/schema.ts` for the full field reference.

### Saved auth state (cookie snapshots)

`resolveAuthPlan` emits `cookieFileRef` (resolved to an absolute path) and `cookieSave` on the
auth plan when `[config.auth].cookie_file` / `cookie_file_env` is set. The driver feature-detects
`restoreCookieState` and `captureCookieState` from `browser-pilot/core` (imports `CookieStateError`
directly rather than feature-detecting it, and maps its thrown errors via `instanceof
CookieStateError`), and reaches `loadCookieStateFile` / `saveCookieStateFile` in
`browser-pilot/adapters/node` via a
computed-specifier dynamic import so the worker bundle graph stays untouched (Node/Bun host only;
MockDriver and worker hosts never resolve the import and never touch the filesystem).

Restore runs once, right after `connect()` and before the setup hook / first `goto` — before
Cloudflare Access minting and literal `[[config.auth.cookies]]`, both of which still win on
conflict. A new optional `Driver` method, `saveAuthState?(filePath): Promise<{ path; cookieCount
}>`, lets the driver recapture and overwrite the snapshot after a successful run (the same gate as
lock flush), before the flow's `teardown` hook runs; it is only called when `cookie_save = true`.

Errors from bp's `CookieStateError` map onto Flightplan's `AuthStateUnavailableError`:

| bp `CookieStateError` code | Flightplan handling |
| --- | --- |
| `not_found` | `AuthStateUnavailableError` — skipped with a warning when `cookie_save = true`, fatal otherwise |
| `expired` | `AuthStateUnavailableError` — skipped with a warning when `cookie_save = true`, fatal otherwise |
| `empty` | `AuthStateUnavailableError` — skipped with a warning when `cookie_save = true`, fatal otherwise |
| `nothing_restored` | `AuthStateUnavailableError` — skipped with a warning when `cookie_save = true`, fatal otherwise |
| any other code (invalid format, I/O) | fatal regardless of `cookie_save` |

Save failures (`saveAuthState` rejecting) are always a non-fatal warning, never fatal.

## API-key conditions

No key is needed when a run resolves at L0/L1 and performs no AI-backed assertion or step. A warm
lock replay is also keyless when it stays at L0. To permit L2 resolver, L3 vision, L4 advisor,
L5 planner, `ai_pick` escalation, or `ai_judge`, enable AI in the entry flow and set
`OPENROUTER_API_KEY`:

```toml
[config.ai]
enabled = true
```

```sh
export OPENROUTER_API_KEY=...
flightplan run path/to/your-flow.toml
```

`--frozen` controls lock writes, not model availability. A frozen run still needs the key if the
current page misses the lock and its configured ladder or assertions require AI.

## Lock promotion checklist

- The flow passes `flightplan lint`.
- The first unlocked run passes its assertions.
- Every learned target has a durable selector or a reviewed intent.
- The generated `<flow>.lock.toml` is reviewed with the flow.
- CI or shared replay uses `--frozen`.
- A later heal is regenerated and reviewed before the lock is promoted again.

## Hosted/session acquisition

See [Cloudflare and borrowed sessions](cloudflare-hosted.md) for owned hosted
TOML and host-injected borrowed session examples. `BrowserPilotDriver.connect()`
acquires after admission; teardown detaches borrowed leases and releases owned
allocations. Forward the run signal/deadline into the acquirer and retain cleanup
identity on failure. The Worker barrel stays portable and requires injected
acquisition/artifact ports. Native attach/launch and CLI daemons are separate.
The [SauceDemo example](../examples/README.md#saucedemo-public-demo) provides a
public UI checkout fixture; local and hosted validation gates are recorded
separately in the companion/browser-pilot validation reports.

## Shared named owner

`--session work` uses BP's `borrowNamedSession` API with recovery disabled. `--target-id`
selects an exact existing page. Handback drains operations, commits the selected target,
invalidates saved references, and returns a binding revision and observation epoch.
Flightplan verifies the receipt and records `session_handback` in the summary.
Missing APIs or uncertain handback fail without opening a replacement connection.

Strict hosts install policy through BP's `startOwnerActionDaemon({ wsUrl, policy })` and
inject `nativeOwnerActionDriverFactory`. The driver uses `borrowOwnerActions`, typed reads,
and owner-issued preparation/approval handles. Raw Page/CDP/evaluation access is unavailable.
A compatibility borrower has raw authority and does not enforce owner policy.

### Record a browser walkthrough

Record a short clip to demonstrate work in a pull request, progress update, demo,
or handoff. Use browser-pilot CLI 0.9.0 or newer and desktop Chrome 153 or newer.
Open a demo tab and start its named session with the default browser-pilot daemon.

```sh
bp connect --name demo --target-url localhost:3000
bp record video -s demo -f .flightplan-runs/walkthrough.mp4 --label "Save a filtered view"
```

Wait for the recording message. Lint the flow and run it on the same session
in a second terminal.

```sh
flightplan lint demo.toml &&
  flightplan run demo.toml --session demo --frozen --no-lock-write
```

Browser-pilot saves the clip when Flightplan returns control. Keep the demo on
one tab and use assertions to verify the result. The recorder saves to the path
passed with `-f`. See the [walkthrough skill](skills/recording-pr-walkthroughs/SKILL.md)
for playback and GitHub attachments.

## Action guards

```toml
[config.ai]
enabled = true

[config.guard]
mode = "shadow"
policy = "Allow reading orders. Deny refunds, payments, and deletions."
policy_version = "orders-v1"
api_key_env = "TYPESAFE_API_KEY"
images = "deny"
timeout_ms = 3000
max_evaluations = 100
```

Remote guards require explicit AI permission, including shadow mode. Global zero call/cost limits
block evaluation before transport, and zero screenshot limits block model image capture. See
[execution policy](EXECUTION_POLICY.md) for migration and trusted host callback behavior.

`shadow` evaluates actions with a separate positive budget but cannot veto them, including on timeout or
observer failure. `enforce` blocks deny and unknown verdicts before input. It requires a trusted
dispatcher and negotiated assurance; missing support fails with `atomic_dispatch_unavailable`
or `dispatch_assurance_unavailable`. Start in shadow to evaluate a policy against your own fixtures.

For BP native mouse/keyboard input, the trusted host must explicitly accept its guarantee:

```ts
import { nativeOwnerActionDriverFactory } from '@svilupp/flightplan';

const driverFactory = nativeOwnerActionDriverFactory({
  requiredAssurance: 'owner-serialized-prechecked-native',
});
```

Set `browser.dialog = "fail"`. Unsupported actions, screenshots, raw evaluation and learned
extraction fail explicitly; bounded explicit extraction uses the typed read port. The default
`renderer-same-task-dom` requirement refuses native-only owners. Native prechecks retain the
prepared target and verify evidence, but page JavaScript can change before input; they do not
provide renderer atomicity or prove a backend transaction.

Local guards can veto owner-prepared actions but cannot override installed root policy.
Custom `RunOptions.actionGuard` hosts provide `identify`, `dispatch`, `dispatchAssurance` and
`requiredAssurance`. They must bind approvals to the current document, target, resource, owner
epoch and grant; revalidate those identities; reject changed targets; preserve dispatch receipts;
and never repeat uncertain mutations. Model approval cannot add capabilities.

JEV independently checks policy, intent and evidence sufficiency, requiring 0.99 for each.
Malformed or unavailable answers return unknown. Images require verified safe, fresh evidence
bound to the proposal; native configured capture is unavailable. Page text is untrusted evidence.
`trace.jsonl` records bounded `guard_decision` events without payloads, DOM, images or credentials.

## Yield to a host task

```toml
[[steps]]
id = "find_order"
do = "yield"
task = "Open order D123 without submitting changes."
timeout_ms = 10000

[[steps.assert]]
type = "url"
url = "https://admin.example.com/orders/D123"
match = "origin_path"
```

A yield step requires an injected `RunOptions.yieldHost` and at least one return assertion.
`createNamedSessionYieldHost` supports same-process BP borrowing: release Flightplan control,
acquire host control, perform the task, verify handback, acquire a fresh Flightplan grant,
refresh observations, then check return assertions. Competing controllers may receive busy;
the helper does not reserve transfer priority. TOML does not launch an agent.

Custom `YieldHost` implementations supply checkpoint storage, caller/input binding, owner/page
identity, exclusive lease transfer, the bounded callback, fresh observations and return checks.
Release must revoke queued commands and drain in-flight input. The callback receives an abort
signal and deadline; timeout or cancellation requests revocation and never resumes prior actions.

`resumeYield` atomically claims an opaque checkpoint from `yielded` to `reacquiring`.
Wrong bindings, expired or duplicate claims, stale grants, changed owner/page identity and failed
return checks stop continuation. Checkpoints retain dispatch receipts without raw secrets.
`memoryCheckpointStore` supports one live process; durable hosts supply an atomic `CheckpointStore`.
Neither helper restores a crashed runner's program counter or provides CLI restart/resume.

## Package compatibility

Flightplan 0.8 requires BP `^0.11.0`, including its named borrowing and typed owner APIs.
Test a prerelease build with `bun run test:package /absolute/path/browser-pilot-0.11.0.tgz`.

Release BP first, update the consumer lock from the registry, rerun packed API/runtime and
named-owner fixtures, then release Flightplan.
