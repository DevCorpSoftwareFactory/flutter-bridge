# flutter-bridge — Architecture

Status: Draft v1
Scope: agent-driven development, inspection and control of Flutter apps through the Dart VM Service and a in-app bridge package.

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
- Local-only, no credentials leaving the machine.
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

Two deployable artifacts:

| Artifact | Language | Lives | Purpose |
|---|---|---|---|
| `flutter_dev_bridge` | Dart package | inside the app (dev_dependency) | expose app-level state, actions, UI interaction, flows; push events |
| `flutter-bridge-mcp` | TypeScript (Node) | outside, registered as MCP server | session control, VM/Inspector clients, tool surface, flow runner |

## 4. Communication layers

### 4.1 Session discovery

- **Launch**: the MCP server spawns `flutter run --machine` (JSON-RPC over stdin/stdout) in the app directory, selects a device, and parses the VM Service URI from the machine protocol events. The URI has the form `http://127.0.0.1:<port>/<token>=/`; the WebSocket endpoint is the same URI with `ws` scheme and `/ws` suffix (verified against Flutter/Dart docs).
- **Attach**: `flutter attach --debug-uri <uri>` for apps already running (started by the user or an IDE).
- **Manual override**: `VM_SERVICE_URI` env var or `session_attach` tool parameter bypasses discovery.
- DDS (Dart Development Service) sits in front of the VM Service when `flutter run` is used; it is designed to multiplex multiple clients, which is why DevTools and this server can be connected simultaneously. Version-specific behavior is tracked in §15.

### 4.2 VM Service client

- Transport: WebSocket, JSON-RPC 2.0.
- Method names are the RPCs documented in the VM Service protocol (`runtime/vm/service/service.md`, 89 RPCs at time of writing).
- Streams are subscribed with `streamListen`/`streamCancel`: `Isolate`, `Debug`, `GC`, `Logging`, `Extension`, `Timeline`, `VMUpdate`, `Profiler`.
- Object lifetimes: every object returned by the VM is referenced by an id. The server tracks ids per tool call, and disposes what it created (inspector `disposeId`, VM id zones) so a long agent session does not retain app objects.

### 4.3 Bridge protocol

The bridge registers service extensions through `BindingBase.registerServiceExtension` (Flutter API), resulting in VM methods named `ext.flutter.bridge.<domain>.<op>`.

Conventions:

- Request params: a single JSON-encoded `payload` string (service extension params are string maps; encoding one payload keeps types intact).
- Response: `{ "result": "<json-encoded payload>" }`, or a thrown error which the VM Service surfaces as a JSON-RPC error.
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
- Terminal commands of an interactive `flutter run` (r/R, screenshot, tree dumps, DevTools) are a secondary path; exact command set verified against the user's SDK.
- `flutter devices`, `flutter pub get`, `flutter analyze`, `flutter build --analyze-size`, `flutter test integration_test/` run as one-shot subprocesses with captured output.

## 5. Capability inventory and MCP tool surface

Tool names are grouped by namespace. Every tool returns structured JSON plus a human-readable summary; image-producing tools return MCP image content.

### 5.1 session

| Tool | Capability | Backing layer |
|---|---|---|
| `session_devices` | list devices and emulators | toolchain |
| `session_launch` | start app (device, mode, flavor, dart-defines, entrypoint) | toolchain + VM |
| `session_attach` | attach to running session by URI | VM |
| `session_status` | connected session, app, device, capabilities | VM + bridge |
| `session_stop` | stop app / detach | toolchain |
| `session_hot_reload` | `reloadSources` / tool | toolchain + VM |
| `session_hot_restart` | full restart | toolchain |
| `session_devtools_uri` | DevTools URL for the current session | VM |

### 5.2 logs

| Tool | Capability |
|---|---|
| `logs_tail` | buffered logs with `since` cursor, level, tag, regex filters |
| `logs_errors` | uncaught errors and Flutter exceptions since a cursor |
| `logs_clear` | clear the buffer |

