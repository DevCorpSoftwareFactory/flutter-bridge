# Contributing to flutter-bridge

Thanks for helping. This project has three pieces and a few non-negotiable
conventions; reading this file first saves review time.

## Prerequisites

- Flutter **3.47+** with Dart **3.13+**
- Node.js **20+** and npm
- Windows desktop support only for the manual end-to-end script

## Repository layout

| Path | What |
|---|---|
| `packages/bridge` | Dart package `flutter_dev_bridge` (in-app side) |
| `packages/mcp-server` | TypeScript server `flutter-bridge-mcp` (113 MCP tools) |
| `packages/cli` | TypeScript installer `flutter-bridge` |
| `examples/demo_app` | runnable Flutter demo used by the e2e script |
| `docs/` | architecture, bridge protocol and generated tool reference |

## Setup

```sh
# MCP server
cd packages/mcp-server && npm ci && npm run build

# installer
cd packages/cli && npm ci && npm run build

# Dart bridge
cd packages/bridge && flutter pub get

# demo app
cd examples/demo_app && flutter pub get
```

## Before opening a PR

Run the checks for every package you touched:

```sh
cd packages/mcp-server && npm run typecheck && npm test
cd packages/cli && npm run typecheck && npm test
cd packages/bridge && flutter analyze && flutter test
cd examples/demo_app && flutter analyze && flutter test
```

If you changed a tool's name, description or schema, regenerate the reference:

```sh
cd packages/mcp-server && npm run docs:tools
```

If you changed the bridge wire protocol, update **both**
`docs/BRIDGE_PROTOCOL.md` and the implementation.

For a real end-to-end check (Windows desktop):

```sh
cd packages/mcp-server && npm run e2e
```

## Project conventions

These are enforced in review:

1. **No silent error handling.** Every `catch` must either handle the error or
   record it with context (operation, message, level). Empty catches are
   rejected.
2. **No silent truncation.** Large results are stored whole and paginated
   (`payload_page` / `payload_drop`); never cut data and pretend it is complete.
3. **Docs are generated where possible.** `docs/TOOLS.md` comes from the live
   server; do not hand-edit it.
4. **Tests are required** for behavior changes, bug fixes and new tools. Prefer
   tests that assert the real contract (RPC/params, payload shape) over mocks of
   your own abstraction.
5. **Conventional commits** (`feat:`, `fix:`, `docs:`, `test:`, `chore:`), one
   coherent work unit per commit.
6. **No unrelated churn.** Keep diffs focused; do not reformat files you did not
   need to change.

## Adding an MCP tool

1. Implement it in the matching `packages/mcp-server/src/tools/*.ts` module.
2. Return `jsonResult` / `textResult` / `imageResult` (never raw objects).
3. Accept the shared optional `sessionId` when the tool operates on a session.
4. Add a test in `packages/mcp-server/test/tools/` with the fake VM Service:
   assert the exact RPC and parameters, the success payload and one error path.
5. Run `npm run docs:tools` and commit the regenerated `docs/TOOLS.md`.
6. Update `docs/ARCHITECTURE.md` section 5 if the tool is a new capability.

## Adding a bridge operation

1. Document it in `docs/BRIDGE_PROTOCOL.md` (request, response, errors).
2. Register it in the Dart package with `ExtensionRegistrar.register`.
3. Gate mutating ops on debug/profile mode and, when relevant, on the
   `allowStateWrite` / auth token configuration.
4. Wire it through `packages/mcp-server/src/bridge/client.ts` and a tool.
5. Add Dart tests and a server test that asserts the payload.
6. Keep the response JSON-safe (`$ref` for objects that cannot be encoded).

## Issue and PR templates

Use the templates under `.github/`. A good bug report includes the Flutter,
Dart and Node versions, the app's `flutter_dev_bridge` version, the exact tool
call and its output, and whether the app was launched by the server or attached.

By contributing you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md)
and to license your contribution under the MIT license.
