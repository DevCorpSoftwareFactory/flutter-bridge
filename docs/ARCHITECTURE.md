# flutter-bridge — Architecture

Status: 1.0.0
Scope: agent-driven development, inspection and control of Flutter apps through the Dart VM Service and an in-app bridge package.

## 1. Purpose

flutter-bridge is a communication bridge between an AI coding agent (running in an MCP-capable host) and a live Flutter application. It exposes the full runtime surface of a Flutter app as structured MCP tools:

- The **VM Service** layer: isolates, execution, debugger, profiling, memory, timeline.
- The **Flutter framework** layer: widget inspector, render/semantics/focus/layer dumps, screenshots.
- The **application** layer: routes, state, business actions, UI interaction, reproducible flows.
- The **toolchain** layer: launching, attaching, hot reload/restart, building, size analysis.

The project is deliberately **not** a reimplementation of DevTools. DevTools is a human-facing UI over the same VM Service; flutter-bridge is an agent-facing API over it, plus capabilities the VM does not have (state, actions, flows) provided by the in-app bridge.

## 2. Goals and non-goals

### Goals

- One agent-callable surface covering everything the VM Service and the Flutter inspector expose.
- Attach to any running debug/profile session, or launch and control one.
- In-app bridge for state, actions, typed UI interaction and reproducible flows.
- Push events (logs, state changes, flow progress) delivered to the client in real time.
- Zero impact on release builds: the bridge compiles to a no-op outside debug/profile.
- Local-only by default: the VM Service is never exposed beyond loopback.
- Optional shared-secret authentication for the bridge on shared machines.
- Graceful degradation: works with only the VM Service; gains capabilities when the bridge is installed.

### Non-goals

- A GUI. DevTools remains the human tool; we expose `session_devtools_uri` for it.
- Release-mode introspection. The VM Service is a debug/profile feature.
- Remote/multi-machine operation. Loopback only.
- Replacing IDE debuggers. We expose the same primitives to an agent.

## 3. System overview

```
┌─────────────────────────────┐
│ MCP host (OpenCode, etc.)   │
│   agent ⇄ MCP client        │
└──────────────┬──────────────┘
               │ MCP (stdio)
┌──────────────▼───────────────────────────────┐
│ flutter-bridge-mcp (TypeScript)              │
│                                              │
│  SessionManager ─ FlutterToolController      │
│        │               │ (flutter run --machine,
│        │               │  flutter attach --debug-uri)
│        ▼               ▼                     │
│  VmServiceClient (JSON-RPC over WebSocket)    │
│        │                                     │
│  InspectorClient  BridgeClient  LogStore     │
│  FlowRunner  ResourceStore  Redactor         │
└────────┬─────────────────────────────────────┘
         │ ws://127.0.0.1:<port>/<token>=/ws
┌────────▼─────────────────────────────────────┐
│ Dart VM / Flutter app (debug or profile)      │
│  VM Service (89 RPCs)                        │
│  Flutter framework service extensions        │
│    ext.flutter.inspector.*  (inspector)       │
│    ext.flutter.*           (dumps, flags)     │
│  flutter_dev_bridge (in-app bridge package)   │
│    ext.flutter.bridge.*                      │
│    developer.postEvent → Extension stream    │
└──────────────────────────────────────────────┘
```

Two runtime artifacts:

| Artifact | Language | Lives | Purpose |
|---|---|---|---|
| `flutter_dev_bridge` | Dart package | inside the app (dev_dependency) | expose app-level state, actions, UI interaction, flows; push events |
| `flutter-bridge-mcp` | TypeScript (Node ≥ 20) | outside, registered as MCP server | session control, VM/Inspector clients, tool surface, flow runner |

The installer CLI (`packages/cli`) is distribution glue: it detects the app,
adds the dependency, generates `lib/dev_bridge.dart`, patches `main()` and
registers the MCP server in OpenCode. It is not a runtime component.

## 4. Communication layers

### 4.1 Session discovery

- **Launch**: the MCP server spawns `flutter run --machine` (JSON-RPC over stdin/stdout) in the app directory, selects a device, and parses the VM Service URI from the machine protocol events. Launch options map to argv: `--profile`, `--flavor`, `-t` (entrypoint) and repeated `--dart-define KEY=VALUE`. The URI has the form `http://127.0.0.1:<port>/<token>=/`; the WebSocket endpoint is the same URI with `ws` scheme and `/ws` suffix (verified against Flutter/Dart docs).
- **Attach**: `flutter attach --debug-uri <uri>` for apps already running (started by the user or an IDE), or a direct `VM_SERVICE_URI`.
- **Manual override**: `VM_SERVICE_URI` env var or the `session_attach` tool parameter bypasses discovery.
- DDS (Dart Development Service) sits in front of the VM Service when `flutter run` is used; it is designed to multiplex multiple clients, which is why DevTools and this server can be connected simultaneously. This server connects directly to the VM Service URI and does not use the DDS socket itself.

