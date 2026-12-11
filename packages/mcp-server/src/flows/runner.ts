import { BridgeError } from "../util/errors.js";

export type FlowRunStatus = "running" | "passed" | "failed" | "cancelled";

export interface FlowStepResult {
  index: number;
  type: string;
  args?: Record<string, unknown>;
  status: "passed" | "failed" | "skipped";
  durationMs?: number;
  error?: { code: string; message: string; details?: Record<string, unknown> };
  screenshot?: string;
  logs?: number[];
}

/** A stored screenshot: the bytes live in the app, keyed by the object id. */
export interface ScreenshotRef {
  $ref: string;
  $type: string;
}

export interface FlowResult {
  runId: string;
  name: string;
  group?: string;
  status: FlowRunStatus;
  startedAt?: string;
  finishedAt?: string;
  currentStep?: number;
  total?: number;
  steps: FlowStepResult[];
  screenshots?: Record<string, ScreenshotRef>;
}

export interface FlowStart {
  runId: string;
  status: FlowRunStatus;
}

export interface FlowStatus {
  runId: string;
  group?: string;
  status: FlowRunStatus;
  currentStep?: number;
  total?: number;
}

export interface WaitForFlowOptions {
  timeoutMs?: number;
  includeScreenshots?: boolean;
}

interface BridgeLike {
  call(op: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  requireCapability(capability: string): Promise<void>;
}

/**
 * Orchestrates flow runs executed inside the app by the bridge's flow engine.
 * The app runs the steps (it has the widget tree); this class drives the run
 * lifecycle and collects the per-step results.
 *
 * Screenshot bytes stay in the app's object store, so a result only carries
 * `$ref`s and only when `includeScreenshots` is requested: the default payload
 * never contains image data.
 */
export class FlowRunner {
  constructor(
    private readonly bridge: BridgeLike,
    private readonly pollIntervalMs = 250,
  ) {}

  async list(): Promise<unknown> {
    await this.bridge.requireCapability("flows");
    const data = await this.bridge.call("flows.list", {});
    return data["flows"];
  }

  /** Starts a run and returns immediately; the flow keeps running in the app. */
  async start(name: string, params?: Record<string, unknown>, group?: string): Promise<FlowStart> {
    await this.bridge.requireCapability("flows");
    const started = await this.bridge.call("flows.run", {
      name,
      ...(params ? { params } : {}),
      ...(group ? { group } : {}),
    });
    const runId = started["runId"];
    if (typeof runId !== "string" || runId.length === 0) {
      throw new BridgeError("INTERNAL", `flows.run for '${name}' returned no runId`);
    }
    const status = started["status"];
    return { runId, status: (typeof status === "string" ? status : "running") as FlowRunStatus };
  }

  async status(runId: string): Promise<FlowStatus> {
    await this.bridge.requireCapability("flows");
    const data = await this.bridge.call("flows.status", { runId });
    const status = data["status"];
    return {
      runId: typeof data["runId"] === "string" ? data["runId"] : runId,
      ...(typeof data["group"] === "string" ? { group: data["group"] } : {}),
      status: (typeof status === "string" ? status : "running") as FlowRunStatus,
      ...(typeof data["currentStep"] === "number" ? { currentStep: data["currentStep"] } : {}),
      ...(typeof data["total"] === "number" ? { total: data["total"] } : {}),
    };
  }

  async result(runId: string, includeScreenshots = false): Promise<FlowResult> {
    await this.bridge.requireCapability("flows");
    const data = await this.bridge.call("flows.result", {
      runId,
      ...(includeScreenshots ? { includeScreenshots: true } : {}),
    });
    return { ...(data as unknown as FlowResult), runId: typeof data["runId"] === "string" ? data["runId"] : runId };
  }

  /**
   * Polls until the run reaches a terminal status and returns its result. A run
   * that is already terminal (including one started earlier) resolves on the
   * first status check.
   */
  async waitFor(runId: string, { timeoutMs = 120000, includeScreenshots = false }: WaitForFlowOptions = {}): Promise<FlowResult> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { status } = await this.status(runId);
      if (status !== "running") return this.result(runId, includeScreenshots);
      if (Date.now() >= deadline) {
        // The run is still alive in the app: expose its id so the caller can
        // keep polling with flow_status / flow_result.
        throw new BridgeError("TIMEOUT", `flow run ${runId} did not finish within ${timeoutMs}ms`, { runId });
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }
  }

  /**
   * Starts a run and waits for its result. `timeoutMs` stays a positional
   * argument for existing callers; screenshot opt-in is passed separately.
   */
  async run(
    name: string,
    params?: Record<string, unknown>,
    group?: string,
    timeoutMs = 120000,
    options: { includeScreenshots?: boolean } = {},
  ): Promise<FlowResult> {
    const started = await this.start(name, params, group);
    if (started.status !== "running") return this.result(started.runId, options.includeScreenshots ?? false);
    return this.waitFor(started.runId, { timeoutMs, includeScreenshots: options.includeScreenshots ?? false });
  }

  async cancel(runId: string): Promise<boolean> {
    await this.bridge.requireCapability("flows");
    const data = await this.bridge.call("flows.cancel", { runId });
    return Boolean(data["cancelled"]);
  }
}