Backed by the VM `Logging` stream plus `print`/`stderr` from the process; the bridge adds structured app logs.

### 5.3 vm

`vm_info` (getVM/getVersion), `vm_isolates` (getIsolate, getIsolateGroup), `vm_flags` (getFlagList), `vm_set_flag` (setFlag), `vm_streams` (streamListen/streamCancel), `vm_process_memory` (getProcessMemoryUsage), `vm_isolate_memory` (getMemoryUsage, getIsolateGroupMemoryUsage), `vm_ports` (getPorts), `vm_microtasks` (getQueuedMicrotasks), `vm_set_name` (setVMName/setName).

### 5.4 debug

`debug_pause`, `debug_resume`, `debug_set_pause_mode` (setIsolatePauseMode), `debug_set_exception_mode` (setExceptionPauseMode), `debug_add_breakpoint` (addBreakpoint/addBreakpointWithScriptUri/addBreakpointAtEntry, conditional via setBreakpointState), `debug_remove_breakpoint`, `debug_list_breakpoints`, `debug_stack` (getStack), `debug_pause_event` (getIsolatePauseEvent), `debug_eval` (evaluate), `debug_eval_in_frame` (evaluateInFrame), `debug_invoke` (invoke), `debug_object` (getObject), `debug_instances` (getInstances/getInstancesAsList), `debug_scripts` (getScripts/lookupPackageUris/lookupResolvedPackageUris), `debug_source_report` (getSourceReport, coverage kind), `debug_set_library_debuggable`, `debug_kill_isolate` (kill).

### 5.5 inspect (Flutter framework inspector)

| Tool | Framework extension |
|---|---|
| `inspect_widget_tree` (summary / full / previews, depth) | `getRootWidget`, `getRootWidgetSummaryTree`, `getRootWidgetSummaryTreeWithPreviews`, `getRootWidgetTree` |
| `inspect_details` (subtree depth) | `getDetailsSubtree` |
| `inspect_children` (summary / details) | `getChildren`, `getChildrenSummaryTree`, `getChildrenDetailsSubtree` |
| `inspect_parent_chain` | `getParentChain` |
| `inspect_properties` | `getProperties` |
| `inspect_select` / `inspect_selected` | `setSelectionById`, `getSelectedWidget`, `getSelectedSummaryWidget` |
| `inspect_screenshot` (node id, margin, max pixel ratio) | `screenshot` |
| `inspect_creation_tracked` | `isWidgetCreationTracked` |
| `inspect_set_pub_roots` | `setPubRootDirectories` / add / remove |
| `inspect_search` | client-side filter over the tree (type, key, text) |
| `inspect_layout_node` | `getLayoutExplorerNode` (flex children, factors, fits) |
| `inspect_set_layout` | `setFlexFit`, `setFlexFactor`, `setFlexProperties` (live visual mutation) |
| `inspect_pub_roots` | `getPubRootDirectories` |
| `inspect_dump` | framework dumps: widget, render, layer, focus, semantics |
| `inspect_debug_flags` | paint flags, perf overlay, alignment grid (exact extension names verified per SDK) |

### 5.6 ui (bridge required)

`ui_tap`, `ui_long_press`, `ui_drag`, `ui_scroll`, `ui_enter_text`, `ui_press_key` (targets: `Key`, visible text, semantics label, or offset; implemented by injecting `PointerEvent`s into `GestureBinding` or via harness `WidgetTester`), `ui_navigate` (push/pop/replace/deep link), `ui_back`, `ui_route` (current route stack), `ui_lifecycle` (app lifecycle, locale, theme).

### 5.7 state (bridge)

`state_get` (dot path), `state_set` (debug only, gated), `state_watch` / `state_unwatch` (push changes), `state_snapshot` (labeled snapshot for before/after diffs).

### 5.8 actions (bridge)

`action_list` (registered actions with schemas), `action_run` (name + args, returns result, errors, duration, timeline tag).

### 5.9 flows (bridge)

