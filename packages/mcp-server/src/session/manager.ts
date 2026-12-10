import type { Config } from "../config.js";
import type { LogStore } from "../logs/store.js";
import type { ResourceStore } from "../resources/store.js";
import type { Redactor } from "../security/redactor.js";
import { FlutterSession } from "./session.js";
import { BridgeError } from "../util/errors.js";

/**
 * Owns every live session of the server. Tools may target a specific
 * sessionId; by default they use the most recently active session.
 */
export class SessionManager {
  private readonly sessions = new Map<string, FlutterSession>();
  private activeId?: string;
  private counter = 0;

  constructor(
    private readonly config: Config,
    private readonly logs: LogStore,
    private readonly resources: ResourceStore,
    private readonly redactor: Redactor,
  ) {}

  private deps() {
    return { config: this.config, logs: this.logs, resources: this.resources, redactor: this.redactor };
  }

  create(existingVmUri?: string): FlutterSession {
    const id = `session_${++this.counter}`;
    const session = new FlutterSession(id, this.deps(), existingVmUri);
    this.sessions.set(id, session);
    this.activeId = id;
    return session;
  }

  get(sessionId?: string): FlutterSession {
    const id = sessionId ?? this.activeId;
    if (!id) throw new BridgeError("NOT_FOUND", "no session yet: call session_launch or session_attach first");
    const session = this.sessions.get(id);
    if (!session) throw new BridgeError("NOT_FOUND", `unknown session '${id}'`, { sessions: [...this.sessions.keys()] });
    this.activeId = id;
    return session;
  }

  active(): FlutterSession | undefined {
    return this.activeId ? this.sessions.get(this.activeId) : undefined;
  }

  list(): FlutterSession[] {
    return [...this.sessions.values()];
  }

  async remove(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    await session.dispose();
    this.sessions.delete(sessionId);
    if (this.activeId === sessionId) {
      this.activeId = this.sessions.size > 0 ? [...this.sessions.keys()].pop() : undefined;
    }
    return true;
  }

  async disposeAll(): Promise<void> {
    for (const id of [...this.sessions.keys()]) {
      await this.remove(id);
    }
  }
}
