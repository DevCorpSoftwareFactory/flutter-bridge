import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { diagnostic, type DiagnosticLevel } from "../util/diagnostics.js";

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
  maxReconnectAttempts?: number;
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
  private readonly maxReconnectAttempts: number;
  private connectPromise?: Promise<void>;
  private reconnectPromise?: Promise<void>;
  private reconnectTimer?: NodeJS.Timeout;
  private reconnectResolve?: () => void;

  constructor(
    private readonly uri: string,
    opts: VmClientOptions = {},
  ) {
    super();
    this.callTimeoutMs = opts.callTimeoutMs ?? 30000;
    this.maxConnectAttempts = opts.maxConnectAttempts ?? 5;
    this.maxReconnectAttempts = opts.maxReconnectAttempts ?? 10;
  }

  get wsUri(): string {
    return this.uri;
  }

  /** Publishes a best-effort failure without aborting the caller. */
  private diagnose(level: DiagnosticLevel, operation: string, message: string, error?: unknown): void {
    this.emit("diagnostic", diagnostic(level, operation, message, error));
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  async connect(): Promise<void> {
    this.closedByUser = false;
    if (this.isConnected()) return;
    if (this.connectPromise) return this.connectPromise;
    // A background reconnect may already be sleeping between attempts; wait
    // for it instead of opening a second socket.
    if (this.reconnectPromise) {
      await this.reconnectPromise;
      if (this.isConnected()) return;
    }
    this.connectPromise = this.connectWithRetries().finally(() => {
      this.connectPromise = undefined;
    });
    return this.connectPromise;
  }

  private async connectWithRetries(): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxConnectAttempts; attempt++) {
      try {
        await this.openOnce();
        await this.resubscribe();
        if (!this.isConnected()) throw new Error("connection closed during setup");
        this.emit("connected");
        return;
      } catch (err) {
        lastError = err;
        this.diagnose(
          "debug",
          "connect",
          `connect attempt ${attempt}/${this.maxConnectAttempts} failed`,
          err,
        );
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
        if (this.closedByUser) {
          ws.close();
          reject(new Error("VM service connection closed by the client"));
          return;
        }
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
        ws.on("close", () => this.onClose(ws));
        ws.on("error", (err) => this.emit("transportError", err));
        resolve();
      });
    });
  }

  private async resubscribe(): Promise<void> {
    for (const stream of this.subscriptions) {
      try {
        await this.callRaw("streamListen", { streamId: stream });
      } catch (err) {
        // Isolate streams may not be available until an isolate starts; the
        // subscription set is retried on the next reconnect. Record it so the
        // missing stream is visible instead of silently lost.
        this.diagnose("warn", "resubscribe", `could not resubscribe to the '${stream}' stream`, err);
      }
    }
  }

  private onClose(ws?: WebSocket): void {
    // Ignore the close of a socket that was already replaced by a reconnect
    // (but still settle pending calls when the current socket was cleared).
    if (ws && this.ws !== undefined && this.ws !== ws) return;
    const wasConnected = this.ws !== undefined;
    this.ws = undefined;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`VM service connection closed (request ${id})`));
      this.pending.delete(id);
    }
    if (wasConnected) this.emit("disconnected");
    if (!this.closedByUser) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closedByUser || this.ws || this.reconnectPromise) return;
    this.reconnectPromise = this.reconnectLoop().finally(() => {
      this.reconnectPromise = undefined;
    });
  }

  /**
   * Reconnects after an unexpected close with exponential backoff and
   * re-registers the streams the caller subscribed to. A user close stops it.
   */
  private async reconnectLoop(): Promise<void> {
    for (let attempt = 1; attempt <= this.maxReconnectAttempts; attempt++) {
      if (this.closedByUser || this.isConnected()) return;
      await this.wait(Math.min(5000, 200 * 2 ** (attempt - 1)));
      if (this.closedByUser) return;
      try {
        await this.openOnce();
        await this.resubscribe();
        if (!this.isConnected()) continue;
        this.emit("connected");
        return;
      } catch (err) {
        // Retry with the next backoff step; the attempt is recorded so a
        // flapping VM service leaves a trail.
        this.diagnose("debug", "reconnect", `reconnect attempt ${attempt}/${this.maxReconnectAttempts} failed`, err);
      }
    }
    if (!this.closedByUser) {
      this.diagnose("error", "reconnect", `could not reconnect after ${this.maxReconnectAttempts} attempts`);
      this.emit("reconnectFailed");
    }
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.reconnectResolve = resolve;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        this.reconnectResolve = undefined;
        resolve();
      }, ms);
    });
  }

  private async waitForConnection(): Promise<void> {
    if (this.isConnected()) return;
    if (this.closedByUser) throw new Error("VM service connection closed by the client");
    if (!this.connectPromise) this.scheduleReconnect();
    const pending = this.connectPromise ?? this.reconnectPromise;
    if (!pending) throw new Error("not connected to the VM service");
    await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`not connected to the VM service (reconnect timed out after ${this.callTimeoutMs}ms)`)),
          this.callTimeoutMs,
        );
        timer.unref?.();
      }),
    ]);
    if (!this.isConnected()) throw new Error("not connected to the VM service");
  }

  private onMessage(text: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch (err) {
      // A malformed frame is dropped (nothing else can be done with it), but
      // the loss must be visible. The payload is omitted so no app data leaks.
      this.diagnose("debug", "message", `ignored a non-JSON VM service frame (${text.length} bytes)`, err);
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

  private async callRaw(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.isConnected()) await this.waitForConnection();
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("not connected to the VM service");
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${this.callTimeoutMs}ms`));
      }, this.callTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }), (err) => {
        if (!err) return;
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      });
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
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.reconnectResolve?.();
    this.reconnectResolve = undefined;
    const ws = this.ws;
    this.ws = undefined;
    if (!ws) return;
    await new Promise<void>((resolve) => {
      ws.once("close", () => resolve());
      ws.close();
      setTimeout(resolve, 2000).unref?.();
    });
  }

  get userClosed(): boolean {
    return this.closedByUser;
  }
}
