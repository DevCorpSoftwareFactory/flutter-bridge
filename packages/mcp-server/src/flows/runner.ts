import { BridgeError } from "../util/errors.js";

export type FlowRunStatus = "running" | "passed" | "failed" | "cancelled";

export interface FlowStepResult {
  index: number;
  type: string;
  args?: Record<string, unknown>;
  status: "passed" | "failed" | "skipped";
  durationMs?: number;
  error?: { code: string; message: string };
  screenshot?: string;
  logs?: number[];
}

export interface FlowResult {
  runId: string;
  name: string;
  status: FlowRunStatus;
  startedAt?: string;
  finishedAt?: string;
  steps: FlowStepResult[];
  screenshots?: Record<string, string>;
}

interface BridgeLike {
  call(op: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  requireCapability(capability: string): Promise<void>;
}

/**
 * Orchestrates flow runs executed inside the app by the bridge's flow engine.
 * The app runs the steps (it has the widget tree); this class drives the run
 * lifecycle and collects the per-step results.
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

  async run(name: string, params?: Record<string, unknown>, group?: string, timeoutMs = 120000): Promise<FlowResult> {
    await this.bridge.requireCapability("flows");
    const started = await this.bridge.call("flows.run", {
      name,
      ...(params ? { params } : {}),
      ...(group ? { group } : {}),
    });
    const runId = String(started["runId"]);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const status = await this.bridge.call("flows.status", { runId });
      const state = String(status["status"]) as FlowRunStatus;
      if (state !== "running") {
        const result = await this.bridge.call("flows.result", { runId, includeScreenshots: true });
        return { ...(result as unknown as FlowResult), runId };
      }
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
    }
    throw new BridgeError("TIMEOUT", `flow '${name}' (${runId}) did not finish within ${timeoutMs}ms`);
  }

  async cancel(runId: string): Promise<boolean> {
    await this.bridge.requireCapability("flows");
    const data = await this.bridge.call("flows.cancel", { runId });
    return Boolean(data["cancelled"]);
  }
}
