import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { errorMessage } from "../util/errors.js";
import { spawnCommand } from "../util/spawn.js";

export type MachineEvent =
  | { kind: "app.start" }
  | { kind: "app.started"; vmServiceUri?: string; wsUri?: string; devtoolsUri?: string; baseUri?: string }
  | { kind: "app.debugPort"; port: number; wsUri?: string; httpUri?: string }
  | { kind: "app.stop" }
  | { kind: "daemon.connected"; version: string }
  | { kind: "daemon.log"; level: string; message: string }
  | { kind: "daemon.error"; message: string }
  | { kind: "device"; devices: Array<Record<string, unknown>> }
  | { kind: "raw"; method: string; params: Record<string, unknown> };

export interface LaunchOptions {
  flutterBin: string;
  appDir: string;
  deviceId?: string;
  mode?: "debug" | "profile";
  flavor?: string;
  dartDefines?: string[];
  target?: string;
  projectRoot?: boolean;
}

interface DaemonReady {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Controls a `flutter run --machine` process. The machine mode speaks
 * JSON-RPC-ish [ {id, method, params} ] commands on stdin and emits
 * [ {event, params} ] events on stdout, plus a plain-text log section.
 */
export class FlutterTool extends EventEmitter {
  private proc?: ChildProcess;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private daemonReady?: DaemonReady;
  private appId?: string;
  private appStarted = false;
  private vmServiceUri?: string;
  private wsUri?: string;
  private devtoolsUri?: string;
  private baseUri?: string;
  private readonly outputBuffer: string[] = [];

  constructor(private readonly opts: LaunchOptions) {
    super();
  }

  get running(): boolean {
    return this.proc !== undefined && this.proc.exitCode === null;
  }

  getVmServiceUri(): string | undefined {
    return this.vmServiceUri;
  }

  getWsUri(): string | undefined {
    return this.wsUri;
  }

  getDevtoolsUri(): string | undefined {
    return this.devtoolsUri;
  }

  getBaseUri(): string | undefined {
    return this.baseUri;
  }

  getAppId(): string | undefined {
    return this.appId;
  }

  recentOutput(lines = 80): string[] {
    return this.outputBuffer.slice(-lines);
  }

