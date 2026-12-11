# flutter-bridge — Bridge Protocol

Status: 1.0.0
Package: `flutter_dev_bridge`
Transport: Dart VM Service service extensions

## 1. Transport model

The bridge is a set of service extensions registered with
`BindingBase.registerServiceExtension` (Flutter). On the wire they are ordinary
VM Service RPCs named:

```
ext.flutter.bridge.<domain>.<op>
```

Rules derived from the VM Service protocol:

- Every call takes the current `isolateId` plus the op parameters, all strings.
- The registered extension RPCs of an isolate are listed in `Isolate.extensionRPCs`.
  A `ServiceExtensionAdded` event is emitted when an extension registers, and
  `Extension` stream events carry `extensionKind` + `extensionData` for pushes.
- The framework convention (shared with `ext.flutter.*` extensions): parameters
  are sent as a string map; a single `payload` parameter carries the JSON
  request; the response is a string map with a `result` string holding the JSON
  response.
- Errors: an op returns `ok: false` with a documented `error.code`; a thrown
  error that escapes the handler is reported as `INTERNAL` (with a stack in
  `details`). The VM Service itself only sees a successful string-map result.

The bridge does **not** invent a second transport. A client that can talk to the
VM Service can talk to the bridge.

### 1.1 Registration guard and modes

Nothing registers when `kReleaseMode` is true. Profile mode registers the read
surface but rejects mutating ops (`ui.*`, `state.setState`, `actions.runAction`,
`flows.run`) with `DISABLED`, because they are debug-only. `core.ping` reports
`mode: "debug" | "profile" | "release"` and only advertises capabilities that can
actually run.

### 1.2 Authentication

