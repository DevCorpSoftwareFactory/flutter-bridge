# flutter-bridge (installer)

One-command setup for [flutter-bridge](https://github.com/DevCorpSoftwareFactory/flutter-bridge):

```sh
cd your_flutter_app
npx flutter-bridge init
```

It detects the project, adds `flutter_dev_bridge`, generates
`lib/dev_bridge.dart`, patches `main()`, runs `flutter pub get` and registers
the MCP server in OpenCode.

```sh
flutter-bridge doctor          # verify the installation
flutter-bridge init --dry-run  # preview changes
```

Full options and manual setup: [INSTALL.md](https://github.com/DevCorpSoftwareFactory/flutter-bridge/blob/master/INSTALL.md).