### 4.2 VM Service client

- Transport: WebSocket, JSON-RPC 2.0.
- Method names are the RPCs documented in the VM Service protocol (`runtime/vm/service/service.md`, 89 RPCs at time of writing).
- Streams are subscribed with `streamListen`/`streamCancel`: `Isolate`, `Debug`, `GC`, `Logging`, `Extension`, `Timeline`, `VMUpdate`, `Profiler`.
- Connection resilience: connect retries 5 times (250 ms · 2ⁿ, capped at 2 s); an unexpected close triggers 10 reconnect attempts (200 ms · 2ⁿ, capped at 5 s). The subscription table is replayed with `streamListen` after every successful reconnect. Failures are recorded as diagnostics, never swallowed.
- Object lifetimes: every object returned by the VM is referenced by an id. The server tracks ids per tool call and disposes what it created (inspector `disposeId`, VM id zones) so a long agent session does not retain app objects.

### 4.3 Bridge protocol

The bridge registers service extensions through `BindingBase.registerServiceExtension` (Flutter API), resulting in VM methods named `ext.flutter.bridge.<domain>.<op>`.

Conventions:

- Request params: a single JSON-encoded `payload` string (service extension params are string maps; encoding one payload keeps types intact). The payload is `{ "v": 1, "args": { … }, "token": "…" }`; `token` is present only when the server has `BRIDGE_AUTH_TOKEN`.
- Response: `{ "result": "<json-encoded payload>" }`, with `meta.elapsedMs` on every success, or a JSON-RPC error for a malformed transport call.
- Authentication: when `FlutterBridgeConfig.authToken` is set, the registrar checks the payload token **before** dispatching any op (including `core.ping`) and answers `UNAUTHORIZED` for a missing or wrong token. The error is identical in both cases, so ping cannot be used to probe the token.
- Object references: bridge-managed ids with an object group per tool call, mirroring the inspector's id/group model; a `dispose` op frees them.
- Push events: `developer.postEvent('ext.flutter.bridge.event', data)` arrives on the Extension stream. Event envelope:

```json
{ "type": "log|action|state|flow|frame|net",
  "seq": 42,
  "ts": "2026-12-10T12:00:00.000Z",
  "payload": { } }
```

- Registration guard: `if (!kReleaseMode)`. In release builds the package registers nothing and exposes no-ops.
- Handshake: `ext.flutter.bridge.core.ping` returns protocol version, package version, Flutter/Dart versions and the enabled capability set; the MCP server uses it to negotiate features.

### 4.4 Toolchain control

`FlutterToolController` owns the `flutter` child process:

- JSON machine protocol for launch/stop/hot reload/hot restart and app/device events.
- Terminal commands of an interactive `flutter run` (r/R, screenshot, tree dumps, DevTools) are not used; the machine protocol and the VM Service cover the same ground.
- `flutter devices`, `flutter pub get`, `flutter analyze`, `flutter build --analyze-size`, `flutter test integration_test/` run as one-shot subprocesses with captured output. The toolchain tools resolve the working directory from the session when `sessionId` is given and from `APP_DIR` otherwise.

## 5. Capability inventory and MCP tool surface

The server registers **113 tools across 18 families**. This section mirrors `docs/TOOLS.md` (generated with `npm run docs:tools`); the names are the source of truth. Every tool returns structured JSON plus a human-readable summary; image-producing tools return MCP image content.

Results larger than the inline limit are stored whole and returned in ordered
pages (`payload.page`, `payload.totalPages`, `payload.chunk`); `payload_page`
fetches the remaining pages and `payload_drop` frees the payload. Nothing is
truncated.


`sessionId` is accepted by every tool that operates on a session (omitted from the tables). The four global tools that do not accept it are `session_devices`, `session_launch`, `session_attach` and `session_list`.

### 5.1 session (9)

| Tool | Capability |
|---|---|
| `session_devices` | one-shot `flutter devices` (machine JSON, text fallback) |
| `session_launch` | launch with device, mode, flavor, dart-defines and entrypoint |
| `session_attach` | attach by VM service URI |
| `session_status` | connection, URIs, isolates, bridge handshake, launch options |
| `session_list` | every session managed by this server |
| `session_hot_reload` | flutter tool `app.restart` or VM `reloadSources` |
| `session_hot_restart` | flutter tool full restart (launched sessions only) |
| `session_devtools_uri` | DevTools URL for the session |
| `session_stop` | stop the app, close the VM connection and remove the session |

### 5.2 logs (3)

