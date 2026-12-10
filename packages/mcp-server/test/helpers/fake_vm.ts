import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";

export interface RpcHandler {
  (method: string, params: Record<string, unknown>, ws: WebSocket): unknown;
}

/** Return this from a handler to simulate an RPC that never answers. */
export const NO_RESPONSE = Symbol("no-response");

/**
 * Minimal fake Dart VM Service: a WebSocket JSON-RPC server that answers
 * requests with a handler and can push stream events to connected clients.
 */
export class FakeVmService {
  private wss?: WebSocketServer;
  private readonly sockets = new Set<WebSocket>();
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  constructor(private handler: RpcHandler) {}

  async start(): Promise<string> {
    this.wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => this.wss!.once("listening", resolve));
    this.wss.on("connection", (ws) => {
      this.sockets.add(ws);
      ws.on("close", () => this.sockets.delete(ws));
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { id?: number; method?: string; params?: Record<string, unknown> };
        const method = msg.method ?? "";
        const params = msg.params ?? {};
        this.calls.push({ method, params });
        if (msg.id === undefined) return;
        try {
          const result = this.handler(method, params, ws);
          if (result === NO_RESPONSE) return;
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        } catch (err) {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: 100, message: err instanceof Error ? err.message : String(err) },
            }),
          );
        }
      });
    });
    const addr = this.wss.address() as AddressInfo;
    return `ws://127.0.0.1:${addr.port}/token=/ws`;
  }

  pushEvent(method: string, params: Record<string, unknown>): void {
    const msg = JSON.stringify({ jsonrpc: "2.0", method, params });
    for (const ws of this.sockets) ws.send(msg);
  }

  /** Drops all client connections but keeps the server listening. */
  dropConnections(): void {
    for (const ws of this.sockets) ws.terminate();
    this.sockets.clear();
  }

  async stop(): Promise<void> {
    for (const ws of this.sockets) ws.terminate();
    this.sockets.clear();
    if (this.wss) {
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
    }
  }
}

export const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

export function baseVmHandler(overrides: Partial<Record<string, (params: Record<string, unknown>) => unknown>> = {}) {
  const defaults: Record<string, (params: Record<string, unknown>) => unknown> = {
    getVM: () => ({
      type: "VM",
      name: "main",
      isolates: [
        { type: "@Isolate", id: "isolates/1", name: "main", isSystemIsolate: false, runnable: true },
      ],
    }),
    getVersion: () => ({ type: "Version", major: 4, minor: 0 }),
    getIsolate: () => ({
      type: "Isolate",
      id: "isolates/1",
      name: "main",
      rootLib: { type: "@Library", id: "libraries/1", uri: "package:demo/main.dart" },
      libraries: [{ type: "@Library", id: "libraries/1", uri: "package:demo/main.dart" }],
      extensionRPCs: ["ext.flutter.bridge.core.ping", "ext.flutter.inspector.getRootWidgetSummaryTree"],
      pauseEvent: { kind: "Resume" },
    }),
    streamListen: (params) => {
      if (typeof params["streamId"] !== "string") {
        throw new Error('Request for method "streamListen" is missing required parameter "streamId".');
      }
      return { type: "Success" };
    },
    streamCancel: (params) => {
      if (typeof params["streamId"] !== "string") {
        throw new Error('Request for method "streamCancel" is missing required parameter "streamId".');
      }
      return { type: "Success" };
    },
    ...overrides,
  };
  return (method: string, params: Record<string, unknown>): unknown => {
    const fn = defaults[method];
    if (!fn) throw new Error(`unexpected RPC ${method}`);
    return fn(params);
  };
}
