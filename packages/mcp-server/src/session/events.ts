/** One bridge push event (`ext.flutter.bridge.event`) kept per session. */
export interface BridgeEventRecord {
  /** Server-side cursor: monotonic per session, independent of the app seq. */
  seq: number;
  type: string;
  ts: string;
  payload: unknown;
}

export interface BridgeEventQuery {
  sinceSeq?: number;
  types?: string[];
  limit?: number;
}

/** Raw event fields accepted from the app before the ring assigns a cursor. */
export interface BridgeEventInput {
  type: string;
  ts?: string;
  payload?: unknown;
}

const DEFAULT_LIMIT = 200;

/**
 * Bounded ring buffer of bridge push events. The app only posts events for
 * watched types (frame/state/net/log), but flow events are forced, so the
 * buffer is the only way to observe them after the fact.
 */
export class BridgeEventRing {
  private readonly records: BridgeEventRecord[] = [];
  private next = 1;

  constructor(private readonly capacity = 1000) {}

  /** Cursor of the most recent record (0 when nothing was recorded yet). */
  get nextSeq(): number {
    return this.next - 1;
  }

  push(input: BridgeEventInput): BridgeEventRecord {
    const record: BridgeEventRecord = {
      seq: this.next++,
      type: input.type,
      ts: input.ts ?? new Date().toISOString(),
      payload: input.payload ?? null,
    };
    this.records.push(record);
    if (this.records.length > this.capacity) {
      this.records.splice(0, this.records.length - this.capacity);
    }
    return record;
  }

  query(q: BridgeEventQuery = {}): { events: BridgeEventRecord[]; nextSeq: number } {
    let items = this.records;
    if (q.sinceSeq !== undefined) items = items.filter((e) => e.seq > q.sinceSeq!);
    if (q.types && q.types.length > 0) {
      const types = new Set(q.types);
      items = items.filter((e) => types.has(e.type));
    }
    const limit = q.limit && q.limit > 0 ? q.limit : DEFAULT_LIMIT;
    return { events: items.slice(-limit), nextSeq: this.nextSeq };
  }
}
