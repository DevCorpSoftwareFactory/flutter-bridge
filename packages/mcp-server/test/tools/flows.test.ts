import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeBridgeApp, type FakeFlowStepResult } from "../helpers/fake_bridge.js";
import { jsonOf, startHarness, textOf, type Harness, type ToolResult } from "../helpers/harness.js";

interface FlowResultBody {
  runId: string;
  name: string;
  group?: string;
  status: string;
  currentStep?: number;
  total?: number;
  steps: Array<{ index: number; status: string; screenshot?: string }>;
  screenshots?: Record<string, { $ref: string; $type: string }>;
}

function passedStep(index: number, type: string, extra: Partial<FakeFlowStepResult> = {}): FakeFlowStepResult {
  return { index, type, status: "passed", durationMs: 10, ...extra };
}

describe("flow tools", () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await startHarness(new FakeBridgeApp());
  }, 30000);

  afterAll(async () => {
    await harness.dispose();
  });

  beforeEach(() => {
    harness.app.ops.length = 0;
    harness.app.flowRuns.clear();
    harness.app.flowSteps = [];
    harness.app.flowScreenshots = {};
    harness.app.flowPollsUntilDone = 1;
    harness.app.flowOutcome = "passed";
  });

  it("flow_run waits by default and returns the same result as flow_result", async () => {
    harness.app.flowSteps = [passedStep(0, "tap", { args: { text: "Add to cart" }, screenshot: "after_tap", logs: [3, 4] })];

    const named = (await harness.client.callTool({
      name: "flow_run",
      arguments: { name: "checkout", params: { qty: 2 }, group: "e2e" },
    })) as ToolResult;
    expect(named.isError).toBeFalsy();
    const body = jsonOf<FlowResultBody>(named);
    expect(body.status).toBe("passed");
    expect(body.group).toBe("e2e");
    expect(body.steps[0]?.screenshot).toBe("after_tap");
    expect(textOf(named)).toContain("Flow 'checkout' passed in group 'e2e' (1 steps)");

    expect(harness.app.callsTo("flows.run").at(-1)?.args).toEqual({
      name: "checkout",
      params: { qty: 2 },
      group: "e2e",
    });
    // No screenshots requested implicitly.
    expect(harness.app.callsTo("flows.result").at(-1)?.args).toEqual({ runId: body.runId });

    const again = jsonOf<FlowResultBody>(
      (await harness.client.callTool({ name: "flow_result", arguments: { runId: body.runId } })) as ToolResult,
    );
    expect(again).toEqual(body);
    expect(again.screenshots).toBeUndefined();
  });

  it("flow_run with wait:false returns the run id and never blocks", async () => {
    harness.app.flowPollsUntilDone = 0; // the run never finishes on its own
    const started = (await harness.client.callTool({
      name: "flow_run",
      arguments: { name: "checkout", wait: false },
    })) as ToolResult;
    expect(started.isError).toBeFalsy();
    const body = jsonOf<{ runId: string; status: string }>(started);
    expect(body.status).toBe("running");
    expect(body.runId).toMatch(/^flow_\d+$/);
    expect(textOf(started)).toContain("started");
    expect(harness.app.callsTo("flows.status")).toHaveLength(0);
    expect(harness.app.callsTo("flows.result")).toHaveLength(0);
  });

  it("flow_status reports progress, and flow_cancel then flow_result close the loop", async () => {
    harness.app.flowSteps = [passedStep(0, "tap"), passedStep(1, "expect")];
    // Keep it running so status can be observed before finishing.
    harness.app.flowPollsUntilDone = 0;
    const started = jsonOf<{ runId: string }>(
      (await harness.client.callTool({ name: "flow_run", arguments: { name: "checkout", wait: false } })) as ToolResult,
    );

    const running = (await harness.client.callTool({
      name: "flow_status",
      arguments: { runId: started.runId },
    })) as ToolResult;
    expect(running.isError).toBeFalsy();
    const status = jsonOf<{ runId: string; status: string; currentStep: number; total: number }>(running);
    expect(status).toEqual({ runId: started.runId, status: "running", currentStep: 0, total: 2 });
    expect(textOf(running)).toContain("is running (step 0/2)");

    const cancelled = (await harness.client.callTool({
      name: "flow_cancel",
      arguments: { runId: started.runId },
    })) as ToolResult;
    expect(cancelled.isError).toBeFalsy();
    expect(textOf(cancelled)).toContain(`Flow ${started.runId} cancelled`);

    const result = jsonOf<FlowResultBody>(
      (await harness.client.callTool({ name: "flow_result", arguments: { runId: started.runId } })) as ToolResult,
    );
    expect(result.status).toBe("cancelled");
  });

  it("flow_status finishes on a poll and returns a terminal status", async () => {
    harness.app.flowSteps = [passedStep(0, "tap")];
    harness.app.flowPollsUntilDone = 1;
    const started = jsonOf<{ runId: string }>(
      (await harness.client.callTool({ name: "flow_run", arguments: { name: "checkout", wait: false } })) as ToolResult,
    );
    const status = jsonOf<{ status: string; currentStep: number; total: number }>(
      (await harness.client.callTool({ name: "flow_status", arguments: { runId: started.runId } })) as ToolResult,
    );
    expect(status).toEqual({ runId: started.runId, status: "passed", currentStep: 1, total: 1 });
  });

  it("flow_result only returns screenshots when explicitly requested", async () => {
    harness.app.flowOutcome = "failed";
    harness.app.flowSteps = [
      passedStep(0, "tap"),
      {
        index: 1,
        type: "expect",
        status: "failed",
        durationMs: 5,
        error: { code: "EXPECTATION_FAILED", message: "CartBadge text was '1'" },
        screenshot: "failed_1",
        logs: [7, 8],
      },
    ];
    harness.app.flowScreenshots = {
      failed_1: { $ref: "obj_9", $type: "Uint8List" },
      after_search: { $ref: "obj_10", $type: "Uint8List" },
    };

    const run = (await harness.client.callTool({
      name: "flow_run",
      arguments: { name: "checkout" },
    })) as ToolResult;
    expect(run.isError).toBeFalsy();
    expect(textOf(run)).toContain("Flow 'checkout' failed (1 failed step(s))");
    const defaultBody = jsonOf<FlowResultBody>(run);
    expect(defaultBody.screenshots).toBeUndefined();
    expect(defaultBody.steps[1]?.error).toBeDefined();

    const withShots = (await harness.client.callTool({
      name: "flow_result",
      arguments: { runId: defaultBody.runId, includeScreenshots: true },
    })) as ToolResult;
    const shotsBody = jsonOf<FlowResultBody>(withShots);
    expect(shotsBody.screenshots).toEqual(harness.app.flowScreenshots);
    expect(harness.app.callsTo("flows.result").at(-1)?.args).toEqual({
      runId: defaultBody.runId,
      includeScreenshots: true,
    });
  });

  it("flow_run passes includeScreenshots through to the result", async () => {
    harness.app.flowScreenshots = { after_search: { $ref: "obj_3", $type: "Uint8List" } };
    const run = (await harness.client.callTool({
      name: "flow_run",
      arguments: { name: "search", includeScreenshots: true },
    })) as ToolResult;
    expect(run.isError).toBeFalsy();
    expect(jsonOf<FlowResultBody>(run).screenshots).toEqual(harness.app.flowScreenshots);
    expect(harness.app.callsTo("flows.result").at(-1)?.args).toEqual({
      runId: jsonOf<FlowResultBody>(run).runId,
      includeScreenshots: true,
    });
  });

  it("flow_list returns the registered definitions", async () => {
    harness.app.flowDefinitions = [{ name: "checkout", steps: 7 }];
    const list = (await harness.client.callTool({ name: "flow_list", arguments: {} })) as ToolResult;
    expect(list.isError).toBeFalsy();
    expect(jsonOf<Array<{ name: string }>>(list)).toEqual([{ name: "checkout", steps: 7 }]);
  });
});
