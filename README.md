# flutter-bridge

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
- Full tool reference (86 tools): [`docs/TOOLS.md`](docs/TOOLS.md)

## Quick start

### 1. Add the bridge to your app

```yaml
# pubspec.yaml
dev_dependencies:
  flutter_dev_bridge:
    path: ../flutter-bridge/packages/bridge   # or git/pub source
```

```dart
import 'package:flutter/foundation.dart';
import 'package:flutter_dev_bridge/flutter_dev_bridge.dart';

void main() async {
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

### 2. Build the MCP server

```sh
cd packages/mcp-server
npm install
npm run build
```

### 3. Register it in OpenCode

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
          "FLUTTER_BIN": "flutter"
        }
      }
    }
  }
}
```

Or attach to an app you started yourself (`flutter run`) by setting
`VM_SERVICE_URI` to the printed VM service URI.

### 4. Ask the agent

> Launch the app, dump the widget tree, tap "Add to cart", read `cart.items`,
> take a screenshot and run the `checkout` flow.

## Tool families

| Family | Tools |
|---|---|
| `session_*` | launch, attach, status, devices, hot reload/restart, DevTools URI, stop |
| `logs_*` | tail with cursors/level/tag/regex, errors, clear |
| `vm_*` | VM info, isolates, flags, memory, ports, eval |
| `debug_*` | breakpoints, pause/resume, stack, eval-in-frame, instances, scripts, coverage |
| `inspect_*` | widget tree, details, properties, parent chain, selection, screenshots, tree dumps, Layout Explorer, live flex editing |
| `bridge_*` | bridge handshake, app info, screen capture |
| `ui_*` | tap, long press, drag, scroll, enter text, key press, navigate, route |
| `state_*`, `action_*`, `flow_*`, `frames_*`, `net_*` | app state, business actions, reproducible flows, frame stats, network |
| `perf_*`, `mem_*` | timeline/Perfetto, CPU samples, allocation profile, retaining paths, heap snapshots |
| `io_*` | `dart:io` HTTP profile, sockets, open files/processes (no bridge needed) |
| `toolchain_*` | doctor, pub get, analyze, size analysis, integration tests |

Every tool accepts an optional `sessionId`; multiple apps can be driven at once.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `FLUTTER_BIN` | `flutter` | Flutter SDK executable |
| `APP_DIR` | cwd | App directory to launch |
| `VM_SERVICE_URI` | — | Attach without discovery |
| `DEVICE_ID` | auto | Target device |
| `BRIDGE_RESOURCE_DIR` | `.flutter_bridge/` | Timelines, heap snapshots, screenshots |
| `BRIDGE_LOG_BUFFER` | `10000` | Log ring buffer size |
| `BRIDGE_REDACT` | built-ins | Extra redaction regexes (comma-separated) |
| `BRIDGE_ALLOW_EVAL` | `false` | Enable `vm_eval` / `debug_eval` |
| `BRIDGE_ALLOW_STATE_WRITE` | `false` | Enable `state_set` |

## Security

- Loopback only: the VM Service is never exposed.
- Debug/profile only: the bridge registers nothing when `kReleaseMode` is true.
- `debug_eval`/`vm_eval` and `state_set` are **disabled by default**; arbitrary
  code execution and state mutation require explicit opt-in on both sides.
- Authorization, cookie and bearer values are redacted in logs, network bodies
  and errors before they leave the app.
- The VM Service token is never written to logs or resources.

## Development

```sh
# MCP server
cd packages/mcp-server
npm test                 # 33 tests (fake VM service, machine protocol, tools)
npm run typecheck
npm run docs:tools       # regenerate docs/TOOLS.md from the live tool list
npm run e2e              # real end-to-end against examples/demo_app (Windows)

# Dart bridge
cd packages/bridge
flutter analyze
flutter test             # 59 tests

# demo app
cd examples/demo_app
flutter test
```

## Repository layout

```
flutter-bridge/
├── packages/
│   ├── bridge/          # Dart: flutter_dev_bridge
│   └── mcp-server/      # TypeScript: flutter-bridge-mcp
├── examples/demo_app/   # runnable demo with a YAML flow
├── docs/                # architecture, protocol, tool reference
└── opencode.json.example
```

## Limitations

- The VM Service is a debug/profile feature; release builds are intentionally out
  of scope.
- Widget capture requires debug mode (the root layer is private in profile).
- A flow that drives UI cannot run inside `flutter test` fake-async; widget tests
  use the `WidgetTesterHarness` for individual ops and `integration_test` for
  full flows on a device.
- Web (DWDS) is not covered by the end-to-end tests yet.

## License

MIT — see [LICENSE](LICENSE).
