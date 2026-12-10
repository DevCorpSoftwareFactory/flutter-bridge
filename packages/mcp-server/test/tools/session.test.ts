import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig, type Config } from "../../src/config.js";
import { Redactor } from "../../src/security/redactor.js";
import { SessionManager } from "../../src/session/manager.js";
import { createServer } from "../../src/tools/index.js";
import { baseVmHandler, FakeVmService } from "../helpers/fake_vm.js";
import { FakeFlutterBin } from "../helpers/fake_flutter.js";
import { bridgeVmHandler, FakeBridgeApp } from "../helpers/fake_bridge.js";

interface ToolText {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

function textOf(result: ToolText): string {
  return result.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
}

async function connectClient(config: Config): Promise<{ client: Client; manager: SessionManager }> {
  const manager = new SessionManager(config, new Redactor(config.redactPatterns));
  const server = createServer(manager, config);
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "session-test", version: "0.0.1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, manager };
}

describe("session_devices one-shot discovery", () => {
  let tmpDir: string;
  let manager: SessionManager | undefined;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-devices-"));
  });

  afterAll(async () => {
    await manager?.disposeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("lists devices without a running flutter process", async () => {
    const bin = await new FakeFlutterBin().create();
    const config = loadConfig({ FLUTTER_BIN: bin, APP_DIR: tmpDir, BRIDGE_RESOURCE_DIR: path.join(tmpDir, "res") });
    const connected = await connectClient(config);
    manager = connected.manager;
    const result = (await connected.client.callTool({ name: "session_devices", arguments: {} })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('"id": "windows"');
    expect(textOf(result)).toContain('"id": "chrome"');
  });
});

describe("session_launch failure cleanup", () => {
  let tmpDir: string;
  let manager: SessionManager | undefined;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-launch-fail-"));
  });

  afterAll(async () => {
    await manager?.disposeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("removes the session when launch fails", async () => {
    const bin = await new FakeFlutterBin().create({ failRun: true });
    const config = loadConfig({
      FLUTTER_BIN: bin,
      APP_DIR: tmpDir,
      BRIDGE_RESOURCE_DIR: path.join(tmpDir, "res"),
      BRIDGE_LAUNCH_TIMEOUT_MS: "5000",
    });
    const connected = await connectClient(config);
    manager = connected.manager;
    const launched = (await connected.client.callTool({ name: "session_launch", arguments: {} })) as ToolText;
    expect(launched.isError).toBe(true);
    expect(manager!.list()).toHaveLength(0);
    const list = (await connected.client.callTool({ name: "session_list", arguments: {} })) as ToolText;
    expect(textOf(list)).toContain("[]");
  }, 30000);

  it("removes the session when attach fails", async () => {
    const config = loadConfig({
      APP_DIR: tmpDir,
      BRIDGE_RESOURCE_DIR: path.join(tmpDir, "res"),
      VM_SERVICE_URI: "ws://127.0.0.1:1/token=/ws",
    });
    const connected = await connectClient(config);
    manager = connected.manager;
    const attached = (await connected.client.callTool({ name: "session_attach", arguments: {} })) as ToolText;
    expect(attached.isError).toBe(true);
    expect(manager!.list()).toHaveLength(0);
  }, 15000);
});

describe("per-session logs and resources", () => {
  let tmpDir: string;
  let fake: FakeVmService;
  let manager: SessionManager;
  let client: Client;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-isolation-"));
    fake = new FakeVmService(baseVmHandler());
    const wsUri = await fake.start();
    const config = loadConfig({
      APP_DIR: tmpDir,
      BRIDGE_RESOURCE_DIR: path.join(tmpDir, "res"),
    });
    const connected = await connectClient(config);
    manager = connected.manager;
    client = connected.client;
    for (let i = 0; i < 2; i++) {
      const attached = (await client.callTool({ name: "session_attach", arguments: { vmServiceUri: wsUri } })) as ToolText;
      expect(attached.isError).toBeFalsy();
    }
  }, 30000);

  afterAll(async () => {
    await manager.disposeAll();
    await fake.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reports the HTTP VM service URI in session_status", async () => {
    const first = manager.list()[0]!;
    const result = (await client.callTool({
      name: "session_status",
      arguments: { sessionId: first.id },
    })) as ToolText;
    const text = textOf(result);
    expect(text).toContain('"vmServiceUri": "http://');
    expect(text).not.toContain('"vmServiceUri": "ws://');
    expect(text).toContain('"wsServiceUri": "ws://');
    expect(text).toContain('"appDir":');
  });

  it("keeps logs and resource directories per session", async () => {
    const [first, second] = manager.list();
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first!.resources.dirPath()).not.toBe(second!.resources.dirPath());

    fake.pushEvent("streamNotify", {
      streamId: "Logging",
      event: { kind: "Logging", logRecord: { loggerName: "app", level: "info", message: "stream-log" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    first!.logs.add({ level: "info", tag: "test", message: "only-session-one" });

    const firstTail = (await client.callTool({
      name: "logs_tail",
      arguments: { sessionId: first!.id, regex: "only-session-one" },
    })) as ToolText;
    expect(textOf(firstTail)).toContain("only-session-one");

    const secondTail = (await client.callTool({
      name: "logs_tail",
      arguments: { sessionId: second!.id, regex: "only-session-one" },
    })) as ToolText;
    expect(textOf(secondTail)).toContain("0 log entries");

    const cleared = (await client.callTool({
      name: "logs_clear",
      arguments: { sessionId: first!.id },
    })) as ToolText;
    expect(textOf(cleared)).toContain("Cleared");
    expect(textOf(cleared)).toContain("app buffer not cleared");
    expect(first!.logs.query({ level: "warn", tags: ["logs"] }).entries).toHaveLength(1);
    expect(first!.logs.query({}).entries.map((e) => e.message)).not.toContain("only-session-one");
    expect(second!.logs.size()).toBeGreaterThan(0);
    expect(second!.logs.query({}).entries.map((e) => e.message)).toContain("stream-log");
  });
});

describe("logs_clear app-side failure", () => {
  let tmpDir: string;
  let fake: FakeVmService | undefined;
  let manager: SessionManager | undefined;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-logs-clear-"));
  });

  afterAll(async () => {
    await manager?.disposeAll();
    await fake?.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns a warning and logs it when the app cannot clear its buffer", async () => {
    const app = new FakeBridgeApp();
    const base = bridgeVmHandler(app);
    fake = new FakeVmService((method, params) => {
      if (method === "ext.flutter.bridge.logs.clearLogs") throw new Error("app log buffer unavailable");
      return base(method, params);
    });
    const wsUri = await fake.start();
    const config = loadConfig({ APP_DIR: tmpDir, BRIDGE_RESOURCE_DIR: path.join(tmpDir, "res") });
    const connected = await connectClient(config);
    manager = connected.manager;

    const attached = (await connected.client.callTool({
      name: "session_attach",
      arguments: { vmServiceUri: wsUri },
    })) as ToolText;
    expect(attached.isError).toBeFalsy();
    const session = manager.list()[0]!;
    session.logs.add({ level: "info", tag: "app", message: "before-clear" });

    const cleared = (await connected.client.callTool({
      name: "logs_clear",
      arguments: { sessionId: session.id },
    })) as ToolText;

    const text = textOf(cleared);
    expect(text).toContain('"warnings"');
    expect(text).toContain("app buffer not cleared");
    expect(text).toContain("app log buffer unavailable");
    const warnings = session.logs.query({ level: "warn", tags: ["logs"] }).entries;
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain("app log buffer unavailable");
    expect(session.logs.query({}).entries.map((e) => e.message)).not.toContain("before-clear");
  }, 30000);
});
