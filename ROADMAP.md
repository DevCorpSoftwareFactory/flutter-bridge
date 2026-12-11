# Roadmap

## Now

- Publish `flutter-bridge` and `flutter-bridge-mcp` to npm and
  `flutter_dev_bridge` to pub.dev.
- Keep the manual Windows end-to-end script green on every release.

## Next

- **Flutter 3.50+ compatibility**: recent SDKs deprecate `package:flutter/material.dart`
  in favor of `package:material_ui/material_ui.dart`; migrate the bridge and demo
  and then widen the CI pin.
- **Web/DWDS**: connect to Flutter web sessions through the Dart Web Debug
  Service instead of the VM Service WebSocket.
- **Deep-link validation on Android**: the tool exists but needs `adb` and a
  reachable device; add an emulator-based CI job.
- **Protocol contract snapshots** for bridge ops, generated from the Dart
  registry and asserted in CI.
- **Multi-session hardening**: simultaneous apps with per-session resources and
  a documented isolation test.
- **DevTools extension panel** for the bridge (optional phase, not built).

## Known unsupported

See the "Known unsupported" section in the [README](README.md#known-unsupported):
web, alignment-grid flag (absent from the SDK), numeric-only `timeDilation`,
deep links without `adb`, screenshot pixel redaction and Android integration
tests.

## How to help

Pick an item above, open an issue to align on the approach, and follow
[CONTRIBUTING.md](CONTRIBUTING.md).
