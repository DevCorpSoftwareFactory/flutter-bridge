import { baseVmHandler, TINY_PNG_BASE64 } from "./fake_vm.js";

export interface FakeBridgeLogEntry {
  seq: number;
  ts: string;
  level: string;
  tag: string;
  message: string;
  error?: string;
  stack?: string;
}

export interface FakeBridgeLogInput {
  level?: string;
  tag?: string;
  message: string;
  ts?: string;
  error?: string;
  stack?: string;
}

export interface FakeBridgeOptions {
  capabilities?: string[];
  logs?: FakeBridgeLogInput[];
}

export interface FakeBridgeCall {
  op: string;
  args: Record<string, unknown>;
}

export interface FakeFlowStepResult {
  index: number;
  type: string;
  args?: Record<string, unknown>;
  status: "passed" | "failed" | "skipped";
  durationMs?: number;
  error?: { code: string; message: string };
  screenshot?: string;
  logs?: number[];
}

/** A run the fake flow engine keeps while `flows.*` ops drive it. */
export interface FakeFlowRun {
  runId: string;
  name: string;
  group?: string;
  status: "running" | "passed" | "failed" | "cancelled";
  currentStep: number;
  total: number;
  steps: FakeFlowStepResult[];
  /** Remaining `flows.status` polls answered "running"; 0 never finishes. */
  pollsUntilDone: number;
  outcome: "passed" | "failed";
}

const PREFIX = "ext.flutter.bridge.";

/**
 * In-memory stand-in for the Dart side of flutter_dev_bridge: it answers the
 * bridge service extensions with the documented envelopes and records every
 * call so tests can assert the exact op and payload.
 */
export class FakeBridgeApp {
  readonly capabilities: string[];
  readonly ops: FakeBridgeCall[] = [];
  logs: FakeBridgeLogEntry[] = [];
  logWatching = false;
  private logSeq = 0;

  /** Flow runs created through `flows.run`, keyed by run id. */
  readonly flowRuns = new Map<string, FakeFlowRun>();
  /** Registered flow definitions returned by `flows.list`. */
  flowDefinitions: Array<Record<string, unknown>> = [];
  /** Steps reported for a run once it finishes. */
  flowSteps: FakeFlowStepResult[] = [];
  /** Screenshot refs returned by `flows.result` when includeScreenshots is true. */
  flowScreenshots: Record<string, { $ref: string; $type: string }> = {};
  /** `flows.status` polls answered "running" before the run finishes; 0 never finishes. */
  flowPollsUntilDone = 1;
  flowOutcome: "passed" | "failed" = "passed";
  private flowSeq = 0;

  constructor(options: FakeBridgeOptions = {}) {
    this.capabilities = options.capabilities ?? [
      "logs",
      "objects",
      "ui",
      "screen",
      "frames",
      "net",
      "state.read",
      "state.write",
      "actions",
      "flows",
    ];
    for (const entry of options.logs ?? []) this.seedLog(entry);
  }

  /** Adds a log entry to the app-side ring buffer (as the app would). */
  seedLog(input: FakeBridgeLogInput): FakeBridgeLogEntry {
    const entry: FakeBridgeLogEntry = {
      seq: ++this.logSeq,
      ts: input.ts ?? new Date().toISOString(),
      level: input.level ?? "info",
      tag: input.tag ?? "app",
      message: input.message,
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(input.stack !== undefined ? { stack: input.stack } : {}),
    };
    this.logs.push(entry);
    return entry;
  }

  /** Simulates a hot restart: buffers, sequences and subscriptions reset. */
  restart(): void {
    this.logs = [];
    this.logSeq = 0;
    this.logWatching = false;
  }

  handler(method: string, params: Record<string, unknown>): unknown {
    if (!method.startsWith(PREFIX)) throw new Error(`unexpected RPC ${method}`);
    const op = method.slice(PREFIX.length);
    const raw = params["payload"];
    let args: Record<string, unknown> = {};
    if (typeof raw === "string" && raw.length > 0) {
      const decoded = JSON.parse(raw) as { args?: Record<string, unknown> };
      args = decoded.args ?? {};
    }
    this.ops.push({ op, args });
    const data = this.handle(op, args);
    return { result: JSON.stringify({ v: 1, ok: true, data }) };
  }

  callsTo(op: string): FakeBridgeCall[] {
    return this.ops.filter((call) => call.op === op);
  }