`flow_list`, `flow_run` (name + params, returns run id), `flow_status`, `flow_cancel`, `flow_result` (per-step results, asserts, logs, screenshots).

### 5.10 perf

`perf_capture_timeline` (getVMTimeline/getPerfettoVMTimeline, saved as a resource), `perf_timeline_now` (getVMTimelineMicros), `perf_timeline_flags` (get/setVMTimelineFlags), `perf_cpu_profile` (getCpuSamples over a time window, optional client-side user-tag filter).

### 5.11 memory

`mem_classes` (getClassList), `mem_allocation_profile` (getAllocationProfile, optional GC), `mem_allocation_traces` (getAllocationTraces), `mem_instances` (getInstances), `mem_retaining_path` (getRetainingPath), `mem_inbound_refs` (getInboundReferences), `mem_heap_snapshot` (requestHeapSnapshot → resource file), `mem_trace_class_allocations` (setTraceClassAllocation).

### 5.12 toolchain

`toolchain_doctor` (flutter doctor), `toolchain_pub_get`, `toolchain_analyze`, `toolchain_build_size` (`flutter build --analyze-size`, output parsed into the app-size data model), `toolchain_integration_test` (`flutter test integration_test/...`), `toolchain_deeplink_validate` (mechanism verified in §15).

## 6. Bridge package design (`flutter_dev_bridge`)

### 6.1 Integration surface

```dart
// pubspec.yaml (app): dev_dependencies: flutter_dev_bridge: {path: ...}

void main() {
  runApp(const App());
  if (!kReleaseMode) {
    FlutterBridge.init(
      state: AppStateRegistry()..register('auth.user', () => auth.user),
      actions: {'checkout': (args) => cart.checkout(args)},
      flows: FlowRegistry.fromYaml('assets/flows/'),
    );
  }
}
```

- Registration is explicit: the app decides what is exposed. Nothing is discovered by reflection.
- `FlutterBridge.init` is idempotent and no-ops in release builds.
- Optional auto-integrations: `go_router` route observer, `provider`/`riverpod`/`bloc` adapters, `http` client wrapper for network capture, `RepaintBoundary` screenshot helper.

### 6.2 Modules

| Module | Responsibility |
|---|---|
| `bridge_core` | extension registration, payload codec, capability set, handshake |
| `object_store` | id/group management, disposal, JSON-safe references |
| `event_bus` | push events via `developer.postEvent`, sequencing, buffering |
| `log_capture` | ring buffer (level, tag, timestamp, cursor), redaction hooks |
| `state_registry` | path → getter/setter, watch subscriptions, snapshots |
| `action_registry` | name → handler, args schema, timeline user tag |
| `ui_driver` | pointer injection, text input, key events, navigation, route info |
| `flow_engine` | YAML/Dart flow parsing, step execution, asserts, waits, screenshots, results |
| `harness` | alternative entrypoint inside `integration_test` exposing `WidgetTester` |
| `net_capture` | optional `HttpClient`/`http` interception with redaction |

### 6.3 Flows

Declarative, step-by-step, reproducible:

```yaml
name: checkout
steps:
  - tap: { text: "Add to cart" }
  - expect: { widget: CartBadge, text: "1" }
  - enter_text: { key: searchField, text: "laptop" }
  - wait_until: { finder: { text: "Laptop Pro" }, timeout: 5s }
  - screenshot: { label: after_search }
  - run_action: { name: checkout, args: { payment: card } }
  - expect_state: { path: cart.items, equals: [] }
```

Each step is executed by the flow engine, tagged in the VM timeline (`perf_cpu_profile` can then filter by flow name), and reported back to the MCP server as a `flow` push event plus a final `flow_result`.

### 6.4 Harness mode

