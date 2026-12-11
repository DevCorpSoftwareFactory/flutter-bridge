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

const TREE = {
  description: "MaterialApp",
  type: "MaterialApp",
  name: "MaterialApp",
  children: [
    {
      description: "Form-[<'checkoutForm'>]",
      type: "Form",
      name: "Form",
      children: [
        { description: "TextField-[<'emailField'>]", type: "TextField", name: "TextField", children: [] },
      ],
    },
    { description: "Text('welcome')", type: "Text", name: "Text", children: [] },
  ],
};

describe("inspector tools", () => {
  let fake: FakeVmService;
  let manager: SessionManager;
  let client: Client;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-inspect-tools-"));
    fake = new FakeVmService(
      baseVmHandler({
        "ext.flutter.inspector.getRootWidgetSummaryTree": () => ({ result: JSON.stringify(TREE) }),
        "ext.flutter.inspector.getChildren": (params) => ({
          result: JSON.stringify({
            type: "Row",
            description: "Row",
            children: [{ description: "child of " + String(params["arg"]), type: "Text", name: "Text" }],
          }),
        }),
        "ext.flutter.inspector.getChildrenSummaryTree": (params) => ({
          result: JSON.stringify({ description: "summary of " + String(params["arg"]) }),
        }),
        "ext.flutter.inspector.getChildrenDetailsSubtree": (params) => ({
          result: JSON.stringify({ description: "details of " + String(params["arg"]) }),
        }),
        "ext.flutter.debugPaint": () => ({ enabled: "true" }),
        "ext.flutter.debugAllowBanner": (params) => ({ enabled: String(params["enabled"] === "true") }),
        "ext.flutter.timeDilation": () => ({ timeDilation: "2.0" }),
        "ext.flutter.repaintRainbow": () => {
          throw new Error("method not found: ext.flutter.repaintRainbow");
        },
      }),
    );
    const wsUri = await fake.start();
    const config = loadConfig({ APP_DIR: tmpDir, BRIDGE_RESOURCE_DIR: path.join(tmpDir, "resources") });
    manager = new SessionManager(config, new Redactor(config.redactPatterns));
    const server = createServer(manager, config);
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "inspect-tools-test", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const attached = (await client.callTool({ name: "session_attach", arguments: { vmServiceUri: wsUri } })) as ToolText;
    expect(attached.isError).toBeFalsy();
  }, 30000);

  afterAll(async () => {
    await manager.disposeAll();
    await fake.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("inspect_widget_tree filters by widget key", async () => {
    const result = (await client.callTool({
      name: "inspect_widget_tree",
      arguments: { key: "emailField" },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("emailField");
    expect(textOf(result)).not.toContain("welcome");
  });

  it("inspect_children defaults to summary children", async () => {
    const result = (await client.callTool({
      name: "inspect_children",
      arguments: { id: "node-1" },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("summary of node-1");
    const call = fake.calls.find((c) => c.method === "ext.flutter.inspector.getChildrenSummaryTree");
    expect(call?.params).toMatchObject({ isolateId: "isolates/1", arg: "node-1" });
    expect(fake.calls.some((c) => c.method === "ext.flutter.inspector.getChildrenDetailsSubtree")).toBe(false);
    expect(fake.calls.some((c) => c.method === "ext.flutter.inspector.getChildren")).toBe(false);
  });

  it("inspect_children uses the summary variant when summary is set", async () => {
    const result = (await client.callTool({
      name: "inspect_children",
      arguments: { id: "node-2", summary: true },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("summary of node-2");
    const call = fake.calls
      .filter((c) => c.method === "ext.flutter.inspector.getChildrenSummaryTree")
      .find((c) => c.params["arg"] === "node-2");
    expect(call?.params).toMatchObject({ arg: "node-2" });
  });

  it("inspect_children uses the details variant when details is set", async () => {
    const result = (await client.callTool({
      name: "inspect_children",
      arguments: { id: "node-3", details: true },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("details of node-3");
    const call = fake.calls.find((c) => c.method === "ext.flutter.inspector.getChildrenDetailsSubtree");
    expect(call?.params).toMatchObject({ arg: "node-3" });
  });

  it("inspect_children rejects two modes in one call without an RPC", async () => {
    const before = fake.calls.length;
    const result = (await client.callTool({
      name: "inspect_children",
      arguments: { id: "node-4", summary: true, details: true },
    })) as ToolText;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("BAD_REQUEST");
    expect(fake.calls.length).toBe(before);
  });

  it("inspect_debug_flags reads a boolean flag with no enabled parameter", async () => {
    const result = (await client.callTool({
      name: "inspect_debug_flags",
      arguments: { flag: "paintSize" },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(jsonOf<{ value: string; extension: string }>(result)).toMatchObject({
      extension: "ext.flutter.debugPaint",
      value: "true",
    });
    const call = fake.calls.find((c) => c.method === "ext.flutter.debugPaint");
    expect(call?.params).toEqual({ isolateId: "isolates/1" });
  });

  it("inspect_debug_flags toggles a boolean flag with enabled", async () => {
    const result = (await client.callTool({
      name: "inspect_debug_flags",
      arguments: { flag: "debugBanner", enabled: false },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    const call = fake.calls.find((c) => c.method === "ext.flutter.debugAllowBanner");
    expect(call?.params).toEqual({ isolateId: "isolates/1", enabled: "false" });
  });

  it("inspect_debug_flags reads the numeric time dilation extension", async () => {
    const result = (await client.callTool({
      name: "inspect_debug_flags",
      arguments: { flag: "timeDilation" },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(jsonOf<{ value: string }>(result).value).toBe("2.0");
    const call = fake.calls.find((c) => c.method === "ext.flutter.timeDilation");
    expect(call?.params).toEqual({ isolateId: "isolates/1" });
  });

  it("inspect_debug_flags refuses to set numeric time dilation with a boolean", async () => {
    const before = fake.calls.filter((c) => c.method === "ext.flutter.timeDilation").length;
    const result = (await client.callTool({
      name: "inspect_debug_flags",
      arguments: { flag: "timeDilation", enabled: true },
    })) as ToolText;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("UNSUPPORTED");
    expect(fake.calls.filter((c) => c.method === "ext.flutter.timeDilation").length).toBe(before);
  });

  it("inspect_debug_flags reports an unregistered extension as UNSUPPORTED", async () => {
    const result = (await client.callTool({
      name: "inspect_debug_flags",
      arguments: { flag: "repaintRainbow" },
    })) as ToolText;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("UNSUPPORTED");
    expect(textOf(result)).toContain("ext.flutter.repaintRainbow");
  });

  it("inspect_debug_flags rejects a flag with no verified extension", async () => {
    const result = (await client.callTool({
      name: "inspect_debug_flags",
      arguments: { flag: "alignmentGrid" },
    })) as ToolText;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/validation|invalid|expected/i);
  });
});
