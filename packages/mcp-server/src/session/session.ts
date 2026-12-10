import { EventEmitter } from "node:events";
import path from "node:path";
import type { Config } from "../config.js";
import { VmClient } from "../vm/client.js";
import { listIsolates, mainIsolateId, ObjectTracker } from "../vm/objects.js";
import { InspectorClient } from "../inspector/client.js";
import { BridgeClient } from "../bridge/client.js";
import { FlowRunner } from "../flows/runner.js";
import { LogStore } from "../logs/store.js";
import { ResourceStore } from "../resources/store.js";
import { Redactor } from "../security/redactor.js";
import { FlutterTool } from "./flutter_tool.js";
import { BridgeError } from "../util/errors.js";

export interface SessionDeps {
  config: Config;
  logs: LogStore;
  resources: ResourceStore;
  redactor: Redactor;
}

export interface SessionStatus {
  sessionId: string;
  connected: boolean;
  vmServiceUri?: string;
  devtoolsUri?: string;
  flutterProcess: boolean;
  isolates: Array<{ id: string; name: string }>;
  bridge?: { protocol: string; bridge: string; capabilities: string[] };
  appDir: string;
}

function websocketUri(httpUri: string): string {
  if (/^wss?:\/\//i.test(httpUri)) return httpUri;
  const url = new URL(httpUri);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
  if (!url.pathname.endsWith("/ws")) url.pathname = `${url.pathname}ws`.replace(/\/{2,}/g, "/");
  return url.toString();
}

/**
 * One live Flutter session: the flutter run process (optional), the VM
 * Service connection, and the per-session clients and stores.
 */
export class FlutterSession extends EventEmitter {
  readonly id: string;
  private vm?: VmClient;
  private tool?: FlutterTool;
  private inspectorClient?: InspectorClient;
  private bridgeClient?: BridgeClient;
  private flowRunner?: FlowRunner;
  private readonly objects = new ObjectTracker();
  private readonly deps: SessionDeps;
  private groupCounter = 0;
  private readonly existingVmUri?: string;
  private connectedUri?: string;

  constructor(id: string, deps: SessionDeps, existingVmUri?: string) {
    super();
    this.id = id;
    this.deps = deps;
    this.existingVmUri = existingVmUri;
  }

  get config(): Config {
    return this.deps.config;
  }

  get logs(): LogStore {
    return this.deps.logs;
  }

  get resources(): ResourceStore {
    return this.deps.resources;
  }

  get redactor(): Redactor {
    return this.deps.redactor;
  }

  nextGroup(prefix = "group"): string {
    return `${prefix}_${++this.groupCounter}`;
  }

  async launch(): Promise<void> {
    if (this.tool?.running) throw new BridgeError("CONFLICT", "a flutter process is already running in this session");
    const tool = new FlutterTool({
      flutterBin: this.deps.config.flutterBin,
      appDir: this.deps.config.appDir,
      deviceId: this.deps.config.deviceId,
      mode: "debug",
    });
    this.tool = tool;
    tool.on("log", (line: string) => {
      this.deps.logs.add({ level: "info", tag: "flutter", message: this.deps.redactor.redactText(line) });
    });
    tool.on("exit", () => this.emit("flutterExit"));
    const { vmServiceUri } = await tool.start(this.deps.config.launchTimeoutMs);
    await this.connect(tool.getWsUri() ?? vmServiceUri);
  }

  async attach(vmServiceUri?: string): Promise<void> {
    const uri = vmServiceUri ?? this.existingVmUri ?? this.deps.config.vmServiceUri;
    if (!uri) throw new BridgeError("BAD_REQUEST", "no VM service URI: launch the app, pass vmServiceUri, or set VM_SERVICE_URI");
    await this.connect(uri);
  }

  async connect(httpUri: string): Promise<void> {
    if (this.vm?.isConnected()) return;
    const wsUri = websocketUri(httpUri);
    const vm = new VmClient(wsUri, { callTimeoutMs: this.deps.config.callTimeoutMs });
    await vm.connect();
    this.vm = vm;
    this.connectedUri = httpUri;
    this.inspectorClient = new InspectorClient(vm, this.objects, () => this.isolateId());
    this.bridgeClient = new BridgeClient(vm, () => this.isolateId());
    this.flowRunner = new FlowRunner(this.bridgeClient);
    await vm.listen("Logging");
    await vm.listen("Extension");
    vm.on("stream:Logging", (event: Record<string, unknown>) => this.onLoggingEvent(event));
    vm.on("stream:Extension", (event: Record<string, unknown>) => this.onExtensionEvent(event));
    vm.on("disconnected", () => this.emit("disconnected"));
    this.emit("connected", httpUri);
  }

  private onLoggingEvent(event: Record<string, unknown>): void {
    const logRecord = event["logRecord"] as Record<string, unknown> | undefined;
    if (!logRecord) return;
    const levelName = String(logRecord["level"] ?? "info").toLowerCase();
    const level = (["trace", "debug", "info", "warning", "error", "fatal"].includes(levelName)
      ? levelName === "warning" ? "warn" : levelName
      : "info") as "trace" | "debug" | "info" | "warn" | "error" | "fatal";
    this.deps.logs.add({
      level,
      tag: String(logRecord["loggerName"] ?? "dart"),
      message: this.deps.redactor.redactText(String(logRecord["message"] ?? "")),
      ...(logRecord["error"] !== undefined ? { error: this.deps.redactor.redactText(String(logRecord["error"])) } : {}),
      ...(logRecord["stackTrace"] !== undefined ? { stack: String(logRecord["stackTrace"]) } : {}),
    });
  }

  private onExtensionEvent(event: Record<string, unknown>): void {
    if (event["extensionKind"] !== "ext.flutter.bridge.event") return;
    const data = event["extensionData"] as Record<string, unknown> | undefined;
    if (!data) return;
    this.emit("bridgeEvent", this.deps.redactor.redactValue(data));
    if (data["type"] === "log") {
      const payload = (data["payload"] ?? {}) as Record<string, unknown>;
      this.deps.logs.add({
        level: (payload["level"] as "trace" | "debug" | "info" | "warn" | "error" | "fatal" | undefined) ?? "info",
        tag: String(payload["tag"] ?? "app"),
        message: this.deps.redactor.redactText(String(payload["message"] ?? "")),
        ...(payload["error"] !== undefined ? { error: this.deps.redactor.redactText(String(payload["error"])) } : {}),
      });
    }
  }

  async isolateId(): Promise<string> {
    if (!this.vm) throw new BridgeError("NOT_FOUND", "session is not connected to a VM service");
    return mainIsolateId(this.vm);
  }

  get vmClient(): VmClient {
    if (!this.vm) throw new BridgeError("NOT_FOUND", "session is not connected to a VM service");
    return this.vm;
  }

  get inspector(): InspectorClient {
    if (!this.inspectorClient) throw new BridgeError("NOT_FOUND", "session is not connected to a VM service");
    return this.inspectorClient;
  }

  get bridge(): BridgeClient {
    if (!this.bridgeClient) throw new BridgeError("NOT_FOUND", "session is not connected to a VM service");
    return this.bridgeClient;
  }

  get flows(): FlowRunner {
    if (!this.flowRunner) throw new BridgeError("NOT_FOUND", "session is not connected to a VM service");
    return this.flowRunner;
  }

  get flutterTool(): FlutterTool | undefined {
    return this.tool;
  }

  async hotReload(): Promise<unknown> {
    if (this.tool?.running) return this.tool.hotReload();
    const isolateId = await this.isolateId();
    const res = await this.vmClient.call("reloadSources", { isolateId, force: false });
    this.bridge.invalidate();
    return res;
  }

  async hotRestart(): Promise<unknown> {
    if (!this.tool?.running) {
      throw new BridgeError("UNSUPPORTED", "hot restart requires a session launched by this server (no flutter process attached)");
    }
    this.bridge.invalidate();
    return this.tool.hotRestart();
  }

  async devtoolsUri(): Promise<string | undefined> {
    if (this.tool?.getDevtoolsUri()) return this.tool.getDevtoolsUri();
    const uri = this.connectedUri ?? this.existingVmUri ?? this.deps.config.vmServiceUri;
    if (!uri) return undefined;
    return `https://devtools.flutter.dev/?uri=${encodeURIComponent(uri)}`;
  }

  async status(): Promise<SessionStatus> {
    const connected = this.vm?.isConnected() ?? false;
    let isolates: Array<{ id: string; name: string }> = [];
    if (connected) {
      try {
        isolates = (await listIsolates(this.vm!)).map((i) => ({ id: i.id, name: i.name }));
      } catch {
        isolates = [];
      }
    }
    let bridge: SessionStatus["bridge"];
    if (connected) {
      try {
        const ping = await this.bridge.ping();
        bridge = { protocol: ping.protocol, bridge: ping.bridge, capabilities: ping.capabilities };
      } catch {
        bridge = undefined;
      }
    }
    return {
      sessionId: this.id,
      connected,
      ...(this.connectedUri ? { vmServiceUri: this.connectedUri } : {}),
      devtoolsUri: await this.devtoolsUri(),
      flutterProcess: this.tool?.running ?? false,
      isolates,
      ...(bridge ? { bridge } : {}),
      appDir: this.deps.config.appDir,
    };
  }

  async dispose(): Promise<void> {
    if (this.vm) {
      try {
        await this.objects.dispose(this.vm, await this.isolateId(), "default");
      } catch {
        // best effort
      }
      await this.vm.close();
    }
    if (this.tool) await this.tool.quit();
    this.removeAllListeners();
  }

  describe(): string {
    return `session ${this.id} (${this.existingVmUri ?? "not connected"})${this.tool ? ` via ${this.tool.describe()}` : ""}`;
  }
}

export function appDirHint(config: Config): string {
  return path.basename(config.appDir);
}
