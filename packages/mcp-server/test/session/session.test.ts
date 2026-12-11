import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { Redactor } from "../../src/security/redactor.js";
import { SessionManager } from "../../src/session/manager.js";
import { FlutterSession, httpServiceUri } from "../../src/session/session.js";
import { baseVmHandler, FakeVmService } from "../helpers/fake_vm.js";
import { FakeFlutterBin } from "../helpers/fake_flutter.js";

let tmpDir: string;
let fake: FakeVmService | undefined;
let session: FlutterSession | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-session-"));
});

afterEach(async () => {
  await session?.dispose();
  await fake?.stop();
  session = undefined;
  fake = undefined;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeConfig() {
  return loadConfig({ APP_DIR: tmpDir, BRIDGE_RESOURCE_DIR: path.join(tmpDir, "resources") });
}

describe("session VM service URI", () => {
  it("normalizes ws:// to http:// and reports both forms", async () => {
    fake = new FakeVmService(baseVmHandler());
    const wsUri = await fake.start();
    const config = makeConfig();
    session = new FlutterSession("uri", { config, redactor: new Redactor(config.redactPatterns) });
    await session.attach(wsUri);

    const expectedHttp = wsUri.replace(/^ws/, "http").replace(/ws$/, "");
    const status = await session.status();
    expect(status.vmServiceUri).toBe(expectedHttp);
    expect(status.wsServiceUri).toBe(wsUri);
    expect(status.devtoolsUri).toBe(`https://devtools.flutter.dev/?uri=${encodeURIComponent(expectedHttp)}`);
  });

  it("derives the HTTP URI from a ws:// input passed to httpServiceUri", () => {
    expect(httpServiceUri("ws://127.0.0.1:51830/u37pq71Re0k=/ws")).toBe("http://127.0.0.1:51830/u37pq71Re0k=/");
    expect(httpServiceUri("http://127.0.0.1:51830/u37pq71Re0k=/")).toBe("http://127.0.0.1:51830/u37pq71Re0k=/");
  });

  it("keeps appDir and deviceId overrides per session", async () => {
    const config = makeConfig();
    const manager = new SessionManager(config, new Redactor(config.redactPatterns));
    const relativeAppDir = path.join("..", "demo_app");
    const created = manager.create({ appDir: relativeAppDir, deviceId: "chrome" });
    try {
      expect(created.appDir).toBe(path.resolve(relativeAppDir));
      expect(config.appDir).toBe(tmpDir);
      const status = await created.status();
      expect(status.appDir).toBe(path.resolve(relativeAppDir));
      expect(status.deviceId).toBe("chrome");
    } finally {
      await manager.disposeAll();
    }
  });

  it("carries launch options (mode, flavor, dartDefines, target) into the session", async () => {
    const config = makeConfig();
    const manager = new SessionManager(config, new Redactor(config.redactPatterns));
    const created = manager.create({
      mode: "profile",
      flavor: "prod",
      dartDefines: ["API_BASE=https://example.test", "FEATURE=on"],
      target: "lib/main_dev.dart",
    });
    try {
      const status = await created.status();
      expect(status.mode).toBe("profile");
      expect(status.flavor).toBe("prod");
      expect(status.target).toBe("lib/main_dev.dart");
      expect(status.dartDefines).toEqual(["API_BASE=https://example.test", "FEATURE=on"]);
      // Debug is the default and does not add flags.
      const debug = manager.create({});
      const debugStatus = await debug.status();
      expect(debugStatus.mode).toBe("debug");
      expect(debugStatus.flavor).toBeUndefined();
      expect(debugStatus.target).toBeUndefined();
      expect(debugStatus.dartDefines).toBeUndefined();
    } finally {
      await manager.disposeAll();
    }
  });
});

describe("inspector group TTL", () => {
  it("disposes expired groups with disposeId arg0/arg1 on the next allocation", async () => {
    fake = new FakeVmService(
      baseVmHandler({
        "ext.flutter.inspector.getRootWidgetSummaryTree": () => ({
          result: JSON.stringify({ description: "root", children: [{ id: "inspector-1", description: "Text('hi')", children: [] }] }),
        }),
        "ext.flutter.inspector.disposeId": () => ({ result: true }),
      }),
    );
    const wsUri = await fake.start();
    const config = makeConfig();
    session = new FlutterSession("ttl", {
      config,
      redactor: new Redactor(config.redactPatterns),
      groupTtlMs: 20,
    });
    await session.attach(wsUri);

    const first = session.nextGroup("tree");
    await session.inspector.rootSummaryTree(first);
    await new Promise((resolve) => setTimeout(resolve, 60));
    session.nextGroup("tree");
    await new Promise((resolve) => setTimeout(resolve, 100));

    const dispose = fake.calls.find((c) => c.method === "ext.flutter.inspector.disposeId");
    expect(dispose?.params).toMatchObject({
      isolateId: "isolates/1",
      arg0: "inspector-1",
      arg1: first,
    });
    expect(dispose?.params["objectId"]).toBeUndefined();
  });

  it("records a warn log when disposing an expired group fails", async () => {
    fake = new FakeVmService(
      baseVmHandler({
        "ext.flutter.inspector.getRootWidgetSummaryTree": () => ({
          result: JSON.stringify({ description: "root", children: [{ id: "inspector-1", description: "Text('hi')", children: [] }] }),
        }),
        "ext.flutter.inspector.disposeId": () => {
          throw new Error("dispose exploded");
        },
      }),
    );
    const wsUri = await fake.start();
    const config = makeConfig();
    session = new FlutterSession("ttl-fail", {
      config,
      redactor: new Redactor(config.redactPatterns),
      groupTtlMs: 20,
    });
    await session.attach(wsUri);

    const group = session.nextGroup("tree");
    await session.inspector.rootSummaryTree(group);
    await new Promise((resolve) => setTimeout(resolve, 60));
    session.nextGroup("tree");
    await new Promise((resolve) => setTimeout(resolve, 150));

    const warnings = session.logs.query({ level: "warn", tags: ["inspector"] }).entries;
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain(group);
    expect(warnings[0]!.message).toContain("dispose exploded");
  });
});

describe("session diagnostics", () => {
  it("logs dispose failures returned by ObjectTracker", async () => {
    fake = new FakeVmService(
      baseVmHandler({
        "ext.flutter.inspector.getRootWidgetSummaryTree": () => ({
          result: JSON.stringify({
            description: "root",
            children: [{ id: "ext.flutter.inspector.widget/1", description: "Text('hi')", children: [] }],
          }),
        }),
        "ext.flutter.inspector.disposeId": () => {
          throw new Error("dispose exploded");
        },
      }),
    );
    const wsUri = await fake.start();
    const config = makeConfig();
    session = new FlutterSession("dispose-fail", { config, redactor: new Redactor(config.redactPatterns) });
    await session.attach(wsUri);

    const group = session.nextGroup("tree");
    await session.inspector.rootSummaryTree(group);
    await session.dispose();

    const warnings = session.logs.query({ level: "warn", tags: ["inspector"] }).entries;
    const failure = warnings.find((e) => e.message.includes("dispose exploded"));
    expect(failure).toBeDefined();
    expect(failure?.message).toContain("ext.flutter.inspector.widget/1");
    expect(failure?.message).toContain(group);
  }, 15000);

  it("logs flutter tool diagnostics emitted by a failed app.stop", async () => {
    fake = new FakeVmService(baseVmHandler());
    const wsUri = await fake.start();
    const bin = await new FakeFlutterBin().create({ failAppStop: true, wsUri });
    const config = loadConfig({
      FLUTTER_BIN: bin,
      APP_DIR: tmpDir,
      BRIDGE_RESOURCE_DIR: path.join(tmpDir, "resources"),
      BRIDGE_LAUNCH_TIMEOUT_MS: "15000",
    });
    session = new FlutterSession("flutter-diag", { config, redactor: new Redactor(config.redactPatterns) });
    await session.launch();
    expect(session.flutterTool?.running).toBe(true);

    await session.flutterTool!.stop();

    const flutterLogs = session.logs.query({ tags: ["flutter"] }).entries;
    const diagnostic = flutterLogs.find((e) => e.message.includes("[app.stop]"));
    expect(diagnostic).toBeDefined();
    expect(diagnostic?.level).toBe("debug");
    expect(diagnostic?.error).toContain("app.stop failed");
  }, 30000);
});