| Tool | Capability |
|---|---|
| `logs_tail` | buffered VM/app/process logs with cursor, level, tag and regex filters |
| `logs_errors` | error/fatal entries since a cursor |
| `logs_clear` | clear the server buffer and the app buffer when the bridge is present |

### 5.3 vm (9)

| Tool | Capability |
|---|---|
| `vm_info` | `getVM`/`getVersion`, Dart and Flutter versions |
| `vm_isolates` | isolates, pause state and registered extension RPCs |
| `vm_flags` | `getFlagList` |
| `vm_set_flag` | `setFlag` |
| `vm_streams` | `streamListen`/`streamCancel`, resubscribed after reconnect |
| `vm_memory` | process and isolate-group memory usage |
| `vm_ports` | `getPorts` and queued microtasks |
| `vm_set_name` | `setName` / `setVMName` |
| `vm_eval` | `evaluate` in a library scope (gated by `BRIDGE_ALLOW_EVAL`) |

### 5.4 debug (17)

| Tool | Capability |
|---|---|
| `debug_pause` / `debug_resume` | pause/resume the main isolate |
| `debug_pause_event` | `getIsolatePauseEvent` |
| `debug_stack` | `getStack` with frames and locations |
| `debug_set_pause_mode` | `setIsolatePauseMode` |
| `debug_set_exception_mode` | `setExceptionPauseMode` |
| `debug_add_breakpoint` | script/line or function-entry breakpoints |
| `debug_remove_breakpoint` | remove by breakpoint id |
| `debug_list_breakpoints` | breakpoints of the isolate |
| `debug_eval` | `evaluate` at top level or in a frame (gated) |
| `debug_invoke` | `invoke` a method on an object/class/library |
| `debug_object` | `getObject`, with offset/count for indexables |
| `debug_instances` | `getInstances` by `classId` or `className` |
| `debug_scripts` | `getScripts` and package URI lookups |
| `debug_source_report` | coverage, possible breakpoints, branch coverage |
| `debug_set_library_debuggable` | `setLibraryDebuggable` |
| `debug_kill_isolate` | `kill` (terminates the app for the main isolate) |

### 5.5 inspect (15)

| Tool | Framework extension |
|---|---|
| `inspect_widget_tree` | `getRootWidget`, `getRootWidgetSummaryTree`, `getRootWidgetSummaryTreeWithPreviews`, `getRootWidgetTree` |
| `inspect_details` | `getDetailsSubtree` |
| `inspect_children` | `getChildren`, `getChildrenSummaryTree`, `getChildrenDetailsSubtree` |
| `inspect_parent_chain` | `getParentChain` |
| `inspect_properties` | `getProperties` |
| `inspect_select` / `inspect_selected` | `setSelectionById`, `getSelectedWidget`, `getSelectedSummaryWidget` |
| `inspect_screenshot` | `screenshot` (node id, margin, max pixel ratio) |
| `inspect_layout_node` | `getLayoutExplorerNode` |
| `inspect_set_layout` | `setFlexFit`, `setFlexFactor`, `setFlexProperties` (main and cross alignment together) |
| `inspect_creation_tracked` | `isWidgetCreationTracked` |
| `inspect_pub_roots` / `inspect_set_pub_roots` | `getPubRootDirectories`, `setPubRootDirectories` |
| `inspect_dump` | widget, render, layer, focus, semantics dumps |
| `inspect_debug_flags` | paint size, paint baselines, repaint rainbow, performance overlay, banner, time dilation |

### 5.6 bridge (5)

| Tool | Capability |
|---|---|
| `bridge_status` | bridge handshake and capability set |
| `bridge_app_info` | app/package/version/mode/platform/device/locale/theme/route |
| `bridge_screen_capture` | whole viewport, widget or region → PNG image content |
| `bridge_events` | buffered push events with `sinceSeq`/`nextSeq` |
| `bridge_set_config` | update app redaction, log buffer and screenshot budget |

### 5.7 ui (9, bridge, debug-only)

| Tool | Capability |
|---|---|
| `ui_tap` | tap by key, text, semantics, type, inspector id or offset |
| `ui_long_press` | long press with optional duration |
| `ui_drag` | drag by dx/dy |
| `ui_scroll` | scroll, optionally until a target is visible |
| `ui_enter_text` | enter text and optionally submit |
| `ui_press_key` | send a raw key event |
| `ui_navigate` | push/pop/replace/go through the app's navigation handler |
| `ui_route` | current route and route stack |
| `ui_lifecycle` | lifecycle state, locale, theme mode, brightness |

### 5.8 state (7, bridge)

