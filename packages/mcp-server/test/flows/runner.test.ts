import { describe, expect, it } from "vitest";
import { FlowRunner } from "../../src/flows/runner.js";
import { BridgeError } from "../../src/util/errors.js";

interface Stub {
  calls: Array<{ op: string; args: Record<string, unknown> }>;
  bridge: {
    requireCapability(capability: string): Promise<void>;
    call(op: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
}

function stubBridge(handler: (op: string, args: Record<string, unknown>) => Record<string, unknown>): Stub {
  const calls: Stub["calls"] = [];
  return {
    calls,
    bridge: {
      async requireCapability() {
        return;
      },
      async call(op, args = {}) {
        calls.push({ op, args });
        return handler(op, args);
      },
    },
  };
}

describe("FlowRunner", () => {
  it("returns the result of a run that is already terminal without polling", async () => {
    const { bridge, calls } = stubBridge((op, args) =>
      op === "flows.status"
        ? { runId: args["runId"], status: "passed" }
        : { runId: args["runId"], name: "checkout", status: "passed", steps: [] },
    );
    const runner = new FlowRunner(bridge, 1);

    const result = await runner.waitFor("flow_7", { timeoutMs: 1000 });

    expect(result.status).toBe("passed");
    expect(result.runId).toBe("flow_7");
    expect(calls.map((c) => c.op)).toEqual(["flows.status", "flows.result"]);
    expect(calls[1]?.args).toEqual({ runId: "flow_7" });
  });

  it("polls while running and stops at the first terminal status", async () => {
    let polls = 0;
    const { bridge, calls } = stubBridge((op, args) => {
      if (op === "flows.status") {
        polls += 1;
        return { runId: args["runId"], status: polls < 3 ? "running" : "failed" };
      }
      return { runId: args["runId"], name: "checkout", status: "failed", steps: [] };
    });
    const runner = new FlowRunner(bridge, 1);

    const result = await runner.waitFor("flow_1", { timeoutMs: 5000 });

    expect(polls).toBe(3);
    expect(result.status).toBe("failed");
    expect(calls.filter((c) => c.op === "flows.result")).toHaveLength(1);
  });

  it("times out with TIMEOUT when the run never finishes", async () => {
    const { bridge } = stubBridge((op, args) => ({ runId: args["runId"], status: "running", steps: [] }));
    const runner = new FlowRunner(bridge, 1);

    await expect(runner.waitFor("flow_1", { timeoutMs: 10 })).rejects.toMatchObject({
      code: "TIMEOUT",
      details: { runId: "flow_1" },
    });
    await expect(runner.waitFor("flow_1", { timeoutMs: 10 })).rejects.toBeInstanceOf(BridgeError);
  });

  it("start returns the run id and rejects a run without one", async () => {
    const ok = stubBridge(() => ({ runId: "flow_9", status: "running" }));
    await expect(new FlowRunner(ok.bridge).start("checkout", { qty: 1 }, "e2e")).resolves.toEqual({
      runId: "flow_9",
      status: "running",
    });
    expect(ok.calls[0]?.args).toEqual({ name: "checkout", params: { qty: 1 }, group: "e2e" });

    const broken = stubBridge(() => ({}));
    await expect(new FlowRunner(broken.bridge).start("checkout")).rejects.toBeInstanceOf(BridgeError);
  });

  it("only asks for screenshots when includeScreenshots is set", async () => {
    const { bridge, calls } = stubBridge((op, args) => ({
      runId: args["runId"],
      name: "checkout",
      status: "passed",
      steps: [],
    }));
    const runner = new FlowRunner(bridge);

    await runner.result("flow_3");
    await runner.result("flow_3", true);

    expect(calls[0]?.args).toEqual({ runId: "flow_3" });
    expect(calls[1]?.args).toEqual({ runId: "flow_3", includeScreenshots: true });
  });

  it("run returns the result directly when the bridge reports a terminal status", async () => {
    const { bridge, calls } = stubBridge((op, args) => {
      if (op === "flows.run") return { runId: "flow_4", status: "passed" };
      return { runId: args["runId"], name: "checkout", status: "passed", steps: [] };
    });
    const runner = new FlowRunner(bridge);

    const result = await runner.run("checkout", undefined, undefined, 5000);

    expect(result.runId).toBe("flow_4");
    expect(calls.map((c) => c.op)).toEqual(["flows.run", "flows.result"]);
  });
});
