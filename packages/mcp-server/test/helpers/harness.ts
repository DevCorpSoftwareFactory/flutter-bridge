import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../../src/config.js";
import { Redactor } from "../../src/security/redactor.js";
import { SessionManager } from "../../src/session/manager.js";
import type { FlutterSession } from "../../src/session/session.js";
import { createServer } from "../../src/tools/index.js";
import { FakeVmService } from "./fake_vm.js";
import { bridgeVmHandler, FakeBridgeApp } from "./fake_bridge.js";

export interface ToolContent {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

export function textOf(result: ToolResult): string {
  return result.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
}

/** The structured JSON payload every bridge tool appends after its summary. */
export function jsonOf<T>(result: ToolResult): T {
  return JSON.parse(textOf(result).split("\n\n").slice(1).join("\n\n")) as T;
}

export interface Harness {
  client: Client;
  manager: SessionManager;
  app: FakeBridgeApp;
  fake: FakeVmService;
  session: FlutterSession;
  redactor: Redactor;
  dispose: () => Promise<void>;
}

/**
 * Boots an MCP server over an in-memory transport, backed by a fake VM service
 * and the in-memory bridge app, then attaches the session.
 */
export async function startHarness(app: FakeBridgeApp, env: Record<string, string> = {}): Promise<Harness> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-bridge-"));
  const fake = new FakeVmService(bridgeVmHandler(app));
  const wsUri = await fake.start();
  const config = loadConfig({
    APP_DIR: tmpDir,
    BRIDGE_RESOURCE_DIR: path.join(tmpDir, "resources"),
    ...env,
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
