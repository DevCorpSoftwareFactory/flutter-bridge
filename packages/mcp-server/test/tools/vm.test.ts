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

describe("VM stream and naming tools", () => {
  let fake: FakeVmService;
  let manager: SessionManager;
  let client: Client;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-vm-tools-"));
    fake = new FakeVmService(
      baseVmHandler({
        setVMName: (params) => {
          if (typeof params["name"] !== "string") throw new Error('missing required parameter "name"');
          return { type: "Success" };
        },
        setName: (params) => {
          if (typeof params["isolateId"] !== "string" || typeof params["name"] !== "string") {
            throw new Error('setName requires "isolateId" and "name"');
          }
          return { type: "Success" };
        },
      }),
    );
    const wsUri = await fake.start();
    const config = loadConfig({
      APP_DIR: tmpDir,
      BRIDGE_RESOURCE_DIR: path.join(tmpDir, "resources"),
    });
    manager = new SessionManager(config, new Redactor(config.redactPatterns));
    const server = createServer(manager, config);
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "vm-tools-test", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const attached = (await client.callTool({ name: "session_attach", arguments: { vmServiceUri: wsUri } })) as ToolText;
    expect(attached.isError).toBeFalsy();
  }, 30000);

  afterAll(async () => {
    await manager.disposeAll();
    await fake.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("subscribes to a stream with streamListen(streamId)", async () => {
    const result = (await client.callTool({
      name: "vm_streams",
      arguments: { stream: "Debug", action: "listen" },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(jsonOf<{ stream: string; action: string; subscribed: boolean }>(result)).toMatchObject({
      stream: "Debug",
      action: "listen",
      subscribed: true,
    });
    const call = fake.calls.find((c) => c.method === "streamListen" && c.params["streamId"] === "Debug");
    expect(call?.params).toEqual({ streamId: "Debug" });
  });

  it("unsubscribes with streamCancel(streamId)", async () => {
    const result = (await client.callTool({
      name: "vm_streams",
      arguments: { stream: "Debug", action: "cancel" },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    const call = fake.calls.find((c) => c.method === "streamCancel");
    expect(call?.params).toEqual({ streamId: "Debug" });
  });

  it("reports a failure when the VM rejects the stream", async () => {
    const failing = new FakeVmService(
      baseVmHandler({
        streamListen: (params) => {
          if (params["streamId"] === "Nope") throw new Error("unknown stream 'Nope'");
          return { type: "Success" };
        },
      }),
    );
    const wsUri = await failing.start();
    const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), "fb-vm-streams-"));
    const config = loadConfig({ APP_DIR: isolatedTmp, BRIDGE_RESOURCE_DIR: path.join(isolatedTmp, "resources") });
    const localManager = new SessionManager(config, new Redactor(config.redactPatterns));
    const server = createServer(localManager, config);
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    const localClient = new Client({ name: "vm-streams-error-test", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), localClient.connect(clientTransport)]);
    try {
      const attached = (await localClient.callTool({ name: "session_attach", arguments: { vmServiceUri: wsUri } })) as ToolText;
      expect(attached.isError).toBeFalsy();
      const result = (await localClient.callTool({
        name: "vm_streams",
        arguments: { stream: "Nope", action: "listen" },
      })) as ToolText;
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("unknown stream 'Nope'");
    } finally {
      await localManager.disposeAll();
      await failing.stop();
      fs.rmSync(isolatedTmp, { recursive: true, force: true });
    }
  });

  it("renames an isolate with setName(isolateId, name)", async () => {
    const result = (await client.callTool({
      name: "vm_set_name",
      arguments: { name: "checkout-flow", isolateId: "isolates/1" },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    const call = fake.calls.find((c) => c.method === "setName");
    expect(call?.params).toEqual({ isolateId: "isolates/1", name: "checkout-flow" });
  });

  it("renames the VM with setVMName(name) when no isolateId is given", async () => {
    const result = (await client.callTool({
      name: "vm_set_name",
      arguments: { name: "shop-app" },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    const call = fake.calls.find((c) => c.method === "setVMName");
    expect(call?.params).toEqual({ name: "shop-app" });
    expect(fake.calls.some((c) => c.method === "setName" && c.params["name"] === "shop-app")).toBe(false);
  });

  it("surfaces an RPC failure from setName as an error", async () => {
    const failing = new FakeVmService(
      baseVmHandler({
        setName: () => {
          throw new Error("isolate 'isolates/9' not found");
        },
      }),
    );
    const wsUri = await failing.start();
    const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), "fb-vm-name-"));
    const config = loadConfig({ APP_DIR: isolatedTmp, BRIDGE_RESOURCE_DIR: path.join(isolatedTmp, "resources") });
    const localManager = new SessionManager(config, new Redactor(config.redactPatterns));
    const server = createServer(localManager, config);
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    const localClient = new Client({ name: "vm-name-error-test", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), localClient.connect(clientTransport)]);
    try {
      const attached = (await localClient.callTool({ name: "session_attach", arguments: { vmServiceUri: wsUri } })) as ToolText;
      expect(attached.isError).toBeFalsy();
      const result = (await localClient.callTool({
        name: "vm_set_name",
        arguments: { name: "x", isolateId: "isolates/9" },
      })) as ToolText;
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("not found");
    } finally {
      await localManager.disposeAll();
      await failing.stop();
      fs.rmSync(isolatedTmp, { recursive: true, force: true });
    }
  });
});
