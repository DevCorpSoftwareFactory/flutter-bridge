import { afterEach, describe, expect, it } from "vitest";
import { FlutterTool } from "../../src/session/flutter_tool.js";
import { FakeFlutterBin } from "../helpers/fake_flutter.js";

let tool: FlutterTool | undefined;

afterEach(async () => {
  await tool?.stop();
  tool = undefined;
});

describe("FlutterTool machine protocol", () => {
  it("starts flutter run --machine, parses daemon events and yields the VM service URI", async () => {
    const bin = await new FakeFlutterBin().create();
    tool = new FlutterTool({ flutterBin: bin, appDir: process.cwd() });
    const logs: string[] = [];
    tool.on("log", (line: string) => logs.push(line));

    const { vmServiceUri } = await tool.start(15000);
    expect(vmServiceUri).toBe("http://127.0.0.1:51700/token=/");
    expect(logs.join("\n")).toContain("Launching lib/main.dart");
    expect(tool.running).toBe(true);
  });

  it("sends machine commands and receives their results", async () => {
    const bin = await new FakeFlutterBin().create();
    tool = new FlutterTool({ flutterBin: bin, appDir: process.cwd() });
    await tool.start(15000);
    const reload = (await tool.hotReload()) as Record<string, unknown>;
    expect(reload["hotReload"]).toBe(true);
    const restart = (await tool.hotRestart()) as Record<string, unknown>;
    expect(restart["hotReload"]).toBe(false);
  });

  it("discovers devices through the machine protocol", async () => {
    const bin = await new FakeFlutterBin().create();
    tool = new FlutterTool({ flutterBin: bin, appDir: process.cwd() });
    await tool.start(15000);
    const devices = await tool.listDevices();
    expect(devices[0]?.["id"]).toBe("windows");
  });

  it("stops the process on request", async () => {
    const bin = await new FakeFlutterBin().create();
    tool = new FlutterTool({ flutterBin: bin, appDir: process.cwd() });
    await tool.start(15000);
    await tool.stop();
    await new Promise((r) => setTimeout(r, 300));
    expect(tool.running).toBe(false);
    tool = undefined;
  });
});
