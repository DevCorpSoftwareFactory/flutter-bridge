import { afterEach, describe, expect, it } from "vitest";
import { VmClient } from "../../src/vm/client.js";
import { BridgeClient } from "../../src/bridge/client.js";
import { InspectorClient } from "../../src/inspector/client.js";
import { ObjectTracker } from "../../src/vm/objects.js";
import { baseVmHandler, FakeVmService, TINY_PNG_BASE64 } from "../helpers/fake_vm.js";

let fake: FakeVmService | undefined;
let client: VmClient | undefined;

afterEach(async () => {
  await client?.close();
  await fake?.stop();
  client = undefined;
  fake = undefined;
});

function bridgeHandler(ok: boolean) {
  return baseVmHandler({
    "ext.flutter.bridge.core.ping": () => ({
      result: JSON.stringify({
        v: 1,
        ok,
        data: ok
          ? { protocol: "1.0.0", bridge: "0.1.0", capabilities: ["logs", "ui", "state.read"], limits: {} }
          : undefined,
        error: ok ? undefined : { code: "UNSUPPORTED", message: "no bridge here" },
      }),
    }),
    "ext.flutter.bridge.ui.tap": (params: Record<string, unknown>) => {
      const payload = JSON.parse(String(params["payload"])) as { args: Record<string, unknown> };
      return {
        result: JSON.stringify({ v: 1, ok: true, data: { tapped: payload.args["target"], rect: { x: 1, y: 2 } } }),
      };
    },
    "ext.flutter.inspector.getRootWidgetSummaryTree": () => ({
      result: JSON.stringify({ description: "root", children: [{ id: "inspector-1", description: "Text('hi')" }] }),
    }),
    "ext.flutter.inspector.screenshot": () => ({ result: TINY_PNG_BASE64 }),
  });
}

async function connect(
  handler = bridgeHandler(true),
  authToken?: string,
): Promise<{ bridge: BridgeClient; inspector: InspectorClient; objects: ObjectTracker }> {
  fake = new FakeVmService(handler);
  const uri = await fake.start();
  client = new VmClient(uri);
  await client.connect();
  const isolate = async () => "isolates/1";
  return { bridge: new BridgeClient(client, isolate, authToken), inspector: new InspectorClient(client, new ObjectTracker(), isolate), objects: new ObjectTracker() };
}

describe("BridgeClient", () => {
  it("performs the handshake and caches capabilities", async () => {
    const { bridge } = await connect();
    const first = await bridge.ping();
    expect(first.protocol).toBe("1.0.0");
    expect(first.capabilities).toContain("ui");
    // A second ping is served from the cache (no extra RPC).
    await bridge.ping();
    expect(fake!.calls.filter((c) => c.method === "ext.flutter.bridge.core.ping")).toHaveLength(1);
  });

  it("sends args as a JSON payload and decodes the envelope", async () => {
    const { bridge } = await connect();
    const data = await bridge.call("ui.tap", { target: { by: "text", value: "Add to cart" } });
    expect((data["tapped"] as Record<string, unknown>)["value"]).toBe("Add to cart");
    expect((data["rect"] as Record<string, unknown>)["x"]).toBe(1);
    const sent = fake!.calls.find((c) => c.method === "ext.flutter.bridge.ui.tap");
    expect(JSON.parse(String(sent!.params["payload"]))).toEqual({
      v: 1,
      args: { target: { by: "text", value: "Add to cart" } },
    });
  });

  it("raises a typed error when the app reports a failure", async () => {
    const { bridge } = await connect(bridgeHandler(false));
    await expect(bridge.ping()).rejects.toMatchObject({ code: "UNSUPPORTED", message: "no bridge here" });
  });

  it("fails requireCapability with an actionable message", async () => {
    const { bridge } = await connect();
    await expect(bridge.requireCapability("flows")).rejects.toThrow(/capability 'flows'/);
    await expect(bridge.requireCapability("ui")).resolves.toBeUndefined();
  });

  it("sends the configured auth token in every payload", async () => {
    const { bridge } = await connect(bridgeHandler(true), "s3cret-token");
    await bridge.ping();
    await bridge.call("ui.tap", { target: { by: "text", value: "Go" } });
    const ping = fake!.calls.find((c) => c.method === "ext.flutter.bridge.core.ping");
    const tap = fake!.calls.find((c) => c.method === "ext.flutter.bridge.ui.tap");
    expect(JSON.parse(String(ping!.params["payload"]))["token"]).toBe("s3cret-token");
    expect(JSON.parse(String(tap!.params["payload"]))["token"]).toBe("s3cret-token");
  });

  it("omits the token field when no token is configured", async () => {
    const { bridge } = await connect();
    await bridge.ping();
    const ping = fake!.calls.find((c) => c.method === "ext.flutter.bridge.core.ping");
    expect(JSON.parse(String(ping!.params["payload"]))).not.toHaveProperty("token");
  });

  it("never lets the auth token reach an error message", async () => {
    const token = "leak-me-123";
    const { bridge } = await connect(
      baseVmHandler({
        "ext.flutter.bridge.ui.tap": () => {
          throw new Error(`rejected payload {"token":"${token}"}`);
        },
      }),
      token,
    );
    const failure = await bridge.call("ui.tap", { target: { by: "text", value: "Go" } }).catch((err: Error) => err);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).not.toContain(token);
    expect((failure as Error).message).toContain("<redacted>");
  });
});

describe("InspectorClient", () => {
  it("parses JSON results from the inspector extensions", async () => {
    const { inspector } = await connect();
    const tree = (await inspector.rootSummaryTree("g1")) as Record<string, unknown>;
    expect(tree["description"]).toBe("root");
    expect((tree["children"] as unknown[]).length).toBe(1);
  });

  it("returns screenshot pixels", async () => {
    const { inspector } = await connect();
    const shot = await inspector.screenshot("inspector-1", { maxPixelRatio: 2 });
    expect(shot.data).toBe(TINY_PNG_BASE64);
    // Dimensions are read from the PNG IHDR header.
    expect(shot.width).toBe(1);
    expect(shot.height).toBe(1);
    expect(shot.pixelRatio).toBe(2);
    const sent = fake!.calls.find((c) => c.method === "ext.flutter.inspector.screenshot");
    expect(sent?.params["id"]).toBe("inspector-1");
    expect(sent?.params["maxPixelRatio"]).toBe("2");
  });
});
