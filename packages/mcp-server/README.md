# flutter-bridge-mcp

MCP server that lets an AI agent inspect and drive a live Flutter app through
the Dart VM Service. Part of [flutter-bridge](https://github.com/DevCorpSoftwareFactory/flutter-bridge).

```sh
npx flutter-bridge-mcp
```

Normally you do not run it by hand: `npx flutter-bridge init` registers it in
OpenCode with the correct `APP_DIR`.

- 113 tools: sessions, logs, VM, debugger, inspector, UI, state, actions, flows,
  performance, memory, `dart:io` and toolchain.
- Lossless pagination for large results.
- Works with or without the in-app `flutter_dev_bridge` package.

Full documentation: [README](https://github.com/DevCorpSoftwareFactory/flutter-bridge#readme),
[architecture](https://github.com/DevCorpSoftwareFactory/flutter-bridge/blob/master/docs/ARCHITECTURE.md)
and [tool reference](https://github.com/DevCorpSoftwareFactory/flutter-bridge/blob/master/docs/TOOLS.md).
