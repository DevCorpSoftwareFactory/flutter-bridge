# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x | Yes |

## Reporting a vulnerability

Do **not** open a public issue. Use GitHub's private vulnerability reporting:
**Security** tab → **Report a vulnerability** in this repository.

Include the affected component (`flutter_dev_bridge`, `flutter-bridge-mcp` or
the CLI), versions, reproduction steps and impact. We aim to acknowledge reports
within 72 hours.

## Security model

`flutter-bridge` is a local development tool:

- The MCP server and the VM Service are loopback-only; nothing listens publicly.
- The in-app bridge registers **nothing** in release builds (`kReleaseMode`).
- `debug_eval` / `vm_eval` and `state_set` are disabled by default and require
  explicit opt-in on both sides.
- `BRIDGE_AUTH_TOKEN` adds an optional per-call shared secret.
- Authorization, cookie and bearer values are redacted before leaving the app.
- Screenshots, heap snapshots and timelines are written under the configured
  resource directory.

Out of scope: release builds, a malicious local process with access to the VM
Service token, and data exfiltration through code the app itself exposes.
