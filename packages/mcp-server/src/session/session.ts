import { EventEmitter } from "node:events";
import path from "node:path";
import type { Config } from "../config.js";
import { VmClient } from "../vm/client.js";
import { listIsolates, mainIsolateId, ObjectTracker } from "../vm/objects.js";
import { InspectorClient } from "../inspector/client.js";
import { BridgeClient } from "../bridge/client.js";
import { FlowRunner } from "../flows/runner.js";
import { LogStore } from "../logs/store.js";
import type { LogLevel } from "../logs/store.js";
import { ResourceStore } from "../resources/store.js";
import { Redactor } from "../security/redactor.js";
import { BridgeEventRing } from "./events.js";
import { FlutterTool } from "./flutter_tool.js";
import { BridgeError, errorMessage } from "../util/errors.js";
import type { Diagnostic } from "../util/diagnostics.js";

export interface SessionDeps {
  config: Config;
  redactor: Redactor;
  /** Overrides the 10 minute inspector group TTL (tests use a small value). */
  groupTtlMs?: number;
}

export interface SessionOptions {
  vmServiceUri?: string;
  appDir?: string;
  deviceId?: string;
  /** Launch mode: debug (default) or profile. Profile disables mutating ops. */
  mode?: "debug" | "profile";
  /** `flutter run --flavor <name>`. */
  flavor?: string;
  /** Repeated `--dart-define KEY=VALUE`. */
  dartDefines?: string[];
  /** Entrypoint (`-t`), e.g. `lib/main_dev.dart`. */
  target?: string;
}

export interface SessionStatus {
  sessionId: string;
  connected: boolean;
  vmServiceUri?: string;
  wsServiceUri?: string;
  devtoolsUri?: string;
  flutterProcess: boolean;
  isolates: Array<{ id: string; name: string }>;
  bridge?: { protocol: string; bridge: string; capabilities: string[] };
  appDir: string;
  deviceId?: string;
  /** Launch mode the session was created with (default `debug`). */
  mode: "debug" | "profile";
  flavor?: string;
  target?: string;
  dartDefines?: string[];
}

const GROUP_TTL_MS = 10 * 60 * 1000;

const LOG_LEVELS: readonly LogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"];

/** Normalizes app log levels (Dart also reports `warning`). */
export function normalizeLogLevel(value: unknown): LogLevel {
  const name = String(value ?? "info").toLowerCase();
  if (name === "warning") return "warn";
  return (LOG_LEVELS as readonly string[]).includes(name) ? (name as LogLevel) : "info";
}

/**
 * Normalizes a VM service URI to its HTTP form. Launch/attach inputs may be
 * either the HTTP base (`http://host:port/token=/`) or the WebSocket endpoint
 * (`ws://host:port/token=/ws`); the DevTools URL and the status output must
 * report the HTTP form.
 */
export function httpServiceUri(uri: string): string {
  const url = new URL(uri);
  url.protocol = url.protocol === "wss:" || url.protocol === "https:" ? "https:" : "http:";
  let pathname = url.pathname;
  if (pathname.endsWith("/ws")) pathname = pathname.slice(0, -2);
  if (pathname.length === 0) pathname = "/";
  url.pathname = pathname;
  return url.toString();
}

