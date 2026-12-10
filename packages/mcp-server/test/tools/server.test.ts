import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { loadConfig } from "../../src/config.js";
import { LogStore } from "../../src/logs/store.js";
import { ResourceStore } from "../../src/resources/store.js";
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

describe("MCP server tools over a fake VM service", () => {
  let fake: FakeVmService;
  let client: Client;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-mcp-"));
    fake = new FakeVmService(
      baseVmHandler({
        getVersion: () => ({ type: "Version", major: 4, minor: 0 }),
        getProcessMemoryUsage: () => ({ type: "ProcessMemoryUsage", rss: 1000 }),
        getMemoryUsage: () => ({ type: "MemoryUsage", heapUsage: 10, heapCapacity: 20, externalUsage: 0 }),
        "ext.flutter.bridge.core.ping": () => ({
          result: JSON.stringify({
            v: 1,
            ok: true,
            data: { protocol: "1.0.0", bridge: "0.1.0", capabilities: ["logs", "ui"], limits: {} },
          }),
        }),
        "ext.flutter.bridge.ui.tap": (params) => ({
          result: JSON.stringify({ v: 1, ok: true, data: { tapped: JSON.parse(String(params["payload"])).args.target, rect: { x: 1, y: 2, width: 10, height: 10 } } }),
        }),
        "ext.flutter.inspector.getRootWidgetSummaryTree": () => ({
          result: JSON.stringify({ description: "root", children: [{ id: "inspector-1", description: "Text('hi')", children: [] }] }),
        }),
        "ext.flutter.inspector.getProperties": () => ({
          result: JSON.stringify([{ name: "size", description: "Size(100, 50)" }]),
        }),
        "ext.flutter.debugDumpApp": () => ({ result: "Widget tree dump" }),
      }),
    );
    const wsUri = await fake.start();
    const config = loadConfig({
      APP_DIR: tmpDir,
      BRIDGE_RESOURCE_DIR: path.join(tmpDir, "resources"),
      BRIDGE_ALLOW_STATE_WRITE: "true",
    });
    const manager = new SessionManager(
      config,
      new LogStore(config.logBufferSize),
      new ResourceStore(config.resourceDir),
      new Redactor(config.redactPatterns),
    );
    const server = createServer(manager, config);
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const attached = (await client.callTool({
      name: "session_attach",
      arguments: { vmServiceUri: wsUri },
    })) as ToolText;
    expect(attached.isError, undefined);
    expect(textOf(attached)).toContain("Attached");
  }, 30000);

  afterAll(async () => {
    await fake.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("lists every tool family", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([
      "session_launch", "session_attach", "session_hot_reload", "logs_tail", "vm_info",
      "inspect_widget_tree", "inspect_screenshot", "debug_eval", "ui_tap", "state_get",
      "action_run", "flow_run", "perf_capture_timeline", "mem_retaining_path",
      "io_http_profile", "toolchain_analyze", "bridge_status",
    ]));
    expect(names.length).toBeGreaterThanOrEqual(50);
  });

  it("answers session_status with isolates and bridge capabilities", async () => {
    const result = (await client.callTool({ name: "session_status", arguments: {} })) as ToolText;
    const text = textOf(result);
    expect(text).toContain("Connected");
    expect(text).toContain("protocol 1.0.0");
  });

  it("reads the widget tree through the inspector extension", async () => {
    const result = (await client.callTool({ name: "inspect_widget_tree", arguments: {} })) as ToolText;
    expect(textOf(result)).toContain("Widget tree");
    expect(textOf(result)).toContain("Text('hi')");
  });

  it("reads widget properties", async () => {
    const result = (await client.callTool({ name: "inspect_properties", arguments: { id: "inspector-1" } })) as ToolText;
    expect(textOf(result)).toContain("Size(100, 50)");
  });

  it("dumps the widget tree via the framework extension", async () => {
    const result = (await client.callTool({ name: "inspect_dump", arguments: { tree: "widget" } })) as ToolText;
    expect(textOf(result)).toContain("Widget tree dump");
  });

  it("taps through the bridge", async () => {
    const result = (await client.callTool({
      name: "ui_tap",
      arguments: { target: { by: "text", value: "Go" } },
    })) as ToolText;
    expect(textOf(result)).toContain("Tapped");
    const sent = fake.calls.find((c) => c.method === "ext.flutter.bridge.ui.tap");
    expect(sent).toBeDefined();
  });

  it("reports VM memory and info", async () => {
    const info = (await client.callTool({ name: "vm_info", arguments: {} })) as ToolText;
    expect(textOf(info)).toContain("VM info");
    const mem = (await client.callTool({ name: "vm_memory", arguments: {} })) as ToolText;
    expect(textOf(mem)).toContain("heapUsage");
  });

  it("refuses eval unless explicitly enabled", async () => {
    const result = (await client.callTool({ name: "debug_eval", arguments: { expression: "1+1" } })) as ToolText;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("BRIDGE_ALLOW_EVAL");
  });

  it("tails logs with a cursor", async () => {
    const result = (await client.callTool({ name: "logs_tail", arguments: {} })) as ToolText;
    expect(textOf(result)).toMatch(/nextSeq/);
  });
});