`FlutterBridgeConfig.authToken` (set from the server's `BRIDGE_AUTH_TOKEN`) turns
on shared-secret authentication:

- Every payload carries `"token": "<secret>"` next to `v` and `args`.
- The registrar validates the token **before** dispatch, including for
  `core.ping`. A missing or wrong token returns the same `UNAUTHORIZED` error
  (same code and message), so ping cannot be used to probe the token.
- An undecodable payload is rejected as `BAD_REQUEST` before the token can be
  read; this leaks nothing about the token.
- With no token configured the field is omitted and the bridge is
  unauthenticated (the default; the VM Service is loopback-only).

## 2. Envelope

Request (`payload` parameter, JSON):

```json
{
  "v": 1,
  "id": "optional client correlation id",
  "args": { },
  "token": "optional shared secret when BRIDGE_AUTH_TOKEN is configured"
}
```

Response (`result` string, JSON):

```json
{
  "v": 1,
  "id": "echoed when provided",
  "ok": true,
  "data": { },
  "meta": { "elapsedMs": 3 }
}
```

`meta.elapsedMs` is emitted on **every** successful response.

Error response:

```json
{
  "v": 1,
  "id": "…",
  "ok": false,
  "error": {
    "code": "NOT_FOUND",
    "message": "no state path 'cart.itms'",
    "details": { "path": "cart.itms", "suggestions": ["cart.items"] }
  }
}
```

For `INTERNAL`, `details.stack` carries the stack of the unexpected error.

## 3. Handshake and versioning

### `ext.flutter.bridge.core.ping`

No args.

```json
{ "data": {
    "protocol": "1.0.0",
    "bridge": "0.1.0",
    "flutter": "3.x", "dart": "3.x",
    "mode": "debug | profile | release",
    "capabilities": ["logs","objects","screen","frames","ui","state.read","state.write","actions","flows","net"],
    "limits": { "logBuffer": 10000, "maxTreeDepth": 64, "maxPayloadBytes": 1048576 }
} }
```

Capabilities are truthful: `ui` only appears in debug mode; `state.write` only
when the app allows writes and at least one registered path is writable;
`actions`/`flows`/`net` only when the app passed those registries; `state.read`
only with a `StateRegistry`. A client must ignore unknown fields and must not
assume a capability it did not see.

Semantics: minor protocol version = additive ops/fields; major = breaking. The
MCP server supports the last two major versions.

### `ext.flutter.bridge.core.getAppInfo`

```json
{ "data": {
    "appName": "demo_app", "packageName": "com.example.demo",
    "version": "1.2.3+45", "buildMode": "debug",
    "platform": "windows | android | ios | macos | linux | web",
    "device": "Windows desktop | emulator-5554",
    "locale": "es_ES", "themeMode": "light", "textScale": 1.0,
    "lifecycleState": "resumed",
    "route": "/checkout", "routeStack": ["/", "/cart", "/checkout"]
} }
```

`device` is reported only when `FlutterBridgeConfig.device` is set; fields the
app did not configure are omitted.

### `ext.flutter.bridge.core.setConfig`

```json
{ "args": { "redact": ["Bearer \\S+"], "logBuffer": 20000, "maxScreenshotPixels": 4000000 } }
→ { "data": { "applied": ["redact"] } }
```

New redaction patterns apply to the app's log buffer and network capture from
that point on, and the server mirrors them onto its own buffers.

## 4. Object ids

- Values returned by bridge ops may contain object references:
  `{ "$ref": "obj_12", "$type": "CartModel" }`.
- `state.getState` additionally exposes the reference at the **top level** of
  `data`: `{ "path": "cart", "value": { "$ref": "obj_12", "$type": "CartModel" }, "$ref": "obj_12" }`.
  This lets a client read the id without digging into `value`.
- `obj_<n>` ids belong to a group (default: the bridge session; flow screenshots
  use the run id).
- `ext.flutter.bridge.objects.dispose` frees ids (this op is registered and
  reachable over the normal extension path):

```json
{ "args": { "ids": ["obj_12"], "group": "flow_checkout_3" } }
→ { "data": { "disposed": 1 } }
```

- Clients should call it when a tool call's output has been consumed, mirroring
  the inspector `disposeId` model, so long agent sessions do not retain app
  objects.
- The store caps each group (2000 objects) and the number of groups (200); an
  overflowing group fails with `INTERNAL` and a message telling the client to
  dispose it.

## 5. Error codes

| Code | Meaning |
|---|---|
| `BAD_REQUEST` | malformed payload or args |
| `UNAUTHORIZED` | bridge auth token missing or wrong (`BRIDGE_AUTH_TOKEN` / `authToken`) |
| `NOT_FOUND` | unknown path, action, flow, target, id |
| `CONFLICT` | duplicated registration |
| `UNSUPPORTED` | op unavailable (mode, capability, platform) |
| `DISABLED` | op exists but is disabled by config (e.g. `setState`, UI in profile) |
| `TARGET_AMBIGUOUS` | a UI target matched more than one widget |
| `TIMEOUT` | wait/flow step exceeded its timeout |
| `EXPECTATION_FAILED` | flow assert failed |
| `INTERNAL` | unexpected error (details include stack) |

## 6. Events (push)

Events are posted with `developer.postEvent` and arrive on the VM `Extension`
stream with `extensionKind: "ext.flutter.bridge.event"`:

```json
{ "extensionKind": "ext.flutter.bridge.event",
  "extensionData": {
    "type": "log | state | action | flow | frame | net",
    "seq": 42, "ts": "2026-12-10T12:00:00.000Z",
    "group": "optional correlation group",
    "payload": { } } }
```

- `seq` is monotonic per app run and shared by every event type; a client that
  reconnects can request logs since a seq (see `logs.getLogs`).
- A flow `group` propagates to the run, every `flow` event, the flow's timeline
  entries and the result.
- Subscriptions are managed by the bridge: `logs.watch`, `state.watch`,
  `frames.watch` and `net.watch` enable a type; no watchers → nothing is posted
  (no overhead).

## 7. Domains and ops

`capability` marks what the op needs; `debug` marks debug-only ops.

### 7.1 logs

| Op | Args | Data |
|---|---|---|
| `logs.getLogs` | `{ sinceSeq?: int, level?: "trace".."fatal", tags?: string[], regex?: string, limit?: int }` | `{ entries: [{ seq, ts, level, tag, message, error?, stack? }], nextSeq }` |
| `logs.clearLogs` | `{}` | `{ cleared: int }` |
| `logs.watch` / `logs.unwatch` | `{}` | `{ watching: bool }` |

Log sources, as implemented:

- `FlutterBridge.log(tag, message, level: …)` structured logs (the app buffer).
- `FlutterError.onError` and `PlatformDispatcher.onError` captured by the bridge.
- `debugPrint` is intercepted by the bridge's log capture (tag `print`) while it
  is installed.
- `print` and `stderr` reach the server through the `flutter run` process
  stdout/stderr (tag `flutter`).
- `developer.log` and framework log records arrive on the VM `Logging` stream,
  which the MCP server subscribes to independently.

### 7.2 state

| Op | Args | Data |
|---|---|---|
| `state.listPaths` | `{ prefix?: string }` | `{ paths: [{ path, type, readable, writable }] }` |
| `state.getState` | `{ path }` | `{ path, value, $ref? }` (top-level `$ref` for non-JSON values) |
| `state.setState` (debug) | `{ path, value }` | `{ path, value }` |
| `state.watch` / `state.unwatch` | `{ path }` | `{ watching: bool }` |
| `state.snapshot` | `{ label }` | `{ label, ts, values: { path: value } }` |
| `state.diff` | `{ fromLabel, toLabel }` | `{ changes: [{ path, before, after }] }` |

`value` is JSON-encodable; non-encodable objects become `$ref` entries.
`setState` requires `BRIDGE_ALLOW_STATE_WRITE=true` on the client side and the
bridge config `allowStateWrite` (both must allow it), and is debug-only.

### 7.3 actions

| Op | Args | Data |
|---|---|---|
| `actions.listActions` | `{}` | `{ actions: [{ name, description?, argsSchema }] }` |
| `actions.runAction` (debug) | `{ name, args? }` | `{ name, result, durationMs, timelineTag }` |

An action error returns `ok: false` with the thrown error in the message.

### 7.4 ui

Target selector (used by interaction ops):

```json
{ "by": "key | text | semantics | type | inspectorId | offset",
  "value": "checkout_button",
  "index": 0, "exact": true }
```

| Op | Args | Data |
|---|---|---|
| `ui.tap` (debug) | `{ target, warnIfMissed?: bool }` | `{ tapped: target, rect, via: "pointer" \| "harness" }` |
| `ui.longPress` (debug) | `{ target, durationMs? }` | `{ pressed, durationMs, rect }` |
| `ui.drag` (debug) | `{ target, dx, dy, durationMs? }` | `{ dragged, dx, dy }` |
| `ui.scroll` (debug) | `{ target?, dx?, dy?, untilVisible?: target }` | `{ scrolled: { dx, dy } }` |
| `ui.enterText` (debug) | `{ target?, text, submit?: bool }` | `{ text, submitted }` |
| `ui.pressKey` (debug) | `{ key: "enter \| escape \| tab \| backspace \| arrowDown \| …" }` | `{ key }` |
| `ui.navigate` (debug) | `{ op: "push \| pop \| replace \| go", location?, arguments? }` | `{ route, routeStack }` |
| `ui.route` | `{}` | `{ route, routeStack }` |
| `ui.lifecycle` | `{}` | `{ state, locale, themeMode, brightness }` |

`TARGET_AMBIGUOUS` is returned when multiple widgets match and `index` is not
given; `details.candidates` lists `{ inspectorId, type, text, rect }` for each.
In a `WidgetTesterHarness`, steps go through the tester (`via: "harness"`) and
`rect` may be null.

### 7.5 screen

| Op | Args | Data |
|---|---|---|
| `screen.capture` | `{ target?, margin?: int, maxPixelRatio?: double, format?: "png" }` | `{ bytes: int, base64: string, width, height, pixelRatio }` |
| `screen.captureRegion` | `{ rect, maxPixelRatio? }` | same |

Uses the render tree (`RenderRepaintBoundary.toImage`) or the inspector's
screenshot path for a specific node. `maxScreenshotPixels` bounds the pixel
ratio. Formats other than PNG return `UNSUPPORTED`. The MCP server converts
`base64` into MCP image content and never logs it.

### 7.6 frames

| Op | Args | Data |
|---|---|---|
| `frames.stats` | `{ reset?: bool }` | `{ count, janky, budgetMs, worstMs, p50Ms, p95Ms, p99Ms, buildP95Ms, rasterP95Ms, last: [{ buildMs, rasterMs }] }` |
| `frames.watch` / `frames.unwatch` | `{}` | `{ watching: bool }` |

Collected with `SchedulerBinding.addTimingsCallback`; the jank budget is derived
from the display refresh rate (16 ms at 60 Hz).

### 7.7 net

The bridge net capture complements the official `dart:io` VM extensions
(`ext.dart.io.getHttpProfile`, `getHttpProfileRequest`, `clearHttpProfile`,
`httpEnableTimelineLogging`) which already profile `dart:io` HTTP traffic without
any bridge. The bridge adds what the VM cannot see: request/response bodies from
`package:http` wrappers, gRPC, websockets and app-level API clients.

| Op | Args | Data |
|---|---|---|
| `net.watch` / `net.unwatch` | `{}` | `{ watching: bool }` |
| `net.getRequests` | `{ sinceSeq?, limit? }` | `{ entries: [{ seq, ts, id, method, uri, status?, durationMs, bytes, redacted }], nextSeq }` |
| `net.getRequest` | `{ id, includeBody?: bool }` | `{ requestHeaders, responseHeaders, requestBody?, responseBody? }` |
| `net.clear` | `{}` | `{ cleared: int }` |

Bodies are redacted with the configured rules before leaving the app.

### 7.8 flows

| Op | Args | Data |
|---|---|---|
| `flows.list` | `{}` | `{ flows: [{ name, description?, steps: int, paramsSchema? }] }` |
| `flows.run` (debug) | `{ name, params?, group? }` | `{ runId, status: "running" }` |
| `flows.status` | `{ runId }` | `{ runId, status: "running \| passed \| failed \| cancelled", currentStep, total }` |
| `flows.cancel` | `{ runId }` | `{ cancelled: bool }` |
| `flows.result` | `{ runId, includeScreenshots?: bool }` | see below |

Result:

```json
{ "runId": "flow_7", "name": "checkout", "group": "checkout_ui",
  "status": "failed", "startedAt": "…", "finishedAt": "…",
  "steps": [
    { "index": 0, "type": "tap", "args": { "text": "Add to cart" }, "status": "passed", "durationMs": 84 },
    { "index": 1, "type": "expect", "args": { "widget": "CartBadge", "text": "2" }, "status": "failed",
      "error": { "code": "EXPECTATION_FAILED", "message": "CartBadge text was '1'" },
      "screenshot": "failed_1", "logs": [12, 13] }
  ],
  "screenshots": { "failed_1": { "$ref": "obj_7", "$type": "Uint8List" } } }
```

- `logs` contains the real log sequence ids produced while that step ran (at
  most the newest 100 per step).
- `screenshot` on a step is the label; the bytes live in `screenshots` behind a
  `$ref` (only present when `includeScreenshots` is true). A run keeps at most
  10 screenshots; further captures are skipped and logged as a warning.
- `{{param}}` placeholders in step keys and string values are replaced from
  `flows.run.params`; a value that is exactly `{{name}}` keeps the param's JSON
  type. Unknown params fail fast with `BAD_REQUEST` naming every missing one.

Flow step types: `tap`, `long_press`, `drag`, `scroll`, `enter_text`, `press_key`,
`navigate`, `wait_until`, `expect`, `expect_state`, `run_action`, `set_state`,
`snapshot`, `screenshot`, `log`, `delay`. Every step is tagged in the VM
timeline as `flutter-bridge flow=<name> step=<i> <type>` so CPU samples can be
filtered per step.

Flow YAML (the syntax the engine accepts):

```yaml
name: checkout
params:
  qty: { type: integer, default: 1 }
steps:
  - tap: { text: "Add to cart" }
  - expect: { widget: CartBadge, text: "1" }
  - enter_text: { key: searchField, text: "{{query}}" }
  - wait_until: { finder: { text: "Laptop Pro" }, timeout: 5s }
  - screenshot: { label: after_search }
  - run_action: { name: checkout, args: { qty: "{{qty}}" } }
  - expect_state: { path: cart.items, equals: [] }
```

Flow definitions are loaded from YAML assets (`FlowRegistry.loadFromAssets`,
e.g. `examples/demo_app/assets/flows/smoke.yaml`) or registered in Dart
(`FlowRegistry.register(...)`).

## 8. Compatibility and deprecation

- Ops are never removed within a major version; they are marked deprecated in
  this document and removed only on a major bump.
- New optional fields may appear in responses at any time; clients must ignore
  unknown fields.
- `UNSUPPORTED` is returned (never silently ignored) when an op is not
  registered on the current app/mode/platform.

## 9. Official (non-bridge) extensions used alongside

For completeness, the MCP server also calls these VM-provided extensions:

- Flutter inspector: `ext.flutter.inspector.*` (widget tree, details, children,
  parent chain, properties, selection, `screenshot`, pub roots, object disposal).
- `dart:io`: `ext.dart.io.getHttpProfile`, `getHttpProfileRequest`,
  `clearHttpProfile`, `httpEnableTimelineLogging`, `getSocketProfile`,
  `socketProfilingEnabled`, `clearSocketProfile`, `getOpenFiles`,
  `getSpawnedProcesses`.
- Framework dumps and debug flags registered by `WidgetsBinding`/`RendererBinding`
  (exact names verified per SDK version).

## 10. Example client sequence

```
→ ext.flutter.bridge.core.ping { payload: {"v":1,"args":{}} } →
← { ok: true, data: { protocol: "1.0.0", capabilities: [...], ... }, meta: { elapsedMs: 1 } }
   (with BRIDGE_AUTH_TOKEN: {"v":1,"args":{},"token":"…"}; a wrong token answers
    { ok: false, error: { code: "UNAUTHORIZED", ... } } and nothing else)
→ ext.flutter.bridge.core.getAppInfo {} →
← { ok: true, data: { route: "/", device: "Windows desktop", ... } }
→ ext.flutter.bridge.logs.watch {} →
→ ext.flutter.bridge.state.watch { path: "cart.items" } →
→ ext.flutter.bridge.ui.tap { target: { by: "text", value: "Add to cart" } } →
← { ok: true, data: { tapped: ..., rect: ... } }
     (Extension stream) ← { type: "state", payload: { path: "cart.items", value: [...] } }
     (Extension stream) ← { type: "log", payload: { level: "info", tag: "cart", message: "item added" } }
→ ext.flutter.bridge.flows.run { name: "checkout", params: { qty: 1 } } →
← { ok: true, data: { runId: "flow_1", status: "running" } }
→ ext.flutter.bridge.flows.result { runId: "flow_1", includeScreenshots: true } →
← { ok: true, data: { status: "passed", steps: [...], screenshots: { "after_search": { "$ref": "obj_3", "$type": "Uint8List" } } } }
→ ext.flutter.bridge.objects.dispose { ids: ["obj_3"], group: "flow_1" } →
```
