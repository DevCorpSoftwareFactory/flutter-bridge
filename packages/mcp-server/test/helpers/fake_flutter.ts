import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MACHINE_SCRIPT = `
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
send([{ event: "daemon.connected", params: { version: "0.6.0", daemonProtocolVersion: "0.6.0" } }]);
send([{ event: "app.start", params: { appId: "app-1", deviceId: "windows", directory: process.cwd(), launchMode: "run" } }]);
process.stdout.write("Launching lib/main.dart on Windows in debug mode...\\n");
process.stdout.write("Building Windows application...\\n");
send([{ event: "app.started", params: { appId: "app-1" } }]);
send([{ event: "app.debugPort", params: { appId: "app-1", port: 51700, wsUri: "ws://127.0.0.1:51700/token=/ws", baseUri: "127.0.0.1:51700/token=/", httpUri: "http://127.0.0.1:51700/token=/" } }]);
send([{ event: "app.devTools", params: { appId: "app-1", devToolsUri: "http://127.0.0.1:9100?uri=http://127.0.0.1:51700/token=/" } }]);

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
      if (cmd.method === "app.restart") {
        send([{ id: cmd.id, result: { code: 0, message: "ok", hotReload: !cmd.params.fullRestart } }]);
      } else if (cmd.method === "app.stop") {
        send([{ id: cmd.id, result: true }]);
        send([{ event: "app.stop", params: { appId: "app-1" } }]);
        setTimeout(() => process.exit(0), 50);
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

/**
 * A fake `flutter` executable that speaks the machine protocol. On Windows it
 * is a .cmd wrapper (FlutterTool spawns with shell:true); elsewhere a node
 * shebang script with the executable bit set.
 */
export class FakeFlutterBin {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-flutter-"));

  async create(): Promise<string> {
    const script = path.join(this.dir, "fake_flutter.js");
    fs.writeFileSync(script, MACHINE_SCRIPT);
    if (process.platform === "win32") {
      const cmd = path.join(this.dir, "flutter.cmd");
      fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
      return cmd;
    }
    const sh = path.join(this.dir, "flutter");
    fs.writeFileSync(sh, `#!/usr/bin/env node\n${MACHINE_SCRIPT}`);
    fs.chmodSync(sh, 0o755);
    return sh;
  }
}
