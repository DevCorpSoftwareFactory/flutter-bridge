# Releasing

Versions are independent per package but are released together when the wire
protocol or tool surface changes:

| Package | File |
|---|---|
| `flutter_dev_bridge` | `packages/bridge/pubspec.yaml` |
| `flutter-bridge-mcp` | `packages/mcp-server/package.json` |
| `flutter-bridge` (CLI) | `packages/cli/package.json` |

## Checklist

1. Update the version and the package `CHANGELOG.md` for every package that
   changed.
2. Run the full verification:
   ```sh
   cd packages/mcp-server && npm run typecheck && npm test && npm run test:coverage
   cd packages/cli && npm run typecheck && npm test
   cd packages/bridge && flutter analyze && flutter test
   cd examples/demo_app && flutter analyze && flutter test
   cd packages/mcp-server && npm run e2e   # Windows desktop, manual
   ```
3. Regenerate docs if the tool surface changed: `npm run docs:tools`.
4. Commit: `chore(release): vX.Y.Z`.
5. Tag and push: `git tag vX.Y.Z && git push origin master --tags`.
6. Publish npm (in this order, the CLI refers to the server by name):
   ```sh
   cd packages/mcp-server && npm publish --access public
   cd packages/cli && npm publish --access public
   ```
7. Publish the Dart package:
   ```sh
   cd packages/bridge && dart pub publish --dry-run && dart pub publish
   ```
8. Verify the published CLI from a clean directory:
   ```sh
   npx flutter-bridge --version
   npx flutter-bridge init --dry-run
   ```

## Notes

- npm publishing requires `npm login` on the account that owns the packages.
- pub.dev publishing requires a verified publisher and an authenticated
  `dart pub` session.
- The installer defaults to the `pub` source only when `--from pub` is passed;
  otherwise it uses the repository git source, so the CLI release can ship
  before the Dart package is published.
- Keep `docs/TOOLS.md` and the tool count in README/ARCHITECTURE in sync; CI
  does not enforce it yet (see ROADMAP).
