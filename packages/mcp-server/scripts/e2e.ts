/**
 * End-to-end check against a real Flutter app: launches examples/demo_app on
 * Windows desktop, connects to the VM service, and exercises the bridge the
 * same way the MCP tools do.
 *
 * Run from packages/mcp-server:  npm run e2e
 * Requires: Flutter SDK with Windows desktop support.
 */
import assert from "node:assert";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { LogStore } from "../src/logs/store.js";
import { ResourceStore } from "../src/resources/store.js";
import { Redactor } from "../src/security/redactor.js";
import { FlutterSession } from "../src/session/session.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const demoDir = path.resolve(here, "../../../examples/demo_app");

async function main(): Promise<void> {
  const config = loadConfig({
    ...process.env,
    APP_DIR: demoDir,
    DEVICE_ID: process.env.DEVICE_ID ?? "windows",
  });
  const logs = new LogStore(config.logBufferSize);
  const resources = new ResourceStore(config.resourceDir);
  const redactor = new Redactor(config.redactPatterns);
  const session = new FlutterSession("e2e", { config, logs, resources, redactor });

  const step = (name: string) => console.log(`\n▶ ${name}`);
  try {
    step(`launching ${demoDir} on ${config.deviceId}`);
    await session.launch();
    const status = await session.status();
    console.log(`  connected: ${status.vmServiceUri}`);
    assert(status.connected, "session must be connected");

    step("bridge handshake");
    const vm = session.vmClient;
    const vms = await vm.call<{ isolates?: Array<Record<string, unknown>> }>("getVM", {});
    for (const iso of vms.isolates ?? []) {
      const full = await vm.call<Record<string, unknown>>("getIsolate", { isolateId: iso["id"] });
      const rpcs = ((full["extensionRPCs"] as string[] | undefined) ?? []).filter((r) => r.includes("bridge"));
      console.log(`  isolate ${String(iso["id"])} (${String(iso["name"])}): bridge rpcs = ${rpcs.length ? rpcs.join(", ") : "none"}`);
      if (rpcs.length === 0 && !iso["isSystemIsolate"]) {
        const inspector = ((full["extensionRPCs"] as string[] | undefined) ?? []).filter((r) => r.includes("inspector"));
        console.log(`    inspector rpcs: ${inspector.length}`);
      }
    }
    const ping = await session.bridge.ping();
    console.log(`  bridge ${ping.bridge}, protocol ${ping.protocol}, capabilities: ${ping.capabilities.join(", ")}`);
    assert(ping.capabilities.includes("ui"), "bridge must expose the ui capability");
    assert(ping.capabilities.includes("flows"), "bridge must expose flows");

    step("app info");
    const info = await session.bridge.call("core.getAppInfo");
    console.log(`  route=${String(info["route"])} platform=${String(info["platform"])} mode=${String(info["buildMode"])}`);
    assert.equal(info["buildMode"], "debug");

    step("widget tree");
    const tree = (await session.inspector.rootWidgetTree("e2e", { isSummaryTree: true, fullDetails: true })) as Record<string, unknown>;
    const text = JSON.stringify(tree);
    console.log(`  tree size: ${text.length} chars`);
    assert(text.includes("HomePage") || text.includes("Scaffold"), "tree should contain app widgets");

    step("inspector details, properties and node screenshot");
    const findNode = (node: Record<string, unknown>): string | undefined => {
      if (typeof node["valueId"] === "string") return String(node["valueId"]);
      if (typeof node["id"] === "string") return String(node["id"]);
      for (const child of (node["children"] as Array<Record<string, unknown>> | undefined) ?? []) {
        const found = findNode(child);
        if (found) return found;
      }
      return undefined;
    };
    const nodeId = findNode(tree);
    assert(nodeId, "widget tree should expose a node id");
    const props = (await session.inspector.properties(nodeId!, "e2e-props")) as unknown[];
    console.log(`  properties: ${props.length}`);
    assert(props.length > 0, "properties should not be empty");
    const nodeShot = await session.inspector.screenshot(nodeId!, { maxPixelRatio: 1 });
    console.log(`  node screenshot: ${Buffer.from(nodeShot.data, "base64").length} bytes`);
    assert(Buffer.from(nodeShot.data, "base64").subarray(0, 4).toString("hex") === "89504e47");

    step("framework dump (ext.flutter.debugDumpApp)");
    const dump = await vm.call<Record<string, unknown>>("ext.flutter.debugDumpApp", { isolateId: await session.isolateId() });
    const dumpText = String(dump["result"] ?? dump["data"] ?? "");
    console.log(`  dump size: ${dumpText.length} chars`);
    assert(dumpText.includes("Scaffold"), "widget dump should contain the app tree");

    step("reset cart via action");
    await session.bridge.call("actions.runAction", {
      name: "checkout",
      args: {},
    });

    step("tap 'Laptop' by text");
    const tap = await session.bridge.call("ui.tap", { target: { by: "text", value: "Laptop" } });
    console.log(`  tapped: ${JSON.stringify(tap["rect"])}`);
    await new Promise((r) => setTimeout(r, 300));

    step("read cart state");
    const state = await session.bridge.call("state.getState", { path: "cart.items" });
    const value = state["value"] as Array<Record<string, unknown>>;
    console.log(`  cart: ${JSON.stringify(value)}`);
    assert(value.length === 1 && value[0]?.["name"] === "Laptop", "cart should contain Laptop");

    step("screenshot");
    const shot = await session.bridge.call("screen.capture", { maxPixelRatio: 1 });
    const bytes = Buffer.from(String(shot["base64"]), "base64");
    console.log(`  png: ${bytes.length} bytes, ${String(shot["width"])}x${String(shot["height"])}`);
    assert(bytes.length > 100, "screenshot should have content");
    assert.equal(bytes.subarray(0, 4).toString("hex"), "89504e47", "PNG signature");
    const saved = resources.save("e2e-screen.png", bytes);
    console.log(`  saved: ${saved.path}`);

    step("run the YAML flow from assets");
    await session.bridge.call("actions.runAction", { name: "checkout", args: {} });
    const flow = await session.flows.run("add_and_checkout", undefined, "e2e", 60000);
    console.log(`  flow ${flow.name}: ${flow.status}`);
    for (const s of flow.steps) console.log(`    ${s.index} ${s.type} → ${s.status}${s.error ? ` (${s.error.code})` : ""}`);
    assert.equal(flow.status, "passed", `flow should pass: ${JSON.stringify(flow.steps)}`);

    step("frame stats");
    const frames = await session.bridge.call("frames.stats", {});
    console.log(`  frames: ${String(frames["count"])}, janky: ${String(frames["janky"])}, p95: ${String(frames["p95Ms"])}ms`);
    assert(typeof frames["count"] === "number");

    step("hot reload");
    const reload = await session.hotReload();
    console.log(`  reload: ${JSON.stringify(reload).slice(0, 120)}`);

    step("logs");
    const recent = logs.query({ limit: 5 });
    console.log(`  ${recent.entries.length} recent log entries`);
    for (const entry of recent.entries) console.log(`    [${entry.level}] ${entry.tag}: ${entry.message.slice(0, 80)}`);

    console.log("\nE2E PASSED");
  } catch (err) {
    console.error("\nE2E FAILED:", err);
    console.error("\nRecent flutter output:\n" + (session.flutterTool?.recentOutput(60).join("\n") ?? "(none)"));
    console.error("\nRecent app logs:\n" + logs.query({ limit: 40 }).entries.map((e) => `[${e.level}] ${e.tag}: ${e.message}`).join("\n"));
    process.exitCode = 1;
  } finally {
    await session.dispose();
  }
}

await main();
// Explicit exit: a lingering flutter launcher (cmd.exe) can keep the event loop
// alive after the app is stopped.
process.exit(process.exitCode ?? 0);
