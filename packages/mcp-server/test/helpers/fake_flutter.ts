import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface FakeFlutterOptions {
  /** Output mode for `flutter devices` (machine JSON or plain text). */
  devices?: "machine" | "text";
  /** Make `flutter run` exit immediately without providing a VM service URI. */
  failRun?: boolean;
  /** Answer `app.stop` with an error (then exit) to exercise the kill fallback. */
  failAppStop?: boolean;
  /** VM service WebSocket URI announced in `app.debugPort` (defaults to a dead port). */
  wsUri?: string;
}

const DEVICE_JSON = JSON.stringify(
  [
    {
      name: "Windows",
      id: "windows",
      isSupported: true,
      targetPlatform: "windows-x64",
      emulator: false,
      sdk: "Microsoft Windows",
    },
    {
      name: "Chrome",
      id: "chrome",
      isSupported: true,
      targetPlatform: "web-javascript",
      emulator: false,
      sdk: "Google Chrome",
    },
  ],
  null,
  2,
);

const DEVICE_TEXT = `Found 2 connected devices:
  Windows (desktop) • windows            • windows-x64    • Microsoft Windows
  Chrome (web)      • chrome             • web-javascript • Google Chrome
`;

function machineScript(options: FakeFlutterOptions): string {
  const devicesMode = options.devices ?? "machine";
  const failRun = options.failRun === true;
  const failAppStop = options.failAppStop === true;
  const wsUri = options.wsUri ?? "ws://127.0.0.1:51700/token=/ws";
  return `
const devicesJson = ${JSON.stringify(DEVICE_JSON)};
const devicesText = ${JSON.stringify(DEVICE_TEXT)};
const failAppStop = ${failAppStop ? "true" : "false"};
const wsUri = ${JSON.stringify(wsUri)};
const httpUri = wsUri.replace(/^wss?/, "http").replace(/\\/ws$/, "/");

if (process.env.FAKE_FLUTTER_ARGV) {
  require("node:fs").writeFileSync(process.env.FAKE_FLUTTER_ARGV, JSON.stringify(process.argv.slice(2)));
}
if (process.env.FAKE_FLUTTER_CWD) {
  require("node:fs").writeFileSync(process.env.FAKE_FLUTTER_CWD, process.cwd());
}
if (process.argv.includes("analyze")) {
  process.stdout.write("Analyzing " + process.cwd() + "...\\nNo issues found!\\n");
  process.exit(0);
}

if (process.argv.includes("devices")) {
  const machine = process.argv.includes("--machine");
  process.stdout.write(${JSON.stringify(devicesMode)} === "text" || !machine ? devicesText : devicesJson + "\\n");
  process.exit(0);
}
if (${failRun ? "true" : "false"}) {
  process.stderr.write("fake flutter run failed to start\\n");
  process.exit(1);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
send([{ event: "daemon.connected", params: { version: "0.6.0", daemonProtocolVersion: "0.6.0" } }]);
send([{ event: "app.start", params: { appId: "app-1", deviceId: "windows", directory: process.cwd(), launchMode: "run" } }]);
process.stdout.write("Launching lib/main.dart on Windows in debug mode...\\n");
process.stdout.write("Building Windows application...\\n");
send([{ event: "app.started", params: { appId: "app-1" } }]);
send([{ event: "app.debugPort", params: { appId: "app-1", port: 51700, wsUri, baseUri: "127.0.0.1:51700/token=/", httpUri } }]);
send([{ event: "app.devTools", params: { appId: "app-1", devToolsUri: "http://127.0.0.1:9100?uri=" + httpUri } }]);

let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString();
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    const commands = JSON.parse(line);
    for (const cmd of commands) {
      if (process.env.FAKE_FLUTTER_LOG) {
        require("node:fs").appendFileSync(process.env.FAKE_FLUTTER_LOG, cmd.method + "\\n");
      }
      if (cmd.method === "app.restart") {
        send([{ id: cmd.id, result: { code: 0, message: "ok", hotReload: !cmd.params.fullRestart } }]);
      } else if (cmd.method === "app.stop") {
        if (failAppStop) {
          send([{ id: cmd.id, error: { code: 1, message: "app.stop failed" } }]);
          setTimeout(() => process.exit(1), 30);
        } else {
          send([{ id: cmd.id, result: true }]);
          send([{ event: "app.stop", params: { appId: "app-1" } }]);
          setTimeout(() => process.exit(0), 50);
        }
      } else if (cmd.method === "daemon.quit") {
        send([{ id: cmd.id, result: true }]);
        process.exit(0);
      } else if (cmd.method === "device.discover") {
        send([{ id: cmd.id, result: [{ id: "windows", name: "Windows", platformType: "desktop" }] }]);
      } else {
        send([{ id: cmd.id, error: { code: 1, message: "unknown method " + cmd.method } }]);
      }
    }
  }
});
`;
}

/**
 * A fake `flutter` executable that speaks the machine protocol. On Windows it
 * is a .cmd wrapper (FlutterTool spawns with shell:true); elsewhere a node
 * shebang script with the executable bit set.
 */
export class FakeFlutterBin {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-flutter-"));

  async create(options: FakeFlutterOptions = {}): Promise<string> {
    const script = path.join(this.dir, "fake_flutter.js");
    const source = machineScript(options);
    fs.writeFileSync(script, source);
    if (process.platform === "win32") {
      const cmd = path.join(this.dir, "flutter.cmd");
      fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
      return cmd;
    }
    const sh = path.join(this.dir, "flutter");
    fs.writeFileSync(sh, `#!/usr/bin/env node\n${source}`);
    fs.chmodSync(sh, 0o755);
    return sh;
  }
}
