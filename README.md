# flutter-bridge

[![CI](https://github.com/DevCorpSoftwareFactory/flutter-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/DevCorpSoftwareFactory/flutter-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](LICENSE)
[![Flutter](https://img.shields.io/badge/Flutter-3.47%2B-02569B?logo=flutter&logoColor=white)](https://flutter.dev)
[![Node](https://img.shields.io/badge/Node-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)

An AI-agent bridge into live Flutter apps.

flutter-bridge lets an MCP-capable agent (OpenCode, Claude Desktop, any MCP client)
**develop, inspect and drive a running Flutter app**: read the widget tree, tap
real widgets, read and write app state, run registered business actions, execute
reproducible flows, capture screenshots, profile frames, hunt memory leaks, set
breakpoints and evaluate Dart code — all over the app's own Dart VM Service.

It is two artifacts that complete each other:

| Artifact | Language | Where | Role |
|---|---|---|---|
| `flutter_dev_bridge` | Dart package | inside the app (`dev_dependency`) | exposes state, actions, UI interaction, flows, logs, network and push events as `ext.flutter.bridge.*` service extensions |
| `flutter-bridge-mcp` | TypeScript (Node ≥ 20) | outside the app (MCP stdio server) | launches/attaches, speaks the VM Service, wraps it plus the Flutter inspector and the bridge into MCP tools |

The VM Service part works **without the bridge** (widget inspector, screenshots,
logs, hot reload, debugger, CPU/memory/timeline, `dart:io` HTTP & socket
profiling). Installing the bridge adds what the VM cannot see: app state,
business actions, typed UI interaction, flows, network bodies and push events.

```
Agent ──MCP/stdio──► flutter-bridge-mcp ──WebSocket JSON-RPC──► Dart VM Service
                            │                                      │
                            │                             Flutter inspector (ext.flutter.inspector.*)
                            │                             dart:io profiling (ext.dart.io.*)
                            └─────────────────────────────── flutter_dev_bridge (ext.flutter.bridge.*)
```

- Architecture: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- Bridge wire protocol: [`docs/BRIDGE_PROTOCOL.md`](docs/BRIDGE_PROTOCOL.md)
- Full tool reference (113 tools): [`docs/TOOLS.md`](docs/TOOLS.md)

## Quick start

### One command (recommended)

```sh
cd your_flutter_app
npx flutter-bridge init
```

The installer detects the Flutter project, adds `flutter_dev_bridge` (local path
in this monorepo, git otherwise), creates `lib/dev_bridge.dart`, calls
`initDevBridge()` from `main()`, runs `flutter pub get`, and registers the MCP
server in OpenCode. It is idempotent and backs up every file it edits. Verify
with `flutter-bridge doctor`, or preview with `init --dry-run`. Full options:
[`INSTALL.md`](INSTALL.md).

### Manual setup

#### 1. Add the bridge to your app

```yaml
# pubspec.yaml
dev_dependencies:
  flutter_dev_bridge:
    path: ../flutter-bridge/packages/bridge   # or git/pub source
```

```dart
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
        ..register('cart.items', read: () => cart.items, listen: (onChange) => cart.addListener(onChange)),
      actions: ActionRegistry()..register('checkout', (args) => cart.checkout()),
      flows: flows,
      net: NetCapture(),
      // optional: report the route and implement navigation
      routeProvider: () => router.routerDelegate.currentConfiguration.uri.toString(),
      navigationHandler: (op, location, arguments) => router.go(location ?? '/'),
    );
  }
}
```

`FlutterBridge.init` is a no-op in release builds: nothing is registered, nothing
is exposed. See [`examples/demo_app`](examples/demo_app) for a complete app.

#### 2. Build the MCP server

```sh
cd packages/mcp-server
npm install
npm run build
```

#### 3. Register it in OpenCode

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "mcp": {
    "servers": {
      "flutter-bridge": {
        "type": "local",
        "command": ["node", "C:/path/to/flutter-bridge/packages/mcp-server/dist/index.js"],
        "environment": {
          "APP_DIR": "C:/path/to/your/flutter/app",
          "FLUTTER_BIN": "flutter",
          "BRIDGE_AUTH_TOKEN": "optional-shared-secret"
        }
      }
    }
  }
}
```

Or attach to an app you started yourself (`flutter run`) by setting
`VM_SERVICE_URI` to the printed VM service URI.

If you set `BRIDGE_AUTH_TOKEN`, the app must use the same value:
`FlutterBridgeConfig(authToken: 'optional-shared-secret')`. Without it the bridge
still works locally; the token is defense in depth on shared machines.

#### 4. Ask the agent

> Launch the app, dump the widget tree, tap "Add to cart", read `cart.items`,
> take a screenshot and run the `checkout` flow.

## Large results are paginated, never truncated

A single MCP message must stay well below the transport limit. When a result is
large (diagnostics trees, allocation traces, source reports, heap dumps), the
server stores the complete payload and returns it in ordered pages:

```json
{ "paged": true, "payloadId": "pl_3", "page": 1, "totalPages": 4,
  "chunk": "…", "nextPage": 2, "complete": false }
```

Fetch the remaining pages with `payload_page` and concatenate the `chunk`
fields in order to rebuild the exact JSON. `payload_drop` frees the payload once
consumed (pages expire after 10 minutes). No data is ever cut.

## Tool families

| Family | Tools |
|---|---|
| `session_*` | launch (device, mode, flavor, dart-defines, entrypoint), attach, status, list, devices, hot reload/restart, DevTools URI, stop |
| `logs_*` | tail with cursors/level/tag/regex, errors, clear |
| `vm_*` | VM info, isolates, flags, streams, memory, ports, rename, eval |
| `debug_*` | breakpoints, pause/resume, stack, eval/eval-in-frame, invoke, instances, scripts, coverage |
| `inspect_*` | widget tree, details, properties, parent chain, selection, screenshots, tree dumps, Layout Explorer, live flex editing |
| `bridge_*` | bridge handshake, app info, screen capture, push events, config |
| `ui_*` | tap, long press, drag, scroll, enter text, key press, navigate, route, lifecycle |
| `state_*`, `action_*`, `flow_*`, `frames_*`, `net_*`, `objects_*` | app state, business actions, reproducible flows, frame stats, network, object ids |
| `perf_*`, `mem_*` | timeline/Perfetto, CPU samples, allocation profile/traces, retaining paths, heap snapshots |
| `io_*` | `dart:io` HTTP profile, sockets, open files/processes (no bridge needed) |
| `toolchain_*` | doctor, pub get, analyze, raw size analysis, integration tests, deep-link validation |

`docs/TOOLS.md` is the generated source of truth: **113 tools across 18 families**.
Tools that operate on a session accept an optional `sessionId` (default: the most
recently active session); the four global tools (`session_devices`,
`session_launch`, `session_attach`, `session_list`) do not.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `FLUTTER_BIN` | `flutter` | Flutter SDK executable |
| `APP_DIR` | cwd | App directory for global toolchain commands |
| `VM_SERVICE_URI` | — | Attach without discovery |
| `DEVICE_ID` | auto | Target device |
| `BRIDGE_AUTH_TOKEN` | — | Shared secret for every bridge payload; must match the app's `authToken` |
| `BRIDGE_RESOURCE_DIR` | `.flutter_bridge/` | Timelines, heap snapshots, screenshots (per session) |
| `BRIDGE_LOG_BUFFER` | `10000` | Log ring buffer size |
| `BRIDGE_REDACT` | built-ins | Extra redaction regexes (comma-separated) |
| `BRIDGE_ALLOW_EVAL` | `false` | Enable `vm_eval` / `debug_eval` |
| `BRIDGE_ALLOW_STATE_WRITE` | `false` | Enable `state_set` (the app must also allow it) |
| `BRIDGE_CALL_TIMEOUT_MS` | `30000` | Per-RPC timeout |
| `BRIDGE_LAUNCH_TIMEOUT_MS` | `180000` | `flutter run` startup timeout |

## Security

- Loopback only: the VM Service is never exposed beyond 127.0.0.1.
- Debug/profile only: the bridge registers nothing when `kReleaseMode` is true.
  Mutating ops (`ui_*`, `state_set`, `action_run`, `flow_run`) are debug-only, so
  a profile session is read-only.
- Bridge auth token (`BRIDGE_AUTH_TOKEN` ↔ `FlutterBridgeConfig.authToken`): when
  configured, every payload carries it and the app validates it **before**
  dispatching every op, including `core.ping`. Missing and wrong tokens both
  return `UNAUTHORIZED` with the same message. The token is registered as a
  literal redaction secret on the server and scrubbed from bridge errors; it is
  never logged. This is defense in depth on a shared machine, not a network
  boundary.
- `debug_eval`/`vm_eval` and `state_set` are **disabled by default**; arbitrary
  code execution and state mutation require explicit opt-in on both sides.
- Authorization, cookie and bearer values are redacted in server logs, bridge
  events and error messages. The app can add its own patterns (`redactPatterns`
  or `bridge_set_config`), applied to its log buffer and captured network bodies.
- The VM Service token is never written to logs or resources.
- Screenshots are not pixel-redacted; treat captures as sensitive.

## Error handling

The project has a **no-silent-catch** policy, and tests enforce it:

- Every `catch` records context: a `diagnostic` event (operation, message,
  error) that the session copies into its log buffer, an explicit warning in the
  tool result, or a structured error result. Dropping an error is a defect.
- Best-effort failures (app log seeding, inspector disposal, `app.stop`) are
  visible in `logs_tail` with a tag naming the subsystem (`vm`, `flutter`,
  `inspector`, `logs`, `session`).
- Tools return `isError` plus the documented error code; partial successes carry
  a `warnings` array instead of hiding what failed.

## Development

```sh
# MCP server (TypeScript, Node ≥ 20)
cd packages/mcp-server
npm ci
npm run typecheck        # tsc --noEmit, strict
npm test                 # 139 tests in 20 files
npm run test:coverage    # v8; measured 59.97% statements / 61.39% lines
npm run docs:tools       # regenerate docs/TOOLS.md from the live server (113 tools)
npm run e2e              # manual end-to-end against examples/demo_app (Windows desktop)

# Installer CLI
cd packages/cli
npm ci
npm run build
npm test                 # 21 tests

# Dart bridge
cd packages/bridge
flutter analyze
flutter test             # 89 tests in 12 files

# demo app
cd examples/demo_app
flutter analyze
flutter test             # 1 widget test
```

CI (`.github/workflows/ci.yml`) runs four Ubuntu jobs: MCP server
(`npm ci`, `typecheck`, `npm test`), installer CLI (`npm ci`, `typecheck`,
`build`, `test`), Dart bridge (`flutter analyze`, `flutter test`) and the demo
app. The end-to-end script is **manual**: it needs a real Flutter Windows
desktop build and is not part of CI.

## Repository layout

```
flutter-bridge/
├── packages/
│   ├── bridge/          # Dart: flutter_dev_bridge
│   ├── cli/             # TypeScript: flutter-bridge installer
│   └── mcp-server/      # TypeScript: flutter-bridge-mcp
│       └── scripts/     # gen-tools-doc.ts, e2e.ts
├── examples/demo_app/   # runnable demo with a YAML flow
├── docs/                # architecture, protocol, tool reference
├── .github/workflows/ci.yml
├── INSTALL.md
└── opencode.json.example
```

## Limitations

- The VM Service is a debug/profile feature; release builds are intentionally out
  of scope.
- Widget capture requires debug mode (the root layer is private in profile).
- A flow that drives UI cannot run inside `flutter test` fake-async; widget tests
  use `WidgetTesterHarness` for individual ops and `integration_test` for full
  flows on a device.
- `toolchain_build_size` saves the raw `--analyze-size` output as a text resource;
  there is no parsed app-size data model.

### Known unsupported

- **Web/DWDS**: the server speaks the VM Service WebSocket directly; DWDS
  discovery and CDP play no part.
- **Alignment-grid debug flag**: the SDK registers no alignment-grid extension
  (only `debugPaintBaselinesEnabled`), so `inspect_debug_flags` does not offer one.
- **Setting `timeDilation`**: it is a numeric extension; `inspect_debug_flags` can
  read it but only sets boolean flags.
- **Deep-link validation without adb**: `toolchain_deeplink_validate` needs `adb`
  on PATH and a single reachable Android device; otherwise it returns
  `UNSUPPORTED`.
- **Pixel ratio above 1×** was not exercised on Windows.
- **Android integration tests** are not part of CI or the recorded verification.
- **Screenshot pixel redaction** is not implemented.
- **DevTools extension panel** (optional phase) was not built.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup,
project conventions (no silent catches, lossless pagination, generated docs),
how to add a tool or a bridge operation, and the PR checklist.

- Security reports: [SECURITY.md](SECURITY.md) (private advisories only).
- Roadmap and known gaps: [ROADMAP.md](ROADMAP.md).
- Release process: [docs/RELEASING.md](docs/RELEASING.md).

## License

MIT — see [LICENSE](LICENSE).
