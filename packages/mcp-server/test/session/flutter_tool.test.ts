import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FlutterTool, listFlutterDevices } from "../../src/session/flutter_tool.js";
import type { Diagnostic } from "../../src/util/diagnostics.js";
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

  it("sends app.stop while the process is alive before killing it", async () => {
    const bin = await new FakeFlutterBin().create();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-flutter-log-"));
    const logFile = path.join(dir, "commands.log");
    const previous = process.env.FAKE_FLUTTER_LOG;
    process.env.FAKE_FLUTTER_LOG = logFile;
    try {
      tool = new FlutterTool({ flutterBin: bin, appDir: process.cwd() });
      await tool.start(15000);
      await tool.stop();
      expect(fs.existsSync(logFile)).toBe(true);
      expect(fs.readFileSync(logFile, "utf8")).toContain("app.stop");
    } finally {
      if (previous === undefined) delete process.env.FAKE_FLUTTER_LOG;
      else process.env.FAKE_FLUTTER_LOG = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes mode, flavor, dart-defines and the entrypoint to flutter run", async () => {
    const bin = await new FakeFlutterBin().create();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-flutter-argv-"));
    const argvFile = path.join(dir, "argv.json");
    const previous = process.env.FAKE_FLUTTER_ARGV;
    process.env.FAKE_FLUTTER_ARGV = argvFile;
    try {
      tool = new FlutterTool({
        flutterBin: bin,
        appDir: process.cwd(),
        deviceId: "windows",
        mode: "profile",
        flavor: "prod",
        dartDefines: ["API=1", "GREETING=hi there"],
        target: "lib/main_dev.dart",
      });
      await tool.start(15000);
      const argv = JSON.parse(fs.readFileSync(argvFile, "utf8")) as string[];
      expect(argv).toEqual([
        "run",
        "--machine",
        "--no-version-check",
        "-d",
        "windows",
        "--profile",
        "--flavor",
        "prod",
        "-t",
        "lib/main_dev.dart",
        "--dart-define",
        "API=1",
        "--dart-define",
        "GREETING=hi there",
      ]);
    } finally {
      if (previous === undefined) delete process.env.FAKE_FLUTTER_ARGV;
      else process.env.FAKE_FLUTTER_ARGV = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits an app.stop diagnostic instead of throwing when the app rejects it", async () => {
    const bin = await new FakeFlutterBin().create({ failAppStop: true });
    tool = new FlutterTool({ flutterBin: bin, appDir: process.cwd() });
    const diagnostics: Diagnostic[] = [];
    tool.on("diagnostic", (d: Diagnostic) => diagnostics.push(d));
    await tool.start(15000);

    await tool.stop();

    const failure = diagnostics.find((d) => d.operation === "app.stop");
    expect(failure).toBeDefined();
    expect(failure?.level).toBe("debug");
    expect(failure?.message).toContain("falling back");
    expect(failure?.error).toContain("app.stop failed");
    expect(tool.running).toBe(false);
  });
});

describe("one-shot device discovery", () => {
  it("parses `flutter devices --machine` when no flutter process is running", async () => {
    const bin = await new FakeFlutterBin().create();
    const devices = await listFlutterDevices({ flutterBin: bin, appDir: process.cwd(), timeoutMs: 15000 });
    expect(devices.map((d) => d["id"])).toEqual(["windows", "chrome"]);
    expect(devices[0]?.["targetPlatform"]).toBe("windows-x64");
  });

  it("falls back to parsing the plain `flutter devices` output", async () => {
    const bin = await new FakeFlutterBin().create({ devices: "text" });
    const devices = await listFlutterDevices({ flutterBin: bin, appDir: process.cwd(), timeoutMs: 15000 });
    expect(devices).toEqual([
      { name: "Windows", type: "desktop", id: "windows", targetPlatform: "windows-x64", sdk: "Microsoft Windows" },
      { name: "Chrome", type: "web", id: "chrome", targetPlatform: "web-javascript", sdk: "Google Chrome" },
    ]);
  });
});
