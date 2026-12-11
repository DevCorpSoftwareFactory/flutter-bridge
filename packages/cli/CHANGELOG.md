# 0.1.0

- First release of the `flutter-bridge` installer.
- One-command setup: detects the Flutter project, adds `flutter_dev_bridge`,
  creates `lib/dev_bridge.dart`, patches `main()`, runs `flutter pub get` and
  registers the MCP server in OpenCode.
- `doctor` command and `--dry-run`; every edited file is backed up and repeated
  runs are no-ops.
