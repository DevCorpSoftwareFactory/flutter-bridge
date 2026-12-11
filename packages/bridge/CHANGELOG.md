# 0.1.0

- First release of `flutter_dev_bridge`.
- `ext.flutter.bridge.*` service extensions: core handshake, logs, state,
  actions, UI interaction, screen capture, frame stats, network capture and
  flows.
- Optional auth token (`UNAUTHORIZED`), truthful capability set, `$ref` object
  groups and lossless per-step flow artifacts.
- `WidgetTesterHarness` for integration tests and a generated `initDevBridge()`
  helper used by the `flutter-bridge` installer.
