# flutter-bridge — Bridge Protocol

Status: Draft 1.0-draft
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
- Errors: the callback throws, the VM Service reports a JSON-RPC error. The
  message is always `<code>: <human message>` where `<code>` is one of §5.

The bridge does **not** invent a second transport. A client that can talk to the
VM Service can talk to the bridge.

### 1.1 Registration guard

Nothing registers when `kReleaseMode` is true. Profile mode registers the read
surface but disables mutating ops (`ui.*`, `state.setState`, `actions.run`,
`flows.run`), which are debug-only.

## 2. Envelope

Request (`payload` parameter, JSON):

```json
{
  "v": 1,
  "id": "optional client correlation id",
  "args": { }
}
```

Response (`result` string, JSON):

```json
{
  "v": 1,
  "id": "echoed when provided",
  "ok": true,
  "data": { },
  "meta": { "elapsedMs": 3, "capability": "state" }
}
```

Error response:

```json
{
  "v": 1,
  "id": "…",
  "ok": false,
  "error": { "code": "NOT_FOUND", "message": "no state path 'cart.itms'", "details": { "path": "cart.itms", "suggestions": ["cart.items"] } }
}
```

## 3. Handshake and versioning

### `ext.flutter.bridge.core.ping`

No args.

```json
{ "data": {
    "protocol": "1.0.0",
    "bridge": "0.1.0",
    "flutter": "3.x", "dart": "3.x",
    "mode": "debug | profile",
    "capabilities": ["logs","objects","state.read","state.write","actions","ui","screen","flows","frames","net"],
    "limits": { "logBuffer": 10000, "maxTreeDepth": 64, "maxPayloadBytes": 1048576 }
} }
```

Semantics: minor protocol version = additive ops/fields; major = breaking. A
client must ignore unknown fields. The MCP server supports the last two major
versions.

### `ext.flutter.bridge.core.getAppInfo`

```json
{ "data": {
    "appName": "demo_app", "packageName": "com.example.demo",
    "version": "1.2.3+45", "buildMode": "debug",
    "platform": "windows | android | ios | macos | linux | web",
    "device": "Windows desktop | emulator-5554",
    "locale": "es_ES", "themeMode": "light", "textScale": 1.0,
    "route": "/checkout", "routeStack": ["/", "/cart", "/checkout"]
} }
```

### `ext.flutter.bridge.core.setConfig`

```json
{ "args": { "redact": ["Bearer \\S+"], "logBuffer": 20000, "maxScreenshotPixels": 4000000 } }
→ { "data": { "applied": ["redact"] } }
```

## 4. Object ids

- Values returned by bridge ops may contain object references:
  `{ "$ref": "obj_12", "$type": "CartModel" }`.
- `obj_<n>` ids belong to a group (default: the bridge session).
- `ext.flutter.bridge.objects.dispose` frees ids:

```json
{ "args": { "ids": ["obj_12"], "group": "flow_checkout_3" } }
→ { "data": { "disposed": 1 } }
```

- Clients should call it when a tool call's output has been consumed, mirroring
  the inspector `disposeId` model, so long agent sessions do not retain app
  objects.

## 5. Error codes

| Code | Meaning |
|---|---|
| `BAD_REQUEST` | malformed payload or args |
| `NOT_FOUND` | unknown path, action, flow, target, id |
| `CONFLICT` | duplicated registration |
| `UNSUPPORTED` | op unavailable (mode, capability, platform) |
| `DISABLED` | op exists but is disabled by config (e.g. `setState`) |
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

- `seq` is monotonic per session; a client that reconnects can request logs
  since a seq (see `logs.getLogs`).
- Subscriptions are managed by the bridge: an op `watch.*` enables a type; no
  watchers → nothing is posted (no overhead).

## 7. Domains and ops

`capability` marks what the op needs; `mode` marks debug-only ops.

### 7.1 logs