function websocketUri(httpUri: string): string {
  if (/^wss?:\/\//i.test(httpUri)) return httpUri;
  const url = new URL(httpServiceUri(httpUri));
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
  readonly appDir: string;
  readonly deviceId?: string;
  /** Launch mode: `debug` unless requested otherwise. */
  readonly mode: "debug" | "profile";
  readonly flavor?: string;
  readonly target?: string;
  readonly dartDefines: string[];
  readonly logs: LogStore;
  readonly resources: ResourceStore;
  /** Push events from the app, kept for `bridge_events`. */
  readonly bridgeEvents: BridgeEventRing;
  private vm?: VmClient;
  private tool?: FlutterTool;
  private inspectorClient?: InspectorClient;
  private bridgeClient?: BridgeClient;
  private flowRunner?: FlowRunner;
  private readonly objects = new ObjectTracker();
  private readonly deps: SessionDeps;
  private groupCounter = 0;
  private readonly groups = new Map<string, number>();
  private readonly groupTtlMs: number;
  private readonly existingVmUri?: string;
  private connectedUri?: string;
  private wsUri?: string;
  /** Highest app log seq ingested; also detects an app restart (seq reset). */
  private appLogSeq = 0;
  private appLogsWatching = false;
  private appLogSync?: Promise<void>;
  private readonly inspectorDisposalWarned = new Set<string>();
  private groupCleanupWarned = false;

  constructor(id: string, deps: SessionDeps, options: SessionOptions = {}) {
    super();
    this.id = id;
    this.deps = deps;
    this.appDir = path.resolve(options.appDir ?? deps.config.appDir);
    this.deviceId = options.deviceId ?? deps.config.deviceId;
    this.mode = options.mode ?? "debug";
    this.flavor = options.flavor;
    this.target = options.target;
    this.dartDefines = options.dartDefines ?? [];
    this.existingVmUri = options.vmServiceUri ?? deps.config.vmServiceUri;
    this.groupTtlMs = deps.groupTtlMs ?? GROUP_TTL_MS;
    if (deps.config.bridgeAuthToken) deps.redactor.addSecret(deps.config.bridgeAuthToken);
    this.logs = new LogStore(deps.config.logBufferSize);
    this.bridgeEvents = new BridgeEventRing();
    // Each session gets its own resource directory so one session never lists
    // (or overwrites) another session's artifacts.
    this.resources = new ResourceStore(path.join(deps.config.resourceDir, id));
  }

  get config(): Config {
    return this.deps.config;
  }

  get redactor(): Redactor {
    return this.deps.redactor;
  }

  nextGroup(prefix = "group"): string {
    const group = `${prefix}_${++this.groupCounter}`;
    this.groups.set(group, Date.now());
    void this.disposeExpiredGroups().catch((error: unknown) => {
      // Inspector disposal is best effort, but a failure must be visible.
      this.warnGroupCleanup(error);
    });
    return group;
  }

  /** Warns once per group so a broken disposeId does not flood the buffer. */
  private warnInspectorDisposal(group: string, error: unknown): void {
    if (this.inspectorDisposalWarned.has(group)) return;
    this.inspectorDisposalWarned.add(group);
    this.logs.add({
      level: "warn",
      tag: "inspector",
      message: `could not dispose inspector group ${group}: ${errorMessage(error)}`,
    });
  }

  /**
   * Copies a diagnostic emitted by a sub-client into the session log. Messages
   * and errors pass through the redactor so a leaked token never reaches the
   * buffer.
   */
  private logDiagnostic(tag: "vm" | "flutter", d: Diagnostic): void {
    this.logs.add({
      level: d.level,
      tag,
      message: this.deps.redactor.redactText(`[${d.operation}] ${d.message}`),
      ...(d.error !== undefined ? { error: this.deps.redactor.redactText(d.error) } : {}),
    });
  }

  private warnGroupCleanup(error: unknown): void {
    if (this.groupCleanupWarned) return;
    this.groupCleanupWarned = true;
    this.logs.add({
      level: "warn",
      tag: "inspector",
      message: `inspector group cleanup failed: ${errorMessage(error)}`,
    });
  }

  /**
   * Inspector groups are allocated per tool call and are only released by the
   * framework when asked. Groups older than the TTL are disposed through
   * ext.flutter.inspector.disposeId (arg0 = id, arg1 = group).
   */
  private async disposeExpiredGroups(): Promise<void> {
    const now = Date.now();
    for (const [group, createdAt] of [...this.groups]) {
      if (now - createdAt < this.groupTtlMs) continue;
      this.groups.delete(group);
      const ids = this.objects.idsOf(group);
      if (this.inspectorClient && this.vm?.isConnected()) {
        for (const id of ids) {
          try {
            await this.inspectorClient.disposeId(id, group);
          } catch (error) {
            // the group may already be gone after a hot restart
            this.warnInspectorDisposal(group, error);
          }
        }
      }
      this.objects.forget(group);
    }
  }

  async launch(): Promise<void> {
    if (this.tool?.running) throw new BridgeError("CONFLICT", "a flutter process is already running in this session");
    const tool = new FlutterTool({
      flutterBin: this.deps.config.flutterBin,
      appDir: this.appDir,
      deviceId: this.deviceId,
      mode: this.mode,
      ...(this.flavor !== undefined ? { flavor: this.flavor } : {}),
      ...(this.target !== undefined ? { target: this.target } : {}),
      ...(this.dartDefines.length > 0 ? { dartDefines: this.dartDefines } : {}),
    });
    this.tool = tool;
    tool.on("log", (line: string) => {
      this.logs.add({
        level: "info",
        tag: "flutter",
        message: this.deps.redactor.redactText(line),
      });
    });
    tool.on("exit", () => this.emit("flutterExit"));
    tool.on("diagnostic", (d: Diagnostic) => this.logDiagnostic("flutter", d));
    const { vmServiceUri } = await tool.start(this.deps.config.launchTimeoutMs);
    await this.connect(tool.getVmServiceUri() ?? vmServiceUri);
  }

  async attach(vmServiceUri?: string): Promise<void> {
    const uri = vmServiceUri ?? this.existingVmUri ?? this.deps.config.vmServiceUri;
    if (!uri) throw new BridgeError("BAD_REQUEST", "no VM service URI: launch the app, pass vmServiceUri, or set VM_SERVICE_URI");
    await this.connect(uri);
  }

  async connect(uri: string): Promise<void> {
    if (this.vm?.isConnected()) return;
    const httpUri = httpServiceUri(uri);
    const wsUri = websocketUri(httpUri);
    const vm = new VmClient(wsUri, { callTimeoutMs: this.deps.config.callTimeoutMs });
    vm.on("connected", () => this.emit("connected", this.connectedUri ?? httpUri));
    vm.on("disconnected", () => this.emit("disconnected"));
    vm.on("reconnectFailed", () => this.emit("reconnectFailed"));
    vm.on("diagnostic", (d: Diagnostic) => this.logDiagnostic("vm", d));
    await vm.connect();
    this.vm = vm;
    this.connectedUri = httpUri;
    this.wsUri = wsUri;
    this.inspectorClient = new InspectorClient(vm, this.objects, () => this.isolateId());
    this.bridgeClient = new BridgeClient(vm, () => this.isolateId(), this.deps.config.bridgeAuthToken);
    this.flowRunner = new FlowRunner(this.bridgeClient);
    await vm.listen("Logging");
    await vm.listen("Extension");
    vm.on("stream:Logging", (event: Record<string, unknown>) => this.onLoggingEvent(event));
    vm.on("stream:Extension", (event: Record<string, unknown>) => this.onExtensionEvent(event));
    // A reconnect (or a hot restart, which resets the app-side sequence) must
    // resubscribe and re-seed without duplicating buffered entries.
    vm.on("connected", () => void this.syncAppLogs());
    void this.syncAppLogs();
  }

  private onLoggingEvent(event: Record<string, unknown>): void {
    const logRecord = event["logRecord"] as Record<string, unknown> | undefined;
    if (!logRecord) return;
    this.logs.add({
      level: normalizeLogLevel(logRecord["level"]),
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
    const redacted = this.deps.redactor.redactValue(data) as Record<string, unknown>;
    this.bridgeEvents.push({
      type: String(redacted["type"] ?? "unknown"),
      ...(typeof redacted["ts"] === "string" ? { ts: redacted["ts"] } : {}),
      payload: redacted["payload"],
    });
    this.emit("bridgeEvent", redacted);
    if (redacted["type"] === "log") {
      this.addAppLog((redacted["payload"] ?? {}) as Record<string, unknown>);
    }
  }

  /**
   * Subscribes to the app's structured logs and copies the buffer the app
   * already captured into the session store. `logs.watch` is issued once per
   * connection; the `sinceSeq` cursor keeps reconnects from duplicating
   * entries, and a reset app sequence (hot restart) triggers a full re-seed.
   */
  syncAppLogs(): Promise<void> {
    if (this.appLogSync) return this.appLogSync;
    this.appLogSync = this.runAppLogSync().finally(() => {
      this.appLogSync = undefined;
    });
    return this.appLogSync;
  }

  private async runAppLogSync(): Promise<void> {
    const bridge = this.bridgeClient;
    if (!bridge) return;
    try {
      if (!this.appLogsWatching) {
        await bridge.call("logs.watch");
        this.appLogsWatching = true;
      }
      let data = await bridge.call("logs.getLogs", { sinceSeq: this.appLogSeq });
      const nextSeq = Number(data["nextSeq"] ?? 0);
      if (this.appLogSeq > 0 && nextSeq < this.appLogSeq) {
        // The app restarted: its log buffer and sequence start over, and the
        // in-app subscription with them.
        this.appLogSeq = 0;
        await bridge.call("logs.watch");
        data = await bridge.call("logs.getLogs", { sinceSeq: 0 });
      }
      this.ingestAppLogs(data["entries"]);
    } catch (error) {
      // Seeding is best effort: apps without the bridge (or in profile) simply
      // keep streaming through the Logging/Extension listeners.
      this.logs.add({
        level: "debug",
        tag: "logs",
        message: `app log seeding failed: ${errorMessage(error)}`,
      });
    }
  }

  private ingestAppLogs(entries: unknown): void {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (typeof entry !== "object" || entry === null) continue;
      this.addAppLog(entry as Record<string, unknown>);
    }
  }

  /** Adds one app log entry, deduplicating through the app-side sequence. */
  private addAppLog(entry: Record<string, unknown>): void {
    const seq = typeof entry["seq"] === "number" ? entry["seq"] : undefined;
    if (seq !== undefined) {
      if (seq < this.appLogSeq) this.appLogSeq = 0;
      if (seq <= this.appLogSeq) return;
      this.appLogSeq = seq;
    }
    this.logs.add({
      level: normalizeLogLevel(entry["level"]),
      tag: String(entry["tag"] ?? "app"),
      ...(typeof entry["ts"] === "string" ? { ts: entry["ts"] } : {}),
      message: this.deps.redactor.redactText(String(entry["message"] ?? "")),
      ...(entry["error"] !== undefined ? { error: this.deps.redactor.redactText(String(entry["error"])) } : {}),
      ...(entry["stack"] !== undefined ? { stack: String(entry["stack"]) } : {}),
    });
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
    // The VM service serves DevTools itself at <http-uri>devtools/?uri=<ws-uri>.
    // Use that when we are connected, because devtools.flutter.dev cannot
    // reach a local session that this server did not launch.
    const httpUri = httpServiceUri(uri);
    const wsUri = httpUri.replace(/^http/, "ws").replace(/\/$/, "/ws");
    if (this.vm?.isConnected()) {
      return `${httpUri.endsWith("/") ? httpUri : `${httpUri}/`}devtools/?uri=${encodeURIComponent(wsUri)}`;
    }
    return `https://devtools.flutter.dev/?uri=${encodeURIComponent(httpUri)}`;
  }

  async status(): Promise<SessionStatus> {
    const connected = this.vm?.isConnected() ?? false;
    let isolates: Array<{ id: string; name: string }> = [];
    if (connected) {
      try {
        isolates = (await listIsolates(this.vm!)).map((i) => ({ id: i.id, name: i.name }));
      } catch (error) {
        this.logs.add({ level: "debug", tag: "session", message: `could not list isolates: ${errorMessage(error)}` });
        isolates = [];
      }
    }
    let bridge: SessionStatus["bridge"];
    // Only report the bridge when a main isolate is actually running; the
    // cached handshake would otherwise survive a killed isolate or a restart.
    if (connected && isolates.length > 0) {
      try {
        const ping = await this.bridge.ping(true);
        bridge = { protocol: ping.protocol, bridge: ping.bridge, capabilities: ping.capabilities };
      } catch (error) {
        this.logs.add({ level: "debug", tag: "bridge", message: `bridge ping failed: ${errorMessage(error)}` });
        bridge = undefined;
      }
    }
    return {
      sessionId: this.id,
      connected,
      ...(this.connectedUri ? { vmServiceUri: this.connectedUri } : {}),
      ...(this.wsUri ? { wsServiceUri: this.wsUri } : {}),
      devtoolsUri: await this.devtoolsUri(),
      flutterProcess: this.tool?.running ?? false,
      isolates,
      ...(bridge ? { bridge } : {}),
      appDir: this.appDir,
      ...(this.deviceId ? { deviceId: this.deviceId } : {}),
      mode: this.mode,
      ...(this.flavor !== undefined ? { flavor: this.flavor } : {}),
      ...(this.target !== undefined ? { target: this.target } : {}),
      ...(this.dartDefines.length > 0 ? { dartDefines: this.dartDefines } : {}),
    };
  }

  async dispose(): Promise<void> {
    if (this.vm) {
      const vm = this.vm;
      for (const group of new Set([...this.objects.groups(), ...this.groups.keys(), "default"])) {
        try {
          const result = await this.objects.dispose(vm, await this.isolateId(), group);
          for (const failure of result.failed) {
            this.logs.add({
              level: "warn",
              tag: "inspector",
              message: `could not dispose inspector id ${failure.id} in group ${group}: ${failure.error}`,
            });
          }
        } catch (error) {
          // isolateId() can fail when the app is already gone; the group still
          // has to be reported, not silently dropped.
          this.warnInspectorDisposal(group, error);
        }
      }
      this.groups.clear();
      await vm.close();
    }
    if (this.tool) await this.tool.quit();
    this.removeAllListeners();
  }

  describe(): string {
    return `session ${this.id} (${this.connectedUri ?? this.existingVmUri ?? "not connected"})${this.tool ? ` via ${this.tool.describe()}` : ""}`;
  }
}

export function appDirHint(config: Config): string {
  return path.basename(config.appDir);
}