  private handle(op: string, args: Record<string, unknown>): Record<string, unknown> {
    switch (op) {
      case "core.ping":
        return {
          protocol: "1.0.0",
          bridge: "0.1.0",
          capabilities: this.capabilities,
          limits: { logBuffer: 10000 },
        };
      case "logs.watch":
        this.logWatching = true;
        return { watching: true };
      case "logs.unwatch":
        this.logWatching = false;
        return { watching: false };
      case "logs.getLogs": {
        const since = typeof args["sinceSeq"] === "number" ? args["sinceSeq"] : 0;
        return { entries: this.logs.filter((entry) => entry.seq > since), nextSeq: this.logSeq };
      }
      case "logs.clearLogs": {
        const cleared = this.logs.length;
        this.logs = [];
        return { cleared };
      }
      case "ui.lifecycle":
        return { state: "resumed", locale: "en_US", themeMode: "light", brightness: "light" };
      case "screen.capture":
      case "screen.captureRegion":
        return { base64: TINY_PNG_BASE64, width: 2, height: 2, pixelRatio: 1 };
      case "objects.dispose":
        return { disposed: Array.isArray(args["ids"]) ? args["ids"].length : 0 };
      case "net.clear":
        return { cleared: 3 };
      case "core.setConfig": {
        const applied: string[] = [];
        if (Array.isArray(args["redact"])) applied.push("redact");
        if (typeof args["logBuffer"] === "number") applied.push("logBuffer");
        if (typeof args["maxScreenshotPixels"] === "number") applied.push("maxScreenshotPixels");
        return { applied };
      }
      case "state.watch":
      case "state.unwatch":
      case "net.watch":
      case "net.unwatch":
      case "frames.watch":
      case "frames.unwatch":
        return { watching: op.endsWith("watch") };
      case "flows.list":
        return { flows: this.flowDefinitions };
      case "flows.run": {
        const runId = `flow_${++this.flowSeq}`;
        const run: FakeFlowRun = {
          runId,
          name: String(args["name"] ?? ""),
          ...(typeof args["group"] === "string" ? { group: args["group"] } : {}),
          status: "running",
          currentStep: 0,
          total: this.flowSteps.length,
          steps: [],
          pollsUntilDone: this.flowPollsUntilDone,
          outcome: this.flowOutcome,
        };
        this.flowRuns.set(runId, run);
        return { runId, status: "running" };
      }
      case "flows.status": {
        const run = this.requireFlowRun(args);
        if (run.status === "running" && run.pollsUntilDone > 0) {
          run.pollsUntilDone -= 1;
          if (run.pollsUntilDone === 0) {
            run.status = run.outcome;
            run.currentStep = run.total;
            run.steps = [...this.flowSteps];
          }
        }
        return {
          runId: run.runId,
          ...(run.group !== undefined ? { group: run.group } : {}),
          status: run.status,
          currentStep: run.currentStep,
          total: run.total,
        };
      }
      case "flows.result": {
        const run = this.requireFlowRun(args);
        return {
          runId: run.runId,
          name: run.name,
          ...(run.group !== undefined ? { group: run.group } : {}),
          status: run.status,
          currentStep: run.currentStep,
          total: run.total,
          steps: run.steps,
          ...(args["includeScreenshots"] === true && Object.keys(this.flowScreenshots).length > 0
            ? { screenshots: this.flowScreenshots }
            : {}),
        };
      }
      case "flows.cancel": {
        const runId = String(args["runId"] ?? "");
        const run = this.flowRuns.get(runId);
        const cancelled = run !== undefined && run.status === "running";
        if (run && cancelled) run.status = "cancelled";
        return { cancelled };
      }
      default:
        throw new Error(`unexpected bridge op ${op}`);
    }
  }

  private requireFlowRun(args: Record<string, unknown>): FakeFlowRun {
    const runId = String(args["runId"] ?? "");
    const run = this.flowRuns.get(runId);
    if (!run) throw new Error(`unknown flow run '${runId}'`);
    return run;
  }
}

/** VM RPC handler that routes bridge extensions to the fake app. */
export function bridgeVmHandler(app: FakeBridgeApp) {
  const base = baseVmHandler();
  return (method: string, params: Record<string, unknown>): unknown =>
    method.startsWith(PREFIX) ? app.handler(method, params) : base(method, params);
}
