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

describe("debug_instances class resolution without evaluate", () => {
  let fake: FakeVmService;
  let manager: SessionManager;
  let client: Client;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-debug-"));
    fake = new FakeVmService(
      baseVmHandler({
        getClassList: () => ({
          classes: [
            { type: "@Class", id: "classes/user", name: "CartModel", library: { uri: "package:demo/cart.dart" } },
            { type: "@Class", id: "classes/core", name: "CartModel", library: { uri: "dart:core" } },
            { type: "@Class", id: "classes/item", name: "CartItem", library: { uri: "package:demo/cart.dart" } },
          ],
        }),
        getInstances: (params) => ({ instances: [{ type: "@Instance", id: "objects/1" }], objectId: params["objectId"] }),
        evaluate: () => {
          throw new Error("evaluate must never be called for class resolution");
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
    client = new Client({ name: "debug-test", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const attached = (await client.callTool({ name: "session_attach", arguments: { vmServiceUri: wsUri } })) as ToolText;
    expect(attached.isError).toBeFalsy();
  }, 30000);

  afterAll(async () => {
    await manager.disposeAll();
    await fake.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("resolves the user class through getClassList and prefers it over dart:core", async () => {
    const result = (await client.callTool({
      name: "debug_instances",
      arguments: { className: "CartModel", limit: 5 },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("objects/1");

    const instances = fake.calls.find((c) => c.method === "getInstances");
    expect(instances?.params).toMatchObject({ isolateId: "isolates/1", objectId: "classes/user", limit: 5 });
    expect(fake.calls.some((c) => c.method === "evaluate")).toBe(false);
  });

  it("returns NOT_FOUND with the closest class names and never evaluates", async () => {
    const result = (await client.callTool({
      name: "debug_instances",
      arguments: { className: "CartModle" },
    })) as ToolText;
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain("NOT_FOUND");
    expect(text).toContain("closest candidates");
    expect(text).toContain("CartModel");
    expect(fake.calls.some((c) => c.method === "evaluate")).toBe(false);
  });
});
