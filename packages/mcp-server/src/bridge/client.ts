import { BridgeError, errorMessage } from "../util/errors.js";
import type { VmClient } from "../vm/client.js";

export interface BridgeEnvelope {
  v: number;
  id?: string;
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
  meta?: Record<string, unknown>;
}

export interface BridgePing {
  protocol: string;
  bridge: string;
  flutter?: string;
  dart?: string;
  mode?: string;
  capabilities: string[];
  limits?: Record<string, unknown>;
}

/**
 * Client for the in-app flutter_dev_bridge package: calls
 * ext.flutter.bridge.<domain>.<op> with a JSON payload and decodes the
 * envelope defined in docs/BRIDGE_PROTOCOL.md.
 */
export class BridgeClient {
  private pingCache?: BridgePing;

  constructor(
    private readonly vm: VmClient,
    private readonly isolate: () => Promise<string>,
    private readonly authToken?: string,
  ) {}

  async ping(force = false): Promise<BridgePing> {
    if (this.pingCache && !force) return this.pingCache;
    // The VM service URI can be available before the Dart isolate finished
    // registering service extensions, so the first ping may find the method
    // missing. Retry briefly instead of failing the whole session.
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await this.call("core.ping", {});
        this.pingCache = res as unknown as BridgePing;
        return this.pingCache;
      } catch (err) {
        lastError = err;
        const message = err instanceof Error ? err.message : String(err);
        if (!/Unknown method|not found|not registered/i.test(message)) throw err;
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
    throw lastError;
  }

  invalidate(): void {
    this.pingCache = undefined;
  }

  async callRaw(op: string, args: Record<string, unknown> = {}): Promise<BridgeEnvelope> {
    const isolateId = await this.isolate();
    // The bridge token is a per-call shared secret (docs/BRIDGE_PROTOCOL.md
    // §3.1): it travels inside the payload, never in the service-extension
    // parameters, and is scrubbed from anything this client reports.
    const payload = JSON.stringify({
      v: 1,
      args,
      ...(this.authToken !== undefined ? { token: this.authToken } : {}),
    });
    let res: Record<string, unknown>;
    try {
      res = await this.vm.call<Record<string, unknown>>(`ext.flutter.bridge.${op}`, {
        isolateId,
        payload,
      });
    } catch (error) {
      if (error instanceof BridgeError) throw this.scrubError(error);
      throw this.scrubError(new BridgeError("INTERNAL", errorMessage(error)));
    }
    const raw = res["result"];
    if (typeof raw !== "string") {
      throw new BridgeError("INTERNAL", `bridge op ${op} returned a non-string result`);
    }
    let envelope: BridgeEnvelope;
    try {
      envelope = JSON.parse(raw) as BridgeEnvelope;
    } catch {
      throw new BridgeError("INTERNAL", `bridge op ${op} returned invalid JSON: ${this.scrub(raw.slice(0, 200))}`);
    }
    if (!envelope.ok) {
      const err = envelope.error;
      throw this.scrubError(
        new BridgeError(err?.code ?? "INTERNAL", err?.message ?? `bridge op ${op} failed`, err?.details),
      );
    }
    return envelope;
  }

  async call(op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const envelope = await this.callRaw(op, args);
    return envelope.data ?? {};
  }

  async requireCapability(capability: string): Promise<void> {
    const ping = await this.ping();
    if (!ping.capabilities.includes(capability)) {
      throw new BridgeError(
        "UNSUPPORTED",
        `the app's flutter_dev_bridge does not enable capability '${capability}' (enabled: ${ping.capabilities.join(", ") || "none"})`,
      );
    }
  }

  /** Replaces the token in text so a VM or app error cannot leak it. */
  private scrub(text: string): string {
    if (this.authToken === undefined || this.authToken.length === 0) return text;
    return text.split(this.authToken).join("<redacted>");
  }

  /** Scrubs the message and details of an error before it reaches a caller. */
  private scrubError(error: BridgeError): BridgeError {
    if (this.authToken === undefined || this.authToken.length === 0) return error;
    return new BridgeError(error.code, this.scrub(error.message), this.scrubValue(error.details) as Record<string, unknown> | undefined);
  }

  private scrubValue(value: unknown, depth = 0): unknown {
    if (depth > 20 || value === null || value === undefined) return value;
    if (typeof value === "string") return this.scrub(value);
    if (Array.isArray(value)) return value.map((item) => this.scrubValue(item, depth + 1));
    if (typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, item]) => [this.scrub(key), this.scrubValue(item, depth + 1)]),
      );
    }
    return value;
  }
}
