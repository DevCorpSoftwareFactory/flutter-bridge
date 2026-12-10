import { afterEach, describe, expect, it, vi } from "vitest";
import { VmClient } from "../../src/vm/client.js";
import type { Diagnostic } from "../../src/util/diagnostics.js";
import { baseVmHandler, FakeVmService, NO_RESPONSE } from "../helpers/fake_vm.js";

let fake: FakeVmService | undefined;
let client: VmClient | undefined;

afterEach(async () => {
  await client?.close();
  await fake?.stop();
  client = undefined;
  fake = undefined;
});

describe("VmClient", () => {
  it("connects over WebSocket and calls RPCs", async () => {
    fake = new FakeVmService(baseVmHandler());
    const uri = await fake.start();
    client = new VmClient(uri);
    await client.connect();
    expect(client.isConnected()).toBe(true);
    const vm = await client.call<Record<string, unknown>>("getVM", {});
    expect(vm["type"]).toBe("VM");
    expect(fake.calls.map((c) => c.method)).toContain("getVM");
  });

  it("rejects RPC errors with the method name and message", async () => {
    fake = new FakeVmService(baseVmHandler());
    const uri = await fake.start();
    client = new VmClient(uri);
    await client.connect();
    await expect(client.call("noSuchMethod", {})).rejects.toThrow(/noSuchMethod/);
  });

  it("delivers stream events to listeners", async () => {
    fake = new FakeVmService(baseVmHandler());
    const uri = await fake.start();
    client = new VmClient(uri);
    await client.connect();
    await client.listen("Logging");
    expect(fake.calls.some((c) => c.method === "streamListen" && c.params["streamId"] === "Logging")).toBe(true);
    const events: Array<Record<string, unknown>> = [];
    client.on("stream:Logging", (e: Record<string, unknown>) => events.push(e));
    fake.pushEvent("streamNotify", {
      streamId: "Logging",
      event: { kind: "Logging", logRecord: { message: "hello", level: 800 } },
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(events).toHaveLength(1);
    expect((events[0]?.["logRecord"] as Record<string, unknown>)["message"]).toBe("hello");
  });

  it("reconnects automatically after an unexpected close and restores streams", async () => {
    fake = new FakeVmService(baseVmHandler());
    const uri = await fake.start();
    const vmClient = new VmClient(uri, { maxConnectAttempts: 2, maxReconnectAttempts: 5 });
    client = vmClient;
    await vmClient.connect();
    const connected = vi.fn();
    vmClient.on("connected", connected);
    await vmClient.listen("Logging");

    const disconnected = new Promise<void>((resolve) => vmClient.once("disconnected", resolve));
    fake.dropConnections();
    await disconnected;

    // call() while disconnected waits for the background reconnect instead of
    // failing or creating a new client.
    const vm = await vmClient.call<Record<string, unknown>>("getVM", {});
    expect(vm["type"]).toBe("VM");
    expect(vmClient.isConnected()).toBe(true);
    expect(connected).toHaveBeenCalledTimes(1);
    expect(fake.calls.filter((c) => c.method === "streamListen" && c.params["streamId"] === "Logging").length).toBe(2);
  });

  it("resubscribes to streams after reconnecting", async () => {
    fake = new FakeVmService(baseVmHandler());
    const uri = await fake.start();
    client = new VmClient(uri);
    await client.connect();
    await client.listen("Extension");
    const listens = () => fake!.calls.filter((c) => c.method === "streamListen").length;
    expect(listens()).toBe(1);

    fake.dropConnections();
    await new Promise((r) => setTimeout(r, 100));
    await client.connect();
    expect(listens()).toBe(2);
  });

  it("emits a warn diagnostic when a stream cannot be resubscribed", async () => {
    const base = baseVmHandler();
    let failListen = false;
    fake = new FakeVmService((method, params) => {
      if (method === "streamListen" && failListen) throw new Error("stream unavailable");
      return base(method, params);
    });
    const uri = await fake.start();
    const vmClient = new VmClient(uri, { maxConnectAttempts: 1, maxReconnectAttempts: 2 });
    client = vmClient;
    const diagnostics: Diagnostic[] = [];
    vmClient.on("diagnostic", (d: Diagnostic) => diagnostics.push(d));
    await vmClient.connect();
    await vmClient.listen("Logging");

    failListen = true;
    fake.dropConnections();

    await vi.waitFor(() => {
      expect(diagnostics.some((d) => d.operation === "resubscribe")).toBe(true);
    });
    const failure = diagnostics.find((d) => d.operation === "resubscribe");
    expect(failure?.level).toBe("warn");
    expect(failure?.message).toContain("Logging");
    expect(failure?.error).toContain("stream unavailable");
  });

  it("rejects pending calls when the server disconnects", async () => {
    fake = new FakeVmService(baseVmHandler({ slowCall: () => NO_RESPONSE }));
    const uri = await fake.start();
    client = new VmClient(uri, { maxConnectAttempts: 1 });
    await client.connect();
    const pending = client.call("slowCall", {});
    await fake.stop();
    fake = undefined;
    await expect(pending).rejects.toThrow();
  });

  it("times out calls that never answer", async () => {
    fake = new FakeVmService(baseVmHandler({ silent: () => NO_RESPONSE }));
    const uri = await fake.start();
    client = new VmClient(uri, { callTimeoutMs: 300 });
    await client.connect();
    await expect(client.call("silent", {})).rejects.toThrow(/timed out/);
  });
});