| Op | Args | Data |
|---|---|---|
| `logs.getLogs` | `{ sinceSeq?: int, level?: "trace".."fatal", tags?: string[], regex?: string, limit?: int }` | `{ entries: [{ seq, ts, level, tag, message, error?, stack? }], nextSeq }` |
| `logs.clearLogs` | `{}` | `{ cleared: int }` |
| `logs.watch` / `logs.unwatch` | `{}` | `{ watching: bool }` |

Log sources: `print`/`debugPrint` interception, `FlutterError.onError`,
`PlatformDispatcher.onError`, `developer.log`, and structured logs emitted by
the app (`FlutterBridge.log('tag', 'msg', level: ...)`).

### 7.2 state

| Op | Args | Data |
|---|---|---|
| `state.listPaths` | `{ prefix?: string }` | `{ paths: [{ path, type, readable: bool, writable: bool }] }` |
| `state.getState` | `{ path }` | `{ path, value, $ref? }` |
| `state.setState` (debug) | `{ path, value }` | `{ path, value }` |
| `state.watch` / `state.unwatch` | `{ path }` | `{ watching: bool }` |
| `state.snapshot` | `{ label }` | `{ label, ts, values: { path: value } }` |
| `state.diff` | `{ fromLabel, toLabel }` | `{ changes: [{ path, before, after }] }` |

`value` is JSON-encodable; non-encodable objects become `$ref` entries.
`setState` is gated by `BRIDGE_ALLOW_STATE_WRITE` on the client side and the
bridge config `allowStateWrite` (both must allow it).

### 7.3 actions

| Op | Args | Data |
|---|---|---|
| `actions.listActions` | `{}` | `{ actions: [{ name, description?, argsSchema }] }` |
| `actions.runAction` (debug) | `{ name, args? }` | `{ name, result, durationMs, timelineTag }` |

An action error returns `ok: false` with the thrown error in `details.error`.

### 7.4 ui

Target selector (used by interaction ops):

```json
{ "by": "key | text | semantics | type | inspectorId | offset",
  "value": "checkout_button",
  "index": 0, "exact": true }
```

| Op | Args | Data |
|---|---|---|
| `ui.tap` (debug) | `{ target, warnIfMissed?: bool }` | `{ tapped: target, rect }` |
| `ui.longPress` (debug) | `{ target, durationMs? }` | same |
| `ui.drag` (debug) | `{ target, dx, dy, durationMs? }` | same |
| `ui.scroll` (debug) | `{ target?, dx?, dy?, untilVisible?: target }` | `{ scrolled: { dx, dy } }` |
| `ui.enterText` (debug) | `{ target?, text, submit?: bool }` | `{ text, submitted }` |
| `ui.pressKey` (debug) | `{ key: "enter | escape | tab | backspace | arrowDown | …" }` | `{ key }` |
| `ui.navigate` (debug) | `{ op: "push | pop | replace | go", location?, arguments? }` | `{ route, routeStack }` |
| `ui.route` | `{}` | `{ route, routeStack }` |
| `ui.lifecycle` | `{}` | `{ state: "resumed | inactive | paused | detached", locale, themeMode }` |

`TARGET_AMBIGUOUS` is returned when multiple widgets match and `index` is not
given; `details.candidates` lists `{ inspectorId, type, text, rect }` for each.

### 7.5 screen

| Op | Args | Data |
|---|---|---|
| `screen.capture` | `{ target?, margin?: int, maxPixelRatio?: double, format?: "png" }` | `{ bytes: int, base64: string, width, height, pixelRatio }` |
| `screen.captureRegion` | `{ rect, maxPixelRatio? }` | same |

Uses the render tree (`RenderRepaintBoundary.toImage`) or the inspector's
screenshot path for a specific node. The MCP server converts `base64` into MCP
image content and never logs it.

### 7.6 frames

| Op | Args | Data |
|---|---|---|
| `frames.stats` | `{ reset?: bool }` | `{ count, janky, worstMs, p50Ms, p95Ms, p99Ms, last: [{ buildMs, rasterMs }] }` |
| `frames.watch` / `frames.unwatch` | `{}` | `{ watching: bool }` |