| Tool | Capability |
|---|---|
| `state_list` | registered paths with readable/writable flags |
| `state_get` | read by dot path, top-level `$ref` for non-JSON values |
| `state_set` | write by dot path (both client and app must allow it) |
| `state_watch` / `state_unwatch` | push state changes as bridge events |
| `state_snapshot` | labeled snapshot of every exposed path |
| `state_diff` | changed paths between two snapshots |

### 5.9 action (2, bridge)

| Tool | Capability |
|---|---|
| `action_list` | registered actions with descriptions and arg schemas |
| `action_run` | run an action with JSON args (debug-only) |

### 5.10 flow (5, bridge)

| Tool | Capability |
|---|---|
| `flow_list` | registered flows with step counts and param schemas |
| `flow_run` | run by name with `params`, `group`, `timeoutMs`, `wait` |
| `flow_status` | running/passed/failed/cancelled plus step progress |
| `flow_cancel` | cancel a running flow |
| `flow_result` | per-step results, errors, log ids and optional screenshot refs |

### 5.11 frames (2, bridge)

| Tool | Capability |
|---|---|
| `frames_stats` | frame count, jank, worst/p50/p95/p99, last frames |
| `frames_watch` | push janky frame events |

### 5.12 net (4, bridge)

| Tool | Capability |
|---|---|
| `net_requests` | captured exchanges with `sinceSeq`/`limit` |
| `net_request_detail` | headers and optional (redacted) bodies |
| `net_watch` | push captured exchanges |
| `net_clear` | clear the app-side capture buffer |

### 5.13 objects (1, bridge)

| Tool | Capability |
|---|---|
| `objects_dispose` | free `$ref` ids, optionally scoped to a group |

### 5.14 perf (4)

| Tool | Capability |
|---|---|
| `perf_capture_timeline` | VM timeline (Perfetto JSON) saved as a resource |
| `perf_timeline_now` | `getVMTimelineMicros` |
| `perf_timeline_flags` | read/set recorded timeline streams, optional clear |
| `perf_cpu_profile` | `getCpuSamples` over a window, optional user-tag filter |

### 5.15 mem (8)

| Tool | Capability |
|---|---|
| `mem_classes` | `getClassList` |
| `mem_allocation_profile` | `getAllocationProfile`, optional GC and top-N |
| `mem_allocation_traces` | `getAllocationTraces` with class/time filters |
| `mem_trace_class_allocations` | `setTraceClassAllocation` |
| `mem_instances_of` | `getInstances`; optional full `getObject` per instance (cap 20) |
| `mem_retaining_path` | `getRetainingPath` |
| `mem_inbound_refs` | `getInboundReferences` |
| `mem_heap_snapshot` | `requestHeapSnapshot` streamed into a `.heapsnapshot` file |

### 5.16 io (5, no bridge required)

| Tool | Capability |
|---|---|
| `io_http_profile` | `ext.dart.io.getHttpProfile` |
| `io_http_request` | `ext.dart.io.getHttpProfileRequest` |
| `io_http_enable` | `ext.dart.io.httpEnableTimelineLogging` |
| `io_sockets` | socket profiling on/off, clear and read the socket profile |
| `io_open_resources` | open files and spawned processes |

### 5.17 toolchain (6)

| Tool | Capability |
|---|---|
| `toolchain_doctor` | `flutter doctor -v` in the session or configured app dir |
| `toolchain_pub_get` | `flutter pub get` |
| `toolchain_analyze` | `flutter analyze` with an optional sub-path |
| `toolchain_build_size` | `flutter build --analyze-size --debug`, raw output saved as a text resource |
| `toolchain_integration_test` | `flutter test integration_test` |
| `toolchain_deeplink_validate` | `adb am start` deep-link validation (Android, adb required) |

## 6. Bridge package design (`flutter_dev_bridge`)

### 6.1 Integration surface

```dart
// pubspec.yaml (app): dev_dependencies: flutter_dev_bridge: {path: ...}

import 'package:flutter/foundation.dart';
import 'package:flutter_dev_bridge/flutter_dev_bridge.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final flows = FlowRegistry();
  await flows.loadFromAssets(['assets/flows/smoke.yaml']);

  runApp(const App());

  if (!kReleaseMode) {
    FlutterBridge.init(
      config: FlutterBridgeConfig(appName: 'my_app', version: '1.0.0'),
      state: StateRegistry()
        ..register(
          'auth.user',
          read: () => auth.user,
          listen: (onChange) {
            auth.addListener(onChange);
          },
        ),
      actions: ActionRegistry()..register('checkout', (args) => cart.checkout()),
      flows: flows,
    );
  }
}
```

- Registration is explicit: the app decides what is exposed. Nothing is discovered by reflection.
- `FlutterBridge.init` is idempotent and no-ops in release builds.
- The app reports its route with `routeProvider` and implements navigation with `navigationHandler`; `go_router` is used by the demo through those two callbacks, not through a bundled adapter.
- Network capture is opt-in with `net: NetCapture()`.