Running the bridge inside `integration_test` gives access to a real `WidgetTester` (finder-based taps, `pump`, golden files) while an agent drives it through the same `ext.flutter.bridge.*` ops. This is the most reliable interaction mode for widget tests and goldens, and requires no pointer-injection heuristics.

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
  bridge/client.ts         # bridge ops, handshake, capability negotiation
  flows/runner.ts          # flow_run orchestration, status polling
  logs/store.ts            # ring buffer with cursors
  resources/store.ts       # timeline files, heap snapshots, screenshots on disk
  security/redactor.ts     # secret redaction for logs/bodies
  tools/*.ts               # one module per namespace (session, logs, vm, ...)
```

Decisions:

- **Multiple sessions**: tools accept an optional `sessionId`; default is the most recently active session. Each session owns its VM client, tool process and stores.
- **Lazy connection**: the VM client connects on demand and reconnects with backoff; stream subscriptions are restored from a subscription table.
- **No unbounded buffers**: logs and events are ring-buffered; big artifacts (timeline, heap snapshot, screenshots) go to the resource store on disk and are returned as paths + summaries.
- **Graceful degradation**: the handshake and framework extension list determine available tools; calling a bridge tool without the bridge returns a clear, actionable error.
- **Deterministic JSON**: tool outputs are stable and schema-documented so agents can rely on field names.

## 8. Security model

- Loopback only: the VM Service binds to 127.0.0.1; we never expose it.
- Debug/profile only: the bridge registers nothing in release builds (`!kReleaseMode`).
- Auth token: the VM Service URI token is the credential; it is never written to logs or resources.
- Optional bridge token: shared secret in the handshake for extra isolation in shared machines (`BRIDGE_AUTH_TOKEN`).
- `debug_eval` and `state_set` are **disabled by default**; enabled per session by explicit config, because arbitrary code execution in the app is a real capability.
- Redaction: configurable regex list applied to logs, network bodies and error payloads before they leave the app (`Authorization`, cookies, bearer tokens by default).
- Screenshots can be pixel-redacted by region for known sensitive widgets (configurable; default off).

## 9. Configuration

Environment variables of the MCP server:

| Variable | Default | Meaning |
|---|---|---|
| `FLUTTER_BIN` | `flutter` | Flutter SDK executable |
| `APP_DIR` | cwd | App directory to launch |
| `VM_SERVICE_URI` | unset | Attach without discovery |
| `DEVICE_ID` | auto | Target device |
| `BRIDGE_AUTH_TOKEN` | unset | Optional bridge shared secret |
| `BRIDGE_RESOURCE_DIR` | `.flutter_bridge/` | Artifacts (timelines, snapshots, screenshots) |
| `BRIDGE_LOG_BUFFER` | `10000` | Log ring buffer size |
| `BRIDGE_REDACT` | built-ins | Extra redaction regexes |
| `BRIDGE_ALLOW_EVAL` | `false` | Enable `debug_eval` |
| `BRIDGE_ALLOW_STATE_WRITE` | `false` | Enable `state_set` |

Registration in OpenCode: add the server under `mcp.servers` in `opencode.json(c)` (or via the `opencode mcp add` CLI). Exact field shapes follow the current V2 docs: https://opencode.ai/docs/mcp-servers

## 10. Repository layout

```
flutter-bridge/
├── packages/
│   ├── bridge/                    # Dart: flutter_dev_bridge
│   │   ├── lib/
│   │   │   ├── flutter_dev_bridge.dart
│   │   │   └── src/{core,objects,events,logs,state,actions,ui,flows,harness,net}/
│   │   ├── test/
│   │   └── pubspec.yaml
│   └── mcp-server/                # TypeScript: flutter-bridge-mcp
│       ├── src/{session,vm,inspector,bridge,flows,logs,resources,security,tools}/
│       ├── test/
│       └── package.json
├── examples/
│   ├── demo_app/                  # small app using the bridge
│   └── flows/                     # example flow files
├── docs/
│   ├── ARCHITECTURE.md
│   ├── TOOLS.md                   # generated tool reference
│   └── BRIDGE_PROTOCOL.md         # ext payload contracts
├── opencode.json.example
└── README.md
```

## 11. Testing strategy

- **MCP server unit tests**: VM JSON-RPC client against a fake VM Service (scripted JSON-RPC over a local WebSocket), object/id lifecycle, stream resubscription, redaction, flow runner state machine.
- **Bridge unit tests**: payload codec, object store, state registry, flow engine, log ring buffer; executed with `flutter test`.
- **Widget tests**: bridge ui_driver and flows against a test app with `WidgetTester`.
- **Integration tests**: end-to-end against `examples/demo_app` on Windows desktop and an Android emulator: launch → hot reload → tree → screenshot → tap → state → flow.
- **Protocol contract tests**: snapshot tests of every `ext.flutter.bridge.*` request/response pair; versioned with the bridge protocol version.
- **Compatibility tests**: pinned Flutter stable channel in CI; inspector extension list asserted against the SDK's source.

## 12. Delivery phases

Each phase is a complete, usable increment; no phase leaves stubs behind.

1. **Foundation**: repo, VM client, session discovery/attach, logs, hot reload/restart, `vm_*` tools.
2. **Inspector**: `inspect_*` tools, screenshots, dumps, pub roots.
3. **Debugger & profiling**: `debug_*`, `perf_*`, `mem_*`, resources on disk.
4. **Bridge core**: package, handshake, events, logs, app info, state read, screenshot.
5. **Interaction**: `ui_*` via pointer injection; state write; actions.
6. **Flows & harness**: flow engine, harness mode, timeline tags, per-step artifacts.
7. **Toolchain & polish**: build size, integration test runs, deep links, docs generation, demo app flows.
8. **Optional**: a DevTools extension panel for the bridge (the DevTools Extensions mechanism).

## 13. Compatibility strategy

- Detect versions at handshake (`getVersion`, `getVM`, bridge ping) and gate tools by capability flags.
- Inspector extension names are asserted against the installed SDK source in CI (they are stable but not formally versioned).
- The bridge protocol carries its own semver; the MCP server supports the last two protocol versions.
- Web (DWDS) support is a tracked compatibility item (§14), not assumed.

## 14. Verification status

Verified during implementation against Flutter 3.47.4 / Dart 3.13.3 (stable,
Windows desktop):

1. **Framework dump extensions** exist and work: `ext.flutter.debugDumpApp`,
   `debugDumpRenderTree`, `debugDumpLayerTree`, `debugDumpFocusTree`,
   `debugDumpSemanticsTreeInTraversalOrder` (checked in the installed SDK
   source and exercised end to end).
2. **Inspector parameter conventions** (checked in `widget_inspector.dart`):
   `arg` + `objectGroup` for node queries, `arg0…argN` for pub roots,
   `groupName` for tree queries, `id`/`width`/`height`/`margin`/`maxPixelRatio`
   for screenshots.
3. **`flutter run --machine` events on Windows desktop**: `daemon.connected`,
   `app.start`, `app.progress`, `app.started`, `app.debugPort` (the VM service
   arrives as `wsUri`; `baseUri` is the app's asset directory), `app.devTools`
   (`uri`), `app.dtd` (DDS `uri`), `app.stop`.
4. **VM Service RPC signatures** used by the tools: `streamListen`/`streamCancel`
   take `streamId`; `getInstances` takes `objectId`; `getCpuSamples` takes a
   time window; `getSourceReport` takes a single `scriptId`; heap snapshots are
   streamed as binary frames on the `HeapSnapshot` stream.
5. **End-to-end**: launch, handshake, widget tree, properties, node screenshot,
   framework dump, tap by text, state read, viewport screenshot, 7-step YAML
   flow, frame stats and hot reload all pass against `examples/demo_app`.

Not exercised yet:

- Web/DWDS transport.
- Deep-link validation used by the DevTools view.
- Multi-client multiplexing through DDS (the session connects directly to the
  VM service; the DDS URI is exposed by the tool but not used).
- The legacy `ext.flutter.driver` extension (superseded by `integration_test`;
  not used by this project).
- Platform-specific screenshot pixel-ratio limits beyond 1× on Windows.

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
