import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../../src/config.js";
import { Redactor } from "../../src/security/redactor.js";
import { SessionManager } from "../../src/session/manager.js";
import type { FlutterSession } from "../../src/session/session.js";
import { createServer } from "../../src/tools/index.js";
import { FakeVmService } from "../helpers/fake_vm.js";
import { bridgeVmHandler, FakeBridgeApp } from "../helpers/fake_bridge.js";

interface ToolContent {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

function textOf(result: ToolResult): string {
  return result.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
}

interface Harness {
  client: Client;
  manager: SessionManager;
  app: FakeBridgeApp;
  fake: FakeVmService;
  session: FlutterSession;
  redactor: Redactor;
  dispose: () => Promise<void>;
}

async function startHarness(app: FakeBridgeApp): Promise<Harness> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-bridge-"));
  const fake = new FakeVmService(bridgeVmHandler(app));
  const wsUri = await fake.start();
  const config = loadConfig({
    APP_DIR: tmpDir,
    BRIDGE_RESOURCE_DIR: path.join(tmpDir, "resources"),
  });
  const redactor = new Redactor(config.redactPatterns);
  const manager = new SessionManager(config, redactor);
  const server = createServer(manager, config);
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "bridge-tools-test", version: "0.0.1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const attached = (await client.callTool({
    name: "session_attach",
    arguments: { vmServiceUri: wsUri },
  })) as ToolResult;
  expect(attached.isError).toBeFalsy();
  const session = manager.list()[0];
  expect(session).toBeDefined();
  return {
    client,
    manager,
    app,
    fake,
    session: session!,
    redactor,
    dispose: async () => {
      await manager.disposeAll();
      await fake.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function extensionEvent(data: Record<string, unknown>): Record<string, unknown> {
  return { streamId: "Extension", event: { extensionKind: "ext.flutter.bridge.event", extensionData: data } };
}

describe("app logs reach logs_tail", () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await startHarness(
      new FakeBridgeApp({
        logs: [
          { level: "info", tag: "app", message: "app booted" },
          { level: "warn", tag: "auth", message: "token expiring" },
        ],
      }),
    );
    await harness.session.syncAppLogs();
  }, 30000);

  afterAll(async () => {
    await harness.dispose();
  });

  it("subscribes once and seeds the app buffer into logs_tail", async () => {
    expect(harness.app.callsTo("logs.watch")).toHaveLength(1);
    expect(harness.app.logWatching).toBe(true);

    await harness.session.syncAppLogs();
    expect(harness.app.callsTo("logs.watch")).toHaveLength(1);

    const tail = (await harness.client.callTool({ name: "logs_tail", arguments: {} })) as ToolResult;
    expect(tail.isError).toBeFalsy();
    const text = textOf(tail);
    expect(text).toContain("app booted");
    expect(text).toContain("token expiring");

    const entries = harness.session.logs.query({}).entries;
    expect(entries.find((e) => e.message === "app booted")?.tag).toBe("app");
    expect(entries.find((e) => e.message === "token expiring")?.level).toBe("warn");
  });

  it("appends pushed logs without duplicating seeded entries", async () => {
    const pushed = harness.app.seedLog({ level: "error", tag: "checkout", message: "payment failed" });
    harness.fake.pushEvent(
      "streamNotify",
      extensionEvent({
        type: "log",
        seq: pushed.seq,
        ts: pushed.ts,
        payload: pushed,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    const entries = harness.session.logs.query({}).entries;
    expect(entries.filter((e) => e.message === "payment failed")).toHaveLength(1);

    // A reconnect-style re-seed must not duplicate the entries already kept.
    await harness.session.syncAppLogs();
    const afterResync = harness.session.logs.query({}).entries;
    expect(afterResync.filter((e) => e.message === "payment failed")).toHaveLength(1);
    expect(afterResync.filter((e) => e.message === "app booted")).toHaveLength(1);

    // Replaying an event the server already ingested is also deduplicated.
    harness.fake.pushEvent(
      "streamNotify",
      extensionEvent({ type: "log", seq: pushed.seq, ts: pushed.ts, payload: pushed }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(harness.session.logs.query({}).entries.filter((e) => e.message === "payment failed")).toHaveLength(1);
  });

  it("re-seeds and re-subscribes after the app restarts", async () => {
    harness.app.restart();
    harness.app.seedLog({ level: "info", tag: "app", message: "after restart" });
    await harness.session.syncAppLogs();

    const messages = harness.session.logs.query({}).entries.map((e) => e.message);
    expect(messages).toContain("after restart");
    expect(harness.app.callsTo("logs.watch")).toHaveLength(2);
    expect(harness.app.logWatching).toBe(true);
  });

  it("clears the server store and the app buffer", async () => {
    const result = (await harness.client.callTool({ name: "logs_clear", arguments: {} })) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("Cleared");
    expect(textOf(result)).toContain("in the app");
    expect(harness.app.callsTo("logs.clearLogs")).toHaveLength(1);
    expect(harness.session.logs.size()).toBe(0);
    expect(harness.app.logs).toHaveLength(0);
  });
});

describe("bridge_events", () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await startHarness(new FakeBridgeApp());
  }, 30000);

  afterAll(async () => {
    await harness.dispose();
  });

  beforeEach(() => {
    harness.app.ops.length = 0;
  });

  it("buffers push events with a server-side cursor", async () => {
    harness.fake.pushEvent(
      "streamNotify",
      extensionEvent({ type: "state", seq: 1, payload: { path: "cart.items", value: [1] } }),
    );
    harness.fake.pushEvent(
      "streamNotify",
      extensionEvent({ type: "flow", seq: 2, payload: { runId: "flow_1", status: "passed" } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    const first = (await harness.client.callTool({ name: "bridge_events", arguments: {} })) as ToolResult;
    expect(first.isError).toBeFalsy();
    const body = JSON.parse(textOf(first).split("\n\n").slice(1).join("\n\n")) as {
      events: Array<{ seq: number; type: string; payload: unknown }>;
      nextSeq: number;
    };
    expect(body.events.map((e) => e.type)).toEqual(["state", "flow"]);
    expect(body.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(body.nextSeq).toBe(2);

    harness.fake.pushEvent(
      "streamNotify",
      extensionEvent({ type: "frame", seq: 3, payload: { totalMs: 20 } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    const page = (await harness.client.callTool({
      name: "bridge_events",
      arguments: { sinceSeq: body.nextSeq },
    })) as ToolResult;
    const pageBody = JSON.parse(textOf(page).split("\n\n").slice(1).join("\n\n")) as {
      events: Array<{ seq: number; type: string }>;
      nextSeq: number;
    };
    expect(pageBody.events.map((e) => e.type)).toEqual(["frame"]);
    expect(pageBody.nextSeq).toBe(3);
  });

  it("filters by type", async () => {
    const result = (await harness.client.callTool({
      name: "bridge_events",
      arguments: { types: ["flow"] },
    })) as ToolResult;
    const body = JSON.parse(textOf(result).split("\n\n").slice(1).join("\n\n")) as {
      events: Array<{ type: string }>;
    };
    expect(body.events.map((e) => e.type)).toEqual(["flow"]);
  });
});

describe("new bridge tools", () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await startHarness(new FakeBridgeApp());
  }, 30000);

  afterAll(async () => {
    await harness.dispose();
  });

  beforeEach(() => {
    harness.app.ops.length = 0;
  });

  it("state_watch and state_unwatch call the matching ops", async () => {
    const watch = (await harness.client.callTool({
      name: "state_watch",
      arguments: { path: "cart.items" },
    })) as ToolResult;
    expect(watch.isError).toBeFalsy();
    expect(harness.app.callsTo("state.watch").at(-1)?.args).toEqual({ path: "cart.items" });

    const unwatch = (await harness.client.callTool({
      name: "state_unwatch",
      arguments: { path: "cart.items" },
    })) as ToolResult;
    expect(unwatch.isError).toBeFalsy();
    expect(harness.app.callsTo("state.unwatch").at(-1)?.args).toEqual({ path: "cart.items" });
  });

  it("net_watch toggles watch/unwatch and net_clear calls clear", async () => {
    await harness.client.callTool({ name: "net_watch", arguments: { enabled: true } });
    expect(harness.app.callsTo("net.watch")).toHaveLength(1);

    await harness.client.callTool({ name: "net_watch", arguments: { enabled: false } });
    expect(harness.app.callsTo("net.unwatch")).toHaveLength(1);

    const cleared = (await harness.client.callTool({ name: "net_clear", arguments: {} })) as ToolResult;
    expect(cleared.isError).toBeFalsy();
    expect(harness.app.callsTo("net.clear")).toHaveLength(1);
    expect(textOf(cleared)).toContain("Cleared 3 request(s)");
  });

  it("frames_watch toggles watch/unwatch", async () => {
    await harness.client.callTool({ name: "frames_watch", arguments: { enabled: true } });
    expect(harness.app.callsTo("frames.watch")).toHaveLength(1);

    await harness.client.callTool({ name: "frames_watch", arguments: { enabled: false } });
    expect(harness.app.callsTo("frames.unwatch")).toHaveLength(1);
  });

  it("objects_dispose sends ids and group", async () => {
    const result = (await harness.client.callTool({
      name: "objects_dispose",
      arguments: { ids: ["obj_1", "obj_2"], group: "flow_1" },
    })) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(harness.app.callsTo("objects.dispose").at(-1)?.args).toEqual({ ids: ["obj_1", "obj_2"], group: "flow_1" });
    expect(textOf(result)).toContain("Disposed 2 object(s)");
  });

  it("bridge_set_config forwards the payload and extends the server redactor", async () => {
    const result = (await harness.client.callTool({
      name: "bridge_set_config",
      arguments: { redact: ["secret=\\w+"], logBuffer: 2000, maxScreenshotPixels: 1000000 },
    })) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(harness.app.callsTo("core.setConfig").at(-1)?.args).toEqual({
      redact: ["secret=\\w+"],
      logBuffer: 2000,
      maxScreenshotPixels: 1000000,
    });

    expect(harness.redactor.redactText("secret=abc")).toBe("<redacted>");
    // Built-in rules are additive and stay active.
    expect(harness.redactor.redactText("Authorization: Bearer abc.def")).toContain("<redacted>");
  });

  it("rejects an invalid redact pattern without calling the bridge", async () => {
    const result = (await harness.client.callTool({
      name: "bridge_set_config",
      arguments: { redact: ["(unclosed"] },
    })) as ToolResult;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("BAD_REQUEST");
    expect(harness.app.callsTo("core.setConfig")).toHaveLength(0);
  });

  it("ui_lifecycle returns the bridge payload untouched", async () => {
    const result = (await harness.client.callTool({ name: "ui_lifecycle", arguments: {} })) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(harness.app.callsTo("ui.lifecycle")).toHaveLength(1);
    const text = textOf(result);
    expect(text).toContain('"state": "resumed"');
    expect(text).toContain('"locale": "en_US"');
    expect(text).toContain('"themeMode": "light"');
    expect(text).toContain('"brightness": "light"');
  });

  it("bridge_screen_capture passes rect to screen.captureRegion", async () => {
    const rect = { left: 10, top: 20, width: 30, height: 40 };
    const result = (await harness.client.callTool({
      name: "bridge_screen_capture",
      arguments: { rect, maxPixelRatio: 2 },
    })) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(harness.app.callsTo("screen.captureRegion").at(-1)?.args).toEqual({ rect, maxPixelRatio: 2 });
    expect(harness.app.callsTo("screen.capture")).toHaveLength(0);
    expect(result.content.some((c) => c.type === "image" && c.data && c.mimeType === "image/png")).toBe(true);
  });

  it("bridge_screen_capture still supports a widget target and rejects target+rect", async () => {
    const byTarget = (await harness.client.callTool({
      name: "bridge_screen_capture",
      arguments: { target: "inspector-1", margin: 4 },
    })) as ToolResult;
    expect(byTarget.isError).toBeFalsy();
    expect(harness.app.callsTo("screen.capture").at(-1)?.args).toEqual({ target: "inspector-1", margin: 4 });

    const conflict = (await harness.client.callTool({
      name: "bridge_screen_capture",
      arguments: { target: "inspector-1", rect: { left: 0, top: 0, width: 1, height: 1 } },
    })) as ToolResult;
    expect(conflict.isError).toBe(true);
    expect(textOf(conflict)).toContain("BAD_REQUEST");
  });
});