### 6.2 Modules

| Module | Responsibility |
|---|---|
| `core` | extension registration, payload codec, capability set, handshake, auth token |
| `objects` | id/group management, disposal, JSON-safe references |
| `events` | push events via `developer.postEvent`, sequencing, watcher counts |
| `logs` | ring buffer (level, tag, timestamp, cursor), redaction hook |
| `state` | path → getter/setter/listener, watch subscriptions, snapshots, diffs |
| `actions` | name → handler, args schema, duration |
| `ui` | pointer injection, text input, key events, navigation, route info |
| `flows` | YAML/Dart flow parsing, params, steps, asserts, waits, screenshots, results |
| `harness` | alternative entrypoint inside `integration_test` exposing `WidgetTester` |
| `net` | optional `HttpClient`/`http` interception with redaction |
| `screen` / `frames` | `RenderRepaintBoundary` capture and `SchedulerBinding` timings |

### 6.3 Flows

Declarative, step-by-step, reproducible. This is the real syntax accepted by the engine:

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

- `{{param}}` placeholders are substituted in every string, key and list item;
  a value that is exactly `{{name}}` keeps the param's type.
- `wait_until` accepts the documented `finder: { … }` wrapper (flat selectors still work).
- `expect: { widget: CartBadge, text: "1" }` searches by widget type, then asserts the
  text inside it.
- Screenshots are stored as object refs: the result maps each label to
  `{ "$ref": "obj_12", "$type": "Uint8List" }`. A run keeps at most 10 screenshots;
  further captures are skipped and logged as a warning.

Each step is tagged in the VM timeline (`flutter-bridge flow=<name> step=<i> <type>`) and
reported back as a `flow` push event plus a final `flow_result`.

### 6.4 Harness mode

Running the bridge inside `integration_test` gives access to a real `WidgetTester` (finder-based taps, `pumpAndSettle`) while an agent drives it through the same `ext.flutter.bridge.*` ops:

```dart
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:flutter_dev_bridge/flutter_dev_bridge.dart';
import 'package:flutter_dev_bridge/widget_tester_harness.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('drives the app through the bridge', (tester) async {
    await tester.pumpWidget(const App());
    FlutterBridge.init(harness: WidgetTesterHarness(tester));
    // The agent now calls ext.flutter.bridge.* against this isolate; UI steps
    // go through the tester instead of pointer injection.
    await tester.pumpAndSettle();
  });
}
```

This is the most reliable interaction mode for widget tests; it requires no pointer-injection heuristics.

## 7. MCP server design

Modules (TypeScript, Node 20+):

```
src/
  index.ts                 # MCP server bootstrap (stdio)
  session/manager.ts       # sessions map, active session, lifecycle
  session/flutter_tool.ts  # flutter process + machine protocol
  vm/client.ts             # JSON-RPC WebSocket client, streams, reconnection
  vm/objects.ts            # id lifecycle, id zones, disposal
  inspector/client.ts      # inspector extension calls, group management
  bridge/client.ts         # bridge ops, handshake, auth token, capability negotiation
  flows/runner.ts          # flow_run orchestration, status polling
  logs/store.ts            # ring buffer with cursors
  resources/store.ts       # timeline files, heap snapshots, screenshots on disk
  security/redactor.ts     # secret redaction for logs, bodies and errors
  tools/*.ts               # one module per namespace (session, logs, vm, ...)
  scripts/gen-tools-doc.ts # docs generation
  scripts/e2e.ts           # manual Windows end-to-end script
```

Decisions:

- **Multiple sessions**: tools accept an optional `sessionId`; the default is the most recently active session. Each session owns its VM client, Flutter process, `LogStore`, `BridgeEventRing`, inspector object tracker, flow runner and `ResourceStore` under `<BRIDGE_RESOURCE_DIR>/<sessionId>/`. There is no hard cap on sessions; each costs a WebSocket, a Flutter process (when launched) and its buffers.
- **Lazy connection**: the VM client connects on demand; an unexpected close reconnects with backoff and replays the subscription table (see §4.2).
- **Log data path**: every session subscribes to the VM `Logging` stream (`developer.log`, framework errors) and the `Extension` stream (bridge events). App structured logs are seeded once with `logs.watch` + `logs.getLogs` and then kept current from push events; a hot restart (sequence reset) triggers a full re-seed. `print`, `stderr` and the echoed `debugPrint` output arrive through the `flutter run` process stdout/stderr and are tagged `flutter`. All entries pass through the redactor before entering the ring buffer.
- **Object disposal**: inspector groups get a 10-minute TTL (`groupTtlMs`) and are released with `disposeId`; bridge `$ref` ids are released with `objects_dispose`; flow screenshots live in the run's group with a 10-per-run cap. This keeps a long agent session from retaining app objects.
- **No unbounded buffers**: logs and events are ring-buffered; big artifacts (timeline, heap snapshot, screenshots) go to the resource store on disk and are returned as paths + summaries.
- **Graceful degradation**: the handshake and framework extension list determine available tools; calling a bridge tool without the bridge returns a clear, actionable error.
- **Deterministic JSON**: tool outputs are stable and schema-documented so agents can rely on field names.
- **Observable failures**: best-effort operations publish a `diagnostic` (operation, message, error) that the session copies into its log. There is no silent `catch`.

