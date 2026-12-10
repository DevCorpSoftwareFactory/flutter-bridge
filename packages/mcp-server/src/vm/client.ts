import { EventEmitter } from "node:events";
import WebSocket from "ws";

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export class RpcError extends Error {
  constructor(
    readonly method: string,
    readonly rpc: JsonRpcError,
  ) {
    super(`${method}: ${rpc.message}${rpc.data !== undefined ? ` (${JSON.stringify(rpc.data)})` : ""}`);
    this.name = "RpcError";
  }
}

export interface VmEvent {
  kind: string;
  [key: string]: unknown;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface VmClientOptions {
  callTimeoutMs?: number;
  maxConnectAttempts?: number;
}

/**
 * JSON-RPC 2.0 client for the Dart VM Service over WebSocket.
 * Supports streams (streamListen/streamCancel) with resubscription after
 * reconnect, which is required for a resilient agent session.
 */
export class VmClient extends EventEmitter {
  private ws?: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly subscriptions = new Set<string>();
  private closedByUser = false;
  private readonly callTimeoutMs: number;
  private readonly maxConnectAttempts: number;

  constructor(
    private readonly uri: string,
    opts: VmClientOptions = {},
  ) {
    super();
    this.callTimeoutMs = opts.callTimeoutMs ?? 30000;
    this.maxConnectAttempts = opts.maxConnectAttempts ?? 5;
  }

  get wsUri(): string {
    return this.uri;
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  async connect(): Promise<void> {
    this.closedByUser = false;
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxConnectAttempts; attempt++) {
      try {
        await this.openOnce();
        await this.resubscribe();
        return;
      } catch (err) {
        lastError = err;
        if (attempt < this.maxConnectAttempts) {
          await new Promise((r) => setTimeout(r, Math.min(2000, 250 * 2 ** attempt)));
        }
      }
    }
    throw new Error(`could not connect to VM service at ${this.uri}: ${String(lastError)}`);
  }

  private openOnce(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.uri);
      const onError = (err: Error) => {
        ws.removeAllListeners();
        reject(err);
      };
      ws.once("error", onError);
      ws.once("open", () => {
        ws.off("error", onError);
        this.ws = ws;
        ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
          if (isBinary) {
            // Heap snapshot chunks arrive as binary frames (see
            // runtime/vm/service/heap_snapshot.md); they carry no JSON envelope.
            this.emit("binary", Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]));
            return;
          }
          this.onMessage(data.toString());
        });
        ws.on("close", () => this.onClose());
        ws.on("error", (err) => this.emit("transportError", err));
        resolve();
      });
    });
  }

  private async resubscribe(): Promise<void> {
    for (const stream of this.subscriptions) {
      try {
        await this.callRaw("streamListen", { streamId: stream });
      } catch {
        // Isolate streams may not be available until an isolate starts; the
        // subscription set is retried on the next reconnect.
      }
    }
  }

  private onClose(): void {
    const wasConnected = this.ws !== undefined;
    this.ws = undefined;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`VM service connection closed (request ${id})`));
      this.pending.delete(id);
    }
    if (wasConnected) this.emit("disconnected");
  }

  private onMessage(text: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof msg["method"] === "string") {
      this.emit("event", msg as VmEvent);
      this.emit(`event:${String(msg["method"])}`, msg);
      const params = msg["params"] as Record<string, unknown> | undefined;
      if (params && typeof params["streamId"] === "string") {
        this.emit(`stream:${params["streamId"]}`, params["event"] as VmEvent);
      }
      return;
    }
    const id = msg["id"];
    if (typeof id !== "number") return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (msg["error"]) {
      pending.reject(new RpcError("rpc", msg["error"] as JsonRpcError));
    } else {
      pending.resolve(msg["result"]);
    }
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.callRaw(method, params) as Promise<T>;
  }

  private callRaw(method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("not connected to the VM service"));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${this.callTimeoutMs}ms`));
      }, this.callTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  async listen(stream: string): Promise<void> {
    this.subscriptions.add(stream);
    if (this.isConnected()) await this.callRaw("streamListen", { streamId: stream });
  }

  async cancel(stream: string): Promise<void> {
    this.subscriptions.delete(stream);
    if (this.isConnected()) await this.callRaw("streamCancel", { streamId: stream });
  }

  async close(): Promise<void> {
    this.closedByUser = true;
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = undefined;
    await new Promise<void>((resolve) => {
      ws.once("close", () => resolve());
      ws.close();
      setTimeout(resolve, 2000);
    });
  }

  get userClosed(): boolean {
    return this.closedByUser;
  }
}
