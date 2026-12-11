import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../../src/config.js";
import { Redactor } from "../../src/security/redactor.js";
import { SessionManager } from "../../src/session/manager.js";
import { registerSessionTools } from "../../src/tools/session.js";
import { registerToolchainTools, type AdbRunner } from "../../src/tools/io.js";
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

type Scenario = "success" | "unknown-device" | "no-devices" | "missing-package" | "launch-fails";

describe("toolchain_deeplink_validate", () => {
  let fake: FakeVmService;
  let manager: SessionManager;
  let client: Client;
  let tmpDir: string;
  let scenario: Scenario;
  const adbCalls: string[][] = [];

  const adbRunner: AdbRunner = async (args) => {
    adbCalls.push(args);
    if (args[0] === "devices") {
      return {
        code: 0,
        output:
          scenario === "no-devices"
            ? "List of devices attached\n\n"
            : "List of devices attached\nemulator-5554\tdevice\n",
      };
    }
    if (args[2] === "get-state") {
      return scenario === "unknown-device"
        ? { code: 1, output: "error: device 'nope' not found" }
        : { code: 0, output: "device\n" };
    }
    if (args.includes("pm")) {
      return {
        code: 0,
        output: scenario === "missing-package" ? "" : "package:com.example.shop\n",
      };
    }
    if (args.includes("am")) {
      if (scenario === "launch-fails") {
        return {
          code: 0,
          output:
            "Starting: Intent { act=android.intent.action.VIEW dat=nope://orders/42 }\n" +
            "Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW dat=nope://orders/42 }",
        };
      }
      return {
        code: 0,
        output:
          "Starting: Intent { act=android.intent.action.VIEW dat=shop://orders/42 }\n" +
          "Status: ok\nLaunchState: COLD\nActivity: com.example.shop/.MainActivity\nTotalTime: 123\nWaitTime: 125\n",
      };
    }
    return { code: 0, output: "" };
  };

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-deeplink-"));
    fake = new FakeVmService(baseVmHandler());
    const wsUri = await fake.start();
    const config = loadConfig({ APP_DIR: tmpDir, BRIDGE_RESOURCE_DIR: path.join(tmpDir, "resources") });
    manager = new SessionManager(config, new Redactor(config.redactPatterns));
    const server = new McpServer({ name: "deeplink-test", version: "0.0.1" });
    registerSessionTools(server, manager, config);
    registerToolchainTools(server, manager, config, adbRunner);
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "deeplink-test", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const attached = (await client.callTool({ name: "session_attach", arguments: { vmServiceUri: wsUri } })) as ToolText;
    expect(attached.isError).toBeFalsy();
  }, 30000);

  beforeEach(() => {
    scenario = "success";
    adbCalls.length = 0;
  });

  afterAll(async () => {
    await manager.disposeAll();
    await fake.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("launches the deep link with am start -W and reports status/activity", async () => {
    const result = (await client.callTool({
      name: "toolchain_deeplink_validate",
      arguments: { uri: "shop://orders/42", deviceId: "emulator-5554", packageName: "com.example.shop" },
    })) as ToolText;
    expect(result.isError).toBeFalsy();
    expect(jsonOf<Record<string, unknown>>(result)).toMatchObject({
      deviceId: "emulator-5554",
      uri: "shop://orders/42",
      packageName: "com.example.shop",
      status: "ok",
      activity: "com.example.shop/.MainActivity",
      launchState: "COLD",
    });
    expect(adbCalls).toContainEqual([
      "-s",
      "emulator-5554",
      "shell",
      "am",
      "start",
      "-W",
      "-a",
      "android.intent.action.VIEW",
      "-d",
      "shop://orders/42",
    ]);
    expect(adbCalls).toContainEqual(["-s", "emulator-5554", "shell", "pm", "list", "packages", "com.example.shop"]);
  });

  it("returns UNSUPPORTED for a device adb does not know", async () => {
    scenario = "unknown-device";
    const result = (await client.callTool({
      name: "toolchain_deeplink_validate",
      arguments: { uri: "shop://orders/42", deviceId: "nope" },
    })) as ToolText;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("UNSUPPORTED");
    expect(textOf(result)).toContain("not available to adb");
    expect(adbCalls.some((call) => call.includes("am"))).toBe(false);
  });

  it("returns UNSUPPORTED when no Android device is connected", async () => {
    scenario = "no-devices";
    const result = (await client.callTool({
      name: "toolchain_deeplink_validate",
      arguments: { uri: "shop://orders/42" },
    })) as ToolText;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("UNSUPPORTED");
    expect(textOf(result)).toContain("no Android device");
    expect(adbCalls).toContainEqual(["devices"]);
  });

  it("returns UNSUPPORTED when the package is not installed", async () => {
    scenario = "missing-package";
    const result = (await client.callTool({
      name: "toolchain_deeplink_validate",
      arguments: { uri: "shop://orders/42", deviceId: "emulator-5554", packageName: "com.example.shop" },
    })) as ToolText;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("UNSUPPORTED");
    expect(textOf(result)).toContain("is not installed");
    expect(adbCalls.some((call) => call.includes("am"))).toBe(false);
  });

  it("returns BAD_REQUEST when am start cannot resolve the intent", async () => {
    scenario = "launch-fails";
    const result = (await client.callTool({
      name: "toolchain_deeplink_validate",
      arguments: { uri: "nope://orders/42", deviceId: "emulator-5554" },
    })) as ToolText;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("BAD_REQUEST");
    expect(textOf(result)).toContain("unable to resolve Intent");
  });
});