## 8. Security model

- **Loopback only**: the VM Service binds to 127.0.0.1; we never expose it.
- **Debug/profile only**: the bridge registers nothing in release builds (`!kReleaseMode`). Mutating bridge ops (`ui.*`, `state.setState`, `actions.run`, `flows.run`) are additionally debug-gated; profile sessions are read-only.
- **VM Service token**: the token in the VM Service URI is the primary credential; it is never written to logs or resources.
- **Bridge auth token**: `BRIDGE_AUTH_TOKEN` on the server is sent as `payload.token`; `FlutterBridgeConfig.authToken` must match it. The registrar validates every op before dispatch and returns `UNAUTHORIZED` (same code and message for missing and wrong). `core.ping` reveals nothing beyond the error code. This is defense in depth for shared machines, not a network boundary.
- **Token hygiene**: the server registers the token as a literal secret on the shared redactor and scrubs it from bridge error messages and details. Bridge calls never log their payload.
- **Eval gating**: `vm_eval` and `debug_eval` are **disabled by default** (`BRIDGE_ALLOW_EVAL=false`), because arbitrary code execution in the app is a real capability.
- **State-write gating**: `state_set` requires `BRIDGE_ALLOW_STATE_WRITE=true` on the server **and** `allowStateWrite: true` in the app config; both sides must allow it.
- **Redaction**: built-in patterns (`Authorization`, `Cookie`, `Set-Cookie`, `Bearer …`) plus `BRIDGE_REDACT` are applied by the server to log entries, bridge events and error messages. The app applies its own `redactPatterns` (default none, configurable through `core.setConfig` / `bridge_set_config`) to its log buffer and captured network bodies before they leave the app.
- Screenshots are **not** pixel-redacted; treat captures as sensitive.

### 8.1 Error handling (no silent catches)

Every `catch` must record context: a `diagnostic` event, a tagged log entry, a warning in the tool result, or a structured error result. Discarding an error without one of those is a defect. The server unit tests assert the recorded diagnostics for best-effort paths (app log seeding, inspector disposal, `app.stop`, reconnect/resubscribe); the end-to-end script prints the log buffer when a step fails.

## 9. Configuration

Environment variables of the MCP server:

| Variable | Default | Meaning |
|---|---|---|
| `FLUTTER_BIN` | `flutter` | Flutter SDK executable |
| `APP_DIR` | cwd | App directory for global toolchain commands |
| `VM_SERVICE_URI` | unset | Attach without discovery |
| `DEVICE_ID` | auto | Target device |
| `BRIDGE_AUTH_TOKEN` | unset | Shared secret sent to the app; must match `FlutterBridgeConfig.authToken` |
| `BRIDGE_RESOURCE_DIR` | `.flutter_bridge/` | Artifacts (timelines, snapshots, screenshots) per session |
| `BRIDGE_LOG_BUFFER` | `10000` | Log ring buffer size |
| `BRIDGE_REDACT` | built-ins | Extra redaction regexes (comma-separated) |
| `BRIDGE_ALLOW_EVAL` | `false` | Enable `vm_eval` / `debug_eval` |
| `BRIDGE_ALLOW_STATE_WRITE` | `false` | Enable `state_set` (app must also allow it) |
| `BRIDGE_CALL_TIMEOUT_MS` | `30000` | Per-RPC timeout |
| `BRIDGE_LAUNCH_TIMEOUT_MS` | `180000` | `flutter run` startup timeout |

Registration in OpenCode: add the server under `mcp.servers` in `opencode.json(c)` (or via the `opencode mcp add` CLI). The exact field shape follows https://opencode.ai/docs/mcp-servers.

## 10. Repository layout

