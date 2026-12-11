import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../../src/config.js";
import { Redactor } from "../../src/security/redactor.js";
import { SessionManager } from "../../src/session/manager.js";
import { createServer } from "../../src/tools/index.js";
import { baseVmHandler, FakeVmService } from "../helpers/fake_vm.js";

interface ToolText {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

function textOf(result: ToolText): string {
  return result.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
}

function jsonOf<T>(result: ToolText): T {
  return JSON.parse(textOf(result).split("\n\n").slice(1).join("\n\n")) as T;
}

describe("allocation tracing tools", () => {
  let fake: FakeVmService;
  let manager: SessionManager;
  let client: Client;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-memory-tools-"));
    fake = new FakeVmService(
      baseVmHandler({
        getAllocationTraces: (params) => {
          if (params["classId"] === "classes/missing") {
            throw new Error("class 'classes/missing' not found");
          }
          return {
            type: "CpuSamples",
            samplePeriod: 1000,
            maxStackDepth: 8,
            sampleCount: 2,
            samples: [
              { tid: 1, timestamp: 1700000000, stack: [0, 1] },
              { tid: 1, timestamp: 1700001000, stack: [2] },
            ],
            timeOriginMicros: params["timeOriginMicros"] ?? 0,
            timeExtentMicros: params["timeExtentMicros"] ?? 10000,
          };
        },
        setTraceClassAllocation: (params) => {
          if (typeof params["classId"] !== "string" || typeof params["enable"] !== "boolean") {
            throw new Error("setTraceClassAllocation requires classId and enable");
          }
          return { type: "Success" };
        },
      }),
    );
    const wsUri = await fake.start();
    const config = loadConfig({ APP_DIR: tmpDir, BRIDGE_RESOURCE_DIR: path.join(tmpDir, "resources") });
    manager = new SessionManager(config, new Redactor(config.redactPatterns));
    const server = createServer(manager, config);
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "memory-tools-test", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const attached = (await client.callTool({ name: "session_attach", arguments: { vmServiceUri: wsUri } })) as ToolText;
    expect(attached.isError).toBeFalsy();
  }, 30000);

  afterAll(async () => {
    await manager.disposeAll();
    await fake.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("mem_allocation_traces calls getAllocationTraces with the optional window and class", async () => {
    const result = (await client.callTool({
      name: "mem_allocation_traces",
      arguments: { classId: "classes/cart", timeOriginMicros: 1700000000, timeExtentMicros: 5000 },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(jsonOf<{ type: string; sampleCount: number }>(result)).toMatchObject({ type: "CpuSamples", sampleCount: 2 });
    const call = fake.calls.find((c) => c.method === "getAllocationTraces");
    expect(call?.params).toEqual({
      isolateId: "isolates/1",
      classId: "classes/cart",
      timeOriginMicros: 1700000000,
      timeExtentMicros: 5000,
    });
  });

  it("mem_allocation_traces omits optional parameters when absent", async () => {
    const result = (await client.callTool({ name: "mem_allocation_traces", arguments: {} })) as ToolText;
    expect(result.isError).toBeFalsy();
    const calls = fake.calls.filter((c) => c.method === "getAllocationTraces");
    expect(calls.at(-1)?.params).toEqual({ isolateId: "isolates/1" });
  });

  it("mem_allocation_traces surfaces a VM failure", async () => {
    const result = (await client.callTool({
      name: "mem_allocation_traces",
      arguments: { classId: "classes/missing" },
    })) as ToolText;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("not found");
  });

  it("mem_trace_class_allocations calls setTraceClassAllocation with classId and enable", async () => {
    const result = (await client.callTool({
      name: "mem_trace_class_allocations",
      arguments: { classId: "classes/cart", enable: true },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    const call = fake.calls.find((c) => c.method === "setTraceClassAllocation");
    expect(call?.params).toEqual({ isolateId: "isolates/1", classId: "classes/cart", enable: true });
    expect(textOf(result)).toContain("enabled");
  });

  it("mem_trace_class_allocations disables tracing", async () => {
    const result = (await client.callTool({
      name: "mem_trace_class_allocations",
      arguments: { classId: "classes/cart", enable: false },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    const calls = fake.calls.filter((c) => c.method === "setTraceClassAllocation");
    expect(calls.at(-1)?.params).toEqual({ isolateId: "isolates/1", classId: "classes/cart", enable: false });
  });
});

describe("mem_instances_of full objects", () => {
  let fake: FakeVmService;
  let manager: SessionManager;
  let client: Client;
  let tmpDir: string;
  const instances = Array.from({ length: 25 }, (_, i) => ({ type: "@Instance", id: `objects/${i}`, class: { name: "CartModel" } }));

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-mem-instances-"));
    fake = new FakeVmService(
      baseVmHandler({
        getInstances: (params) => ({
          type: "InstanceSet",
          totalCount: instances.length,
          instances: instances.slice(0, Number(params["limit"] ?? 25)),
        }),
        getObject: (params) => {
          const objectId = String(params["objectId"]);
          if (objectId === "objects/3") throw new Error("id expired");
          return { type: "Instance", id: objectId, class: { name: "CartModel" }, fields: [] };
        },
      }),
    );
    const wsUri = await fake.start();
    const config = loadConfig({ APP_DIR: tmpDir, BRIDGE_RESOURCE_DIR: path.join(tmpDir, "resources") });
    manager = new SessionManager(config, new Redactor(config.redactPatterns));
    const server = createServer(manager, config);
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "mem-instances-test", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const attached = (await client.callTool({ name: "session_attach", arguments: { vmServiceUri: wsUri } })) as ToolText;
    expect(attached.isError).toBeFalsy();
  }, 30000);

  afterAll(async () => {
    await manager.disposeAll();
    await fake.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns only the instance set when full is absent", async () => {
    const result = (await client.callTool({ name: "mem_instances_of", arguments: { classId: "classes/cart" } })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(fake.calls.filter((c) => c.method === "getObject")).toHaveLength(0);
  });

  it("fetches up to 20 full objects and reports failures and truncation", async () => {
    const result = (await client.callTool({
      name: "mem_instances_of",
      arguments: { classId: "classes/cart", limit: 25, full: true },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    const data = jsonOf<{
      objects: Array<Record<string, unknown>>;
      fetched: number;
      cap: number;
      truncated?: boolean;
      failures?: Array<{ id: string; error: string }>;
    }>(result);
    expect(data.cap).toBe(20);
    expect(data.truncated).toBe(true);
    expect(data.fetched).toBe(19);
    expect(data.objects).toHaveLength(19);
    expect(data.failures?.[0]?.id).toBe("objects/3");
    expect(data.failures?.[0]?.error).toContain("id expired");
    expect(fake.calls.filter((c) => c.method === "getObject")).toHaveLength(20);
    expect(textOf(result)).toContain("1 failed");
  });
});
