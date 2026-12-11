# Installing flutter-bridge

## One command

```sh
cd your_flutter_app
npx flutter-bridge init
```

That is the whole setup. The installer:

1. Detects the Flutter project (walks up to `pubspec.yaml`, requires
   `flutter: sdk: flutter`, reads the app name and version).
2. Adds `flutter_dev_bridge` to `dev_dependencies` (path source inside this
   monorepo, git source when installed from npm).
3. Creates `lib/dev_bridge.dart` with a compile-ready `initDevBridge()` helper.
4. Calls `initDevBridge();` from `main()` right after
   `WidgetsFlutterBinding.ensureInitialized();` (or after `runApp(...)`).
5. Runs `flutter pub get`.
6. Registers the `flutter-bridge` MCP server in OpenCode with `APP_DIR`
   pointing at the project.

Every file it edits is backed up next to the original (`*.bak-<timestamp>`),
and running it again is a no-op. Preview with `--dry-run`; verify with
`flutter-bridge doctor`.

## Options

| Option | Meaning |
|---|---|
| `--project <dir>` | Flutter project directory (default: cwd) |
| `--scope global\|project` | Register OpenCode globally (`~/.config/opencode/opencode.json`) or in the project (`opencode.json`) |
| `--from path\|git\|pub` | Where `flutter_dev_bridge` comes from (default: path when available, else git) |
| `--bridge-path <dir>` | Local bridge package for `--from path` |
| `--git-url <url>` / `--git-ref <ref>` | Git source and ref (default: this repository and `master`) |
| `--allow-eval` | Set `BRIDGE_ALLOW_EVAL=true` for this app |
| `--allow-state-write` | Set `BRIDGE_ALLOW_STATE_WRITE=true` for this app |
| `--no-patch-main` | Do not edit `lib/main.dart`; print what to add instead |
| `--dry-run` | Show the plan without writing anything |

Example for a published setup:

```sh
npx flutter-bridge init --from pub
```

## What gets installed

```
your_app/
├── pubspec.yaml            # + flutter_dev_bridge (dev)
├── lib/dev_bridge.dart     # generated initDevBridge() helper
├── lib/main.dart           # + import and initDevBridge();
└── opencode.json           # only with --scope project
~/.config/opencode/opencode.json   # with --scope global (default)
```

`initDevBridge()` uses the debug-only `FlutterBridge`; release builds register
nothing. Extend it by passing your own registries:

```dart
initDevBridge(
  state: StateRegistry()..register('cart.items', read: () => cart.items),
  actions: ActionRegistry()..register('checkout', (args) => cart.checkout()),
);
```

## Verify

```sh
flutter-bridge doctor
```

It checks the project, dependency, setup file, `main()` call, OpenCode entry,
`APP_DIR`, and the server bundle. `--project <dir>` targets another app.

## Uninstall

1. Remove the `flutter_dev_bridge` entry from `pubspec.yaml` and delete
   `lib/dev_bridge.dart` (and the `initDevBridge();` call).
2. Remove `mcp.servers.flutter-bridge` from the OpenCode config, or run
   `opencode mcp` tooling if available.
3. `flutter pub get`.

## From this repository (before npm publishing)

```sh
cd flutter-bridge/packages/cli
npm install
npm run build
node dist/index.js init --project <app> --from path --bridge-path ../bridge
```

or simply `npx --yes ./packages/cli init ...`.
