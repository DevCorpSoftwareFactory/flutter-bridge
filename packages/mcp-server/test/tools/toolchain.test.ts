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
import { FakeFlutterBin } from "../helpers/fake_flutter.js";

interface ToolText {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

function textOf(result: ToolText): string {
  return result.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
}

describe("toolchain tools resolve the session app directory", () => {
  let tmpDir: string;
  let sessionDir: string;
  let manager: SessionManager;
  let client: Client;
  let cwdFile: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-toolchain-"));
    sessionDir = path.join(tmpDir, "app");
    fs.mkdirSync(sessionDir, { recursive: true });
    cwdFile = path.join(tmpDir, "cwd.txt");
    const bin = await new FakeFlutterBin().create();
    const config = loadConfig({
      FLUTTER_BIN: bin,
      APP_DIR: tmpDir,
      BRIDGE_RESOURCE_DIR: path.join(tmpDir, "resources"),
    });
    manager = new SessionManager(config, new Redactor(config.redactPatterns));
    const server = createServer(manager, config);
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "toolchain-test", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    process.env.FAKE_FLUTTER_CWD = cwdFile;
  }, 30000);

  afterAll(async () => {
    delete process.env.FAKE_FLUTTER_CWD;
    await manager.disposeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const realpath = (value: string): string => {
    const resolved = path.resolve(value);
    return typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  };

  it("runs toolchain_analyze in the global APP_DIR without a sessionId", async () => {
    const result = (await client.callTool({ name: "toolchain_analyze", arguments: {} })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(realpath(fs.readFileSync(cwdFile, "utf8").trim())).toBe(realpath(tmpDir));
  });

  it("runs toolchain_analyze in the session app directory when sessionId is given", async () => {
    const session = manager.create({ appDir: sessionDir });
    const result = (await client.callTool({
      name: "toolchain_analyze",
      arguments: { sessionId: session.id },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(realpath(fs.readFileSync(cwdFile, "utf8").trim())).toBe(realpath(sessionDir));
    expect(textOf(result)).toContain("no issues");
  });
});