  async start(timeoutMs: number): Promise<{ vmServiceUri: string }> {
    const args = ["run", "--machine", "--no-version-check"];
    if (this.opts.deviceId) args.push("-d", this.opts.deviceId);
    if (this.opts.mode === "profile") args.push("--profile");
    if (this.opts.flavor) args.push("--flavor", this.opts.flavor);
    if (this.opts.target) args.push("-t", this.opts.target);
    for (const d of this.opts.dartDefines ?? []) args.push("--dart-define", d);

    const cmd = spawnCommand(this.opts.flutterBin, args);
    this.proc = spawn(cmd.command, cmd.args, {
      cwd: this.opts.appDir,
      windowsHide: true,
    });

    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`flutter run did not start within ${timeoutMs}ms`)), timeoutMs);
      this.daemonReady = { resolve, reject, timer };
    });

    this.proc.on("error", (err) => this.failAll(err));
    this.proc.on("exit", (code) => {
      this.emit("exit", code);
      this.failAll(new Error(`flutter run exited with code ${code}`));
    });
    this.proc.stderr?.on("data", (d: Buffer) => this.onOutput(d.toString()));
    this.proc.stdout?.on("data", (d: Buffer) => this.onOutput(d.toString()));

    const uri = await new Promise<string>((resolve, reject) => {
      const onUri = (u: string) => {
        cleanup();
        resolve(u);
      };
      const onExit = (code: number | null) => {
        cleanup();
        reject(new Error(`flutter run exited (code ${code}) before providing a VM service URI\n${this.recentOutput(40).join("\n")}`));
      };
      const cleanup = () => {
        this.off("vmServiceUri", onUri);
        this.off("exit", onExit);
      };
      this.on("vmServiceUri", onUri);
      this.on("exit", onExit);
    });

    // The VM service starts before the Dart isolate finishes running main(),
    // so wait for the app to report that it started. app.started can arrive
    // before app.debugPort, hence the flag check.
    if (!this.appStarted) {
      await new Promise<void>((resolve) => {
        const done = () => {
          this.off("machine", onMachine);
          this.off("exit", done);
          clearTimeout(timer);
          resolve();
        };
        const onMachine = (event: { kind: string }) => {
          if (event.kind === "app.started") done();
        };
        const timer = setTimeout(done, 30000);
        this.on("machine", onMachine);
        this.once("exit", done);
        if (this.appStarted) done();
      });
    }
    await ready;
    return { vmServiceUri: uri };
  }

  private failAll(err: Error): void {
    if (this.daemonReady) {
      clearTimeout(this.daemonReady.timer);
      this.daemonReady.reject(err);
      this.daemonReady = undefined;
    }
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  private onOutput(text: string): void {
    for (const line of text.split(/\r?\n/)) {
      if (line.length > 0) this.pushOutput(line);
    }
  }

  private pushOutput(line: string): void {
    this.outputBuffer.push(line);
    if (this.outputBuffer.length > 2000) this.outputBuffer.splice(0, 1000);
    const trimmed = line.trim();
    if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) {
      this.emit("log", trimmed);
      return;
    }
    try {
      const msg = JSON.parse(trimmed) as Record<string, unknown>;
      if (Array.isArray(msg)) {
        for (const item of msg) this.handleMessage(item as Record<string, unknown>);
      } else {
        this.handleMessage(msg);
      }
    } catch {
      this.emit("log", trimmed);
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const event = msg["event"] as string | undefined;
    const params = (msg["params"] ?? {}) as Record<string, unknown>;
    if (event) {
      this.handleEvent(event, params);
      return;
    }
    const id = msg["id"];
    if (typeof id === "number") {
      const pending = this.pending.get(id);
      if (pending) {
        this.pending.delete(id);
        if (msg["error"]) pending.reject(new Error(JSON.stringify(msg["error"])));
        else pending.resolve(msg["result"]);
      }
    }
  }

  private handleEvent(event: string, params: Record<string, unknown>): void {
    const logMessage = (level: string, key = "message") => {
      const message = String(params[key] ?? "");
      if (message) this.emit("log", message);
      this.emit("daemonLog", { level, message });
    };
    switch (event) {
      case "daemon.connected": {
        const version = String(params["version"] ?? "unknown");
        this.emit("machine", { kind: "daemon.connected", version });
        this.daemonReady?.resolve();
        if (this.daemonReady) clearTimeout(this.daemonReady.timer);
        this.daemonReady = undefined;
        break;
      }
      case "app.start":
        this.appId = params["appId"] ? String(params["appId"]) : undefined;
        this.emit("machine", { kind: "app.start" });
        break;
      case "app.started":
        this.appStarted = true;
        this.emit("machine", { kind: "app.started" });
        break;
      case "app.debugPort": {
        const port = Number(params["port"]);
        const wsParam = params["wsUri"] ? String(params["wsUri"]) : undefined;
        const baseUri = params["baseUri"] ? String(params["baseUri"]) : undefined;
        const httpParam = params["httpUri"] ? String(params["httpUri"]) : undefined;
        // On desktop the app.debugPort event carries the VM service as `wsUri`
        // (baseUri is the app's asset directory, not a service URI), so prefer
        // explicit URIs and derive the HTTP form from the WebSocket one.
        let httpUri = httpParam;
        if (!httpUri && wsParam) httpUri = wsParam.replace(/^wss?/, "http").replace(/\/ws$/, "/");
        if (!httpUri && baseUri && /^https?:/.test(baseUri)) httpUri = baseUri;
        this.vmServiceUri = httpUri;
        this.wsUri = wsParam ?? (httpUri ? `${httpUri.replace(/^https?/, (m) => (m === "https" ? "wss" : "ws"))}/ws` : undefined);
        if (baseUri) this.baseUri = baseUri;
        this.emit("machine", { kind: "app.debugPort", port, wsUri: this.wsUri, httpUri });
        if (httpUri) this.emit("vmServiceUri", httpUri);
        break;
      }
      case "app.webLaunchUrl": {
        const url = params["url"] ? String(params["url"]) : undefined;
        if (url) this.baseUri = url;
        break;
      }
      case "app.devTools": {
        const uri = params["uri"] ?? params["devToolsUri"] ?? params["devtoolsUri"];
        if (typeof uri === "string") this.devtoolsUri = uri;
        break;
      }
      case "app.stop":
        this.emit("machine", { kind: "app.stop" });
        this.emit("appStop");
        break;
      case "device.added":
        this.emit("deviceAdded", params);
        break;
      case "device.removed":
        this.emit("deviceRemoved", params);
        break;
      case "daemon.logMessage":
        this.emit("machine", { kind: "daemon.log", level: "info", message: String(params["message"] ?? "") });
        break;
      case "daemon.log":
        logMessage(String(params["level"] ?? "info"));
        break;
      case "daemon.showMessage":
        logMessage("info");
        break;
      case "daemon.showErrorDialog":
        logMessage("error");
        break;
      default:
        this.emit("machine", { kind: "raw", method: event, params });
        break;
    }
    this.maybeCaptureDevtools(params);
  }

  private maybeCaptureDevtools(params: Record<string, unknown>): void {
    const uri = params["devToolsUri"] ?? params["devtoolsUri"] ?? params["uri"];
    if (typeof uri === "string" && uri.includes("devtools")) this.devtoolsUri = uri;
  }

  private send(method: string, params: Record<string, unknown> = {}, timeoutMs = 10000): Promise<unknown> {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) throw new Error("flutter run is not running");
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`flutter machine command '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.proc!.stdin!.write(`${JSON.stringify([{ id, method, params }])}\n`);
    });
  }

  async listDevices(): Promise<Array<Record<string, unknown>>> {
    const result = await this.send("device.discover");
    return Array.isArray(result) ? (result as Array<Record<string, unknown>>) : [];
  }

  async hotReload(): Promise<unknown> {
    return this.send("app.restart", { appId: this.appId, fullRestart: false, pause: false, reason: "manual reload" });
  }

  async hotRestart(): Promise<unknown> {
    return this.send("app.restart", { appId: this.appId, fullRestart: true, pause: false, reason: "manual restart" });
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    this.proc = undefined;
    const exited = new Promise<void>((resolve) => {
      if (proc.exitCode !== null) resolve();
      else proc.once("exit", () => resolve());
    });
    try {
      await this.send("app.stop", { appId: this.appId });
    } catch {
      // process may be gone already
    }
    const graceful = await Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 3000))]);
    if (!graceful && proc.exitCode === null) {
      proc.kill();
      if (process.platform === "win32" && proc.pid) {
        // flutter on Windows is a batch launcher: kill the whole tree
        try {
          const { execFileSync } = await import("node:child_process");
          execFileSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
        } catch {
          // already dead
        }
      }
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 3000))]);
    }
  }

  async quit(): Promise<void> {
    try {
      await this.send("daemon.quit");
    } catch {
      // ignore
    }
    await this.stop();
  }

  describe(): string {
    return `flutter run in ${this.opts.appDir}${this.opts.deviceId ? ` on ${this.opts.deviceId}` : ""}`;
  }
}

export function describeSpawnError(err: unknown): string {
  return errorMessage(err);
}