Collected with `SchedulerBinding.addTimingsCallback`; jank = frame over budget.

### 7.7 net

The bridge net capture complements the official `dart:io` VM extensions
(`ext.dart.io.getHttpProfile`, `getHttpProfileRequest`, `clearHttpProfile`,
`httpEnableTimelineLogging`) which already profile `dart:io` HTTP traffic without
any bridge. The bridge adds what the VM cannot see: request/response bodies from
`package:http` wrappers, gRPC, websockets and app-level API clients.

| Op | Args | Data |
|---|---|---|
| `net.watch` / `net.unwatch` | `{}` | `{ watching: bool }` |
| `net.getRequests` | `{ sinceSeq?, limit? }` | `{ entries: [{ seq, ts, id, method, uri, status?, durationMs, bytes, redacted: bool }], nextSeq }` |
| `net.getRequest` | `{ id, includeBody?: bool }` | `{ requestHeaders, responseHeaders, requestBody?, responseBody? }` |
| `net.clear` | `{}` | `{ cleared: int }` |

Bodies are redacted with the configured rules before leaving the app.

### 7.8 flows

| Op | Args | Data |
|---|---|---|
| `flows.list` | `{}` | `{ flows: [{ name, description?, steps: int, paramsSchema? }] }` |
| `flows.run` (debug) | `{ name, params?, group? }` | `{ runId, status: "running" }` |
| `flows.status` | `{ runId }` | `{ runId, status: "running | passed | failed | cancelled", currentStep, total }` |
| `flows.cancel` | `{ runId }` | `{ cancelled: bool }` |
| `flows.result` | `{ runId, includeScreenshots?: bool }` | see below |

Result:

```json
{ "runId": "flow_7", "name": "checkout", "status": "failed", "startedAt": "…", "finishedAt": "…",
  "steps": [
    { "index": 0, "type": "tap", "args": { "text": "Add to cart" }, "status": "passed", "durationMs": 84 },
    { "index": 1, "type": "expect", "args": { "widget": "CartBadge", "text": "2" }, "status": "failed",
      "error": { "code": "EXPECTATION_FAILED", "message": "CartBadge text was '1'" },
      "screenshot": "shot_3", "logs": [12, 13] }
  ],
  "screenshots": { "shot_3": "obj_shot_3" } }
```

Flow step types: `tap`, `long_press`, `drag`, `scroll`, `enter_text`, `press_key`,
`navigate`, `wait_until`, `expect`, `expect_state`, `run_action`, `set_state`,
`snapshot`, `screenshot`, `log`, `delay`. Every step is tagged in the VM
timeline as `flutter-bridge flow=<name> step=<i> <type>` so CPU samples can be
filtered per step.

Flow definitions are loaded from YAML assets (`assets/flows/*.yaml`) or
registered in Dart (`FlowRegistry.add(...)`).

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
→ ext.flutter.bridge.core.ping {} →
← { ok: true, data: { protocol: "1.0.0", capabilities: [...], ... } }
→ ext.flutter.bridge.core.getAppInfo {} →
← { ok: true, data: { route: "/", ... } }
→ ext.flutter.bridge.logs.watch {} →
→ ext.flutter.bridge.state.watch { path: "cart.items" } →
→ ext.flutter.bridge.ui.tap { target: { by: "text", value: "Add to cart" } } →
← { ok: true, data: { tapped: ..., rect: ... } }
     (Extension stream) ← { type: "state", payload: { path: "cart.items", value: [...] } }
     (Extension stream) ← { type: "log", payload: { level: "info", tag: "cart", message: "item added" } }
→ ext.flutter.bridge.flows.run { name: "checkout" } →
← { ok: true, data: { runId: "flow_1", status: "running" } }
→ ext.flutter.bridge.flows.result { runId: "flow_1", includeScreenshots: true } →
← { ok: true, data: { status: "passed", steps: [...] } }
→ ext.flutter.bridge.objects.dispose { ids: [...] } →
```