```
flutter-bridge/
├── packages/
│   ├── bridge/                    # Dart: flutter_dev_bridge
│   │   ├── lib/
│   │   │   ├── flutter_dev_bridge.dart
│   │   │   ├── widget_tester_harness.dart
│   │   │   └── src/{core,objects,events,logs,state,actions,ui,flows,harness,net,screen,frames}/
│   │   ├── test/
│   │   └── pubspec.yaml
│   ├── cli/                       # TypeScript: flutter-bridge installer
│   │   ├── src/{index,init,doctor,project,patch,opencode,util}.ts
│   │   ├── test/
│   │   └── package.json
│   └── mcp-server/                # TypeScript: flutter-bridge-mcp
│       ├── src/{session,vm,inspector,bridge,flows,logs,resources,security,tools,util}/
│       ├── scripts/               # gen-tools-doc.ts, e2e.ts
│       ├── test/
│       └── package.json
├── examples/
│   └── demo_app/
│       ├── assets/flows/smoke.yaml
│       ├── integration_test/
│       └── test/
├── docs/
│   ├── ARCHITECTURE.md
│   ├── TOOLS.md                   # generated tool reference
│   └── BRIDGE_PROTOCOL.md         # ext payload contracts
├── .github/workflows/ci.yml
├── opencode.json.example
└── README.md
```

## 11. Testing strategy

Measured on 2026-12-10 with `npx vitest run` and `npm run test:coverage` (server) plus `flutter test` (Dart):

| Suite | Where | Count | Notes |
|---|---|---|---|
| MCP server unit tests | `packages/mcp-server/test` | 139 tests in 20 files | fake VM Service (WebSocket), fake `flutter` executable (machine protocol), in-memory MCP client, fake bridge app |
| Dart bridge tests | `packages/bridge/test` | 89 tests in 12 files | payload codec, registrar/auth, object store, state registry, log ring buffer, flow engine, UI driver, screen capture, net |
| Demo app tests | `examples/demo_app/test` | widget/smoke flow tests | run with `flutter test` |
| End-to-end | `packages/mcp-server/scripts/e2e.ts` | manual | launches `examples/demo_app` on Windows desktop and drives the bridge |

Server coverage (v8, `text` + `lcov`): **60.38 % statements**, **54.15 % branches**, **62.95 % functions**, **61.88 % lines**. Coverage is uneven by design: `flows`, `logs` and `vm` are above 85 % lines, while many `tools/*` adapters and `perf` are thin wrappers exercised mainly end-to-end. `scripts/` is excluded from coverage.

What is covered: VM JSON-RPC client and reconnect, stream resubscription, inspector group disposal, redaction, bridge auth token (client and app), session isolation, machine-protocol launch argv, flow runner state machine, log ingestion and cursors, memory full-object fetch cap, toolchain app-dir resolution.

What is **not** covered: Web/DWDS transport, Android device/emulator integration tests, Playwright/browser UI, protocol snapshot tests (there are none), pixel regression/snapshot tests (none), and most `perf_*`/`io_*` paths (no unit tests; exercised only manually).

CI (`.github/workflows/ci.yml`) runs three jobs: MCP server (`npm ci`, `typecheck`, `npm test`), Dart bridge (`flutter pub get`, `flutter analyze`, `flutter test`) and the demo app (`flutter pub get`, `flutter analyze`, `flutter test`). The Windows end-to-end script is **manual** (`npm run e2e`) because it needs a real Flutter desktop app; it is not a CI job.

## 12. Delivery phases

Delivered:

1. **Foundation**: repo, VM client with reconnect, session discovery/attach, logs, hot reload/restart, `vm_*`.
2. **Inspector**: `inspect_*`, node and viewport screenshots, framework dumps, pub roots.
3. **Debugger & profiling**: `debug_*`, `perf_*`, `mem_*`, resources on disk.
4. **Bridge core**: package, handshake, push events, app logs, app info, state read, screenshots, optional auth token.
5. **Interaction**: `ui_*` pointer injection, state write, actions.
6. **Flows & harness**: flow engine, params/groups, `WidgetTesterHarness`, timeline tags, per-step artifacts.
7. **Toolchain & polish**: size analysis (raw output), integration-test runner, deep-link validation, docs generation, demo app flow, 113-tool surface.
8. **Hardening**: auth token, launch options, per-session `sessionId` coverage, silent-catch removal, CI and coverage.

Not built: the optional DevTools extension panel (phase 8 in the original plan). DevTools remains the human UI via `session_devtools_uri`.

## 13. Compatibility strategy

- Detect versions at handshake (`getVersion`, `getVM`, bridge ping) and gate tools by capability flags.
- Inspector extension names are asserted against the installed SDK source in comments and were verified once; they are stable but not formally versioned, so a Flutter upgrade needs a re-check.
- The bridge protocol carries its own semver; the MCP server supports the last two protocol versions.
- Web (DWDS) support is a tracked compatibility item (§14), not assumed.

## 14. Verification status

Verified during implementation against Flutter 3.47.4 / Dart 3.13.3 (stable, Windows desktop):

