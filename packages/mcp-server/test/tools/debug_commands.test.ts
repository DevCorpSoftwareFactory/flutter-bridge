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

describe("debugger command tools", () => {
  let fake: FakeVmService;
  let manager: SessionManager;
  let client: Client;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-debug-cmd-"));
    fake = new FakeVmService(
      baseVmHandler({
        getIsolate: () => ({
          type: "Isolate",
          id: "isolates/1",
          name: "main",
          rootLib: { type: "@Library", id: "libraries/1", uri: "package:demo/main.dart" },
          libraries: [{ type: "@Library", id: "libraries/1", uri: "package:demo/main.dart" }],
          extensionRPCs: [],
          pauseEvent: { kind: "Resume" },
          breakpoints: [
            {
              type: "Breakpoint",
              id: "breakpoints/1",
              breakpointNumber: 1,
              resolved: true,
              location: { script: { uri: "package:demo/cart.dart" }, line: 42 },
            },
          ],
        }),
        getIsolatePauseEvent: () => ({
          type: "Event",
          kind: "PauseBreakpoint",
          isolate: { type: "@Isolate", id: "isolates/1", name: "main" },
          timestamp: 1700000000,
        }),
        getObject: (params) => ({
          type: "@Instance",
          id: params["objectId"],
          kind: "List",
          length: 3,
          offset: params["offset"] ?? 0,
          count: params["count"] ?? 3,
        }),
        invoke: (params) => {
          if (params["selector"] === "explode") {
            return { type: "@Error", message: "Cannot invoke 'explode'", kind: "NoSuchMethodError" };
          }
          return {
            type: "@Instance",
            id: "objects/return",
            kind: "String",
            valueAsString: `${String(params["selector"])} ok`,
          };
        },
        kill: () => ({ type: "Success" }),
        setIsolatePauseMode: () => ({ type: "Success" }),
        setExceptionPauseMode: () => ({ type: "Success" }),
        setLibraryDebuggable: (params) => {
          if (params["libraryId"] === "libraries/missing") {
            throw new Error("library 'libraries/missing' not found");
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
    client = new Client({ name: "debug-commands-test", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const attached = (await client.callTool({ name: "session_attach", arguments: { vmServiceUri: wsUri } })) as ToolText;
    expect(attached.isError).toBeFalsy();
  }, 30000);

  afterAll(async () => {
    await manager.disposeAll();
    await fake.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("debug_set_pause_mode calls setIsolatePauseMode with exceptionPauseMode", async () => {
    const result = (await client.callTool({
      name: "debug_set_pause_mode",
      arguments: { mode: "all" },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    const call = fake.calls.find((c) => c.method === "setIsolatePauseMode");
    expect(call?.params).toEqual({ isolateId: "isolates/1", exceptionPauseMode: "All" });
    expect(fake.calls.some((c) => c.method === "setExceptionPauseMode")).toBe(false);
  });

  it("debug_set_exception_mode calls the legacy setExceptionPauseMode with mode", async () => {
    const result = (await client.callTool({
      name: "debug_set_exception_mode",
      arguments: { mode: "unhandled" },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    const call = fake.calls.find((c) => c.method === "setExceptionPauseMode");
    expect(call?.params).toEqual({ isolateId: "isolates/1", mode: "Unhandled" });
  });

  it("debug_list_breakpoints reads the isolate breakpoints via getIsolate", async () => {
    const result = (await client.callTool({ name: "debug_list_breakpoints", arguments: {} })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(jsonOf<{ breakpoints: Array<{ id: string }>; count: number }>(result)).toMatchObject({
      count: 1,
      breakpoints: [{ id: "breakpoints/1" }],
    });
    const call = fake.calls.find((c) => c.method === "getIsolate" && c.params["isolateId"] === "isolates/1");
    expect(call).toBeDefined();
  });

  it("debug_pause_event calls getIsolatePauseEvent", async () => {
    const result = (await client.callTool({ name: "debug_pause_event", arguments: {} })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(jsonOf<{ kind: string }>(result).kind).toBe("PauseBreakpoint");
    const call = fake.calls.find((c) => c.method === "getIsolatePauseEvent");
    expect(call?.params).toEqual({ isolateId: "isolates/1" });
  });

  it("debug_object calls getObject with pagination parameters", async () => {
    const result = (await client.callTool({
      name: "debug_object",
      arguments: { objectId: "objects/7", offset: 2, count: 5 },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(jsonOf<{ id: string; offset: number; count: number }>(result)).toMatchObject({
      id: "objects/7",
      offset: 2,
      count: 5,
    });
    const call = fake.calls.find((c) => c.method === "getObject");
    expect(call?.params).toEqual({ isolateId: "isolates/1", objectId: "objects/7", offset: 2, count: 5 });
  });

  it("debug_invoke calls invoke with isolateId, targetId, selector and argumentIds", async () => {
    const result = (await client.callTool({
      name: "debug_invoke",
      arguments: { targetId: "objects/list", selector: "add", argumentIds: ["objects/1", "objects/2"] },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("add ok");
    const call = fake.calls.find((c) => c.method === "invoke");
    expect(call?.params).toEqual({
      isolateId: "isolates/1",
      targetId: "objects/list",
      selector: "add",
      argumentIds: ["objects/1", "objects/2"],
    });
  });

  it("debug_invoke turns a VM @Error result into a BAD_REQUEST error", async () => {
    const result = (await client.callTool({
      name: "debug_invoke",
      arguments: { targetId: "objects/list", selector: "explode" },
    })) as ToolText;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("BAD_REQUEST");
    expect(textOf(result)).toContain("Cannot invoke 'explode'");
  });

  it("debug_kill_isolate defaults to the main isolate", async () => {
    const result = (await client.callTool({ name: "debug_kill_isolate", arguments: {} })) as ToolText;
    expect(result.isError).toBeFalsy();
    const call = fake.calls.find((c) => c.method === "kill");
    expect(call?.params).toEqual({ isolateId: "isolates/1" });
  });

  it("debug_kill_isolate targets an explicit isolate", async () => {
    const result = (await client.callTool({
      name: "debug_kill_isolate",
      arguments: { isolateId: "isolates/2" },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    const calls = fake.calls.filter((c) => c.method === "kill");
    expect(calls.at(-1)?.params).toEqual({ isolateId: "isolates/2" });
  });

  it("debug_set_library_debuggable calls setLibraryDebuggable with isDebuggable", async () => {
    const result = (await client.callTool({
      name: "debug_set_library_debuggable",
      arguments: { libraryId: "libraries/1", debuggable: false },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    const call = fake.calls.find((c) => c.method === "setLibraryDebuggable");
    expect(call?.params).toEqual({
      isolateId: "isolates/1",
      libraryId: "libraries/1",
      isDebuggable: false,
    });
  });

  it("debug_set_library_debuggable surfaces an unknown library as an error", async () => {
    const result = (await client.callTool({
      name: "debug_set_library_debuggable",
      arguments: { libraryId: "libraries/missing", debuggable: true },
    })) as ToolText;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("not found");
  });
});