1. **Framework dump extensions** exist and work: `ext.flutter.debugDumpApp`, `debugDumpRenderTree`, `debugDumpLayerTree`, `debugDumpFocusTree`, `debugDumpSemanticsTreeInTraversalOrder`.
2. **Inspector parameter conventions** (checked in `widget_inspector.dart`): `arg` + `objectGroup` for node queries, `arg0…argN` for pub roots, `groupName` for tree queries, `id`/`width`/`height`/`margin`/`maxPixelRatio` for screenshots.
3. **`flutter run --machine` events on Windows desktop**: `daemon.connected`, `app.start`, `app.progress`, `app.started`, `app.debugPort` (the VM service arrives as `wsUri`; `baseUri` is the app's asset directory), `app.devTools`, `app.dtd`, `app.stop`.
4. **VM Service RPC signatures** used by the tools: `streamListen`/`streamCancel` take `streamId`; `getInstances` takes `objectId`; `getCpuSamples` takes a time window; `getSourceReport` takes a single `scriptId`; heap snapshots are streamed as binary frames on the `HeapSnapshot` stream.
5. **End-to-end** (`npm run e2e`, 2026-12-10): launch, handshake, app info, widget tree, properties, node screenshot, framework dump, action, tap by text, state read, viewport screenshot, 7-step YAML flow, frame stats, hot reload and logs all pass against `examples/demo_app`.
6. **Tool inventory**: 113 tools across 18 families, matching `docs/TOOLS.md`; `npm run docs:tools` regenerates it from the live server.
7. **Auth token**: the server includes the token in every payload; the app rejects missing/wrong tokens for `core.ping` and normal ops with `UNAUTHORIZED`; the token is registered as a literal redaction secret.
8. **Launch options**: `--profile`, `--flavor`, `-t` and `--dart-define` are passed to the fake and real `flutter run`; sessions expose mode/flavor/target/dartDefines in `session_status`.

Verified by the test suites:

- `packages/mcp-server`: 139 tests / 20 files, coverage 59.97 % statements / 61.39 % lines.
- `packages/bridge`: 89 tests / 12 files; `flutter analyze` clean.
- `examples/demo_app`: `flutter analyze` clean; `flutter test` passes.

Not exercised yet (honest limitations):

- **Web/DWDS transport**: the server speaks the VM Service WebSocket directly and does not implement DWDS discovery or Chrome DevTools Protocol.
- **Alignment-grid extension**: the installed SDK registers a single baseline extension (`debugPaintBaselinesEnabled`); there is no alignment-grid service extension, so `inspect_debug_flags` does not expose one.
- **`timeDilation`**: registered as a numeric extension; `inspect_debug_flags` can only read it (the tool's setter is boolean). Setting it needs a numeric service-extension call outside the tool.
- **Deep-link validation**: `toolchain_deeplink_validate` needs `adb` on PATH and a reachable Android device; it returns `UNSUPPORTED` otherwise. It was not run as part of the Windows e2e.
- **DDS multiplexing**: the session connects directly to the VM Service; the DDS URI is exposed by `session_devtools_uri` but not used as the transport.
- **Legacy `ext.flutter.driver`**: superseded by `integration_test`; not used.
- **Screenshot pixel-ratio limits**: only 1× was exercised on Windows.
- **Android integration tests**: the `integration_test` harness is provided, but no Android emulator run is part of the verification or CI.

## 15. References

- VM Service protocol: https://github.com/dart-lang/sdk/blob/main/runtime/vm/service/service.md
- Dart VM Service package (Dart): https://pub.dev/packages/vm_service
- Flutter inspector extensions (source): https://github.com/flutter/flutter/blob/master/packages/flutter/lib/src/widgets/widget_inspector.dart
- `registerServiceExtension` API: https://api.flutter.dev/flutter/foundation/BindingBase/registerServiceExtension.html
- DevTools docs: https://docs.flutter.dev/tools/devtools
- Debug from code (dumps, flags): https://docs.flutter.dev/testing/code-debugging
- Debugging tools overview: https://docs.flutter.dev/testing/debugging
- Hot reload: https://docs.flutter.dev/tools/hot-reload
- Attach / add-to-app debugging: https://docs.flutter.dev/add-to-app/debugging
- MCP (Model Context Protocol): https://modelcontextprotocol.io
- MCP TypeScript SDK: https://github.com/modelcontextprotocol/typescript-sdk
- OpenCode MCP configuration: https://opencode.ai/docs/mcp-servers
- Bridge wire protocol: [`BRIDGE_PROTOCOL.md`](BRIDGE_PROTOCOL.md)
- Generated tool reference: [`TOOLS.md`](TOOLS.md)
- Demo flow: [`../examples/demo_app/assets/flows/smoke.yaml`](../examples/demo_app/assets/flows/smoke.yaml)
