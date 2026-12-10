export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export interface LogEntry {
  seq: number;
  ts: string;
  level: LogLevel;
  tag: string;
  message: string;
  error?: string;
  stack?: string;
}

export interface LogQuery {
  sinceSeq?: number;
  level?: LogLevel;
  tags?: string[];
  regex?: string;
  limit?: number;
}

const LEVEL_ORDER: Record<LogLevel, number> = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
  fatal: 5,
};

export class LogStore {
  private readonly entries: LogEntry[] = [];
  private nextSeq = 1;

  constructor(private readonly capacity = 10000) {}

  add(entry: Omit<LogEntry, "seq" | "ts"> & { ts?: string }): LogEntry {
    const full: LogEntry = {
      seq: this.nextSeq++,
      ts: entry.ts ?? new Date().toISOString(),
      level: entry.level,
      tag: entry.tag,
      message: entry.message,
      ...(entry.error !== undefined ? { error: entry.error } : {}),
      ...(entry.stack !== undefined ? { stack: entry.stack } : {}),
    };
    this.entries.push(full);
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
    return full;
  }

  query(q: LogQuery = {}): { entries: LogEntry[]; nextSeq: number } {
    let items = this.entries;
    if (q.sinceSeq !== undefined) items = items.filter((e) => e.seq > q.sinceSeq!);
    if (q.level) {
      const min = LEVEL_ORDER[q.level];
      items = items.filter((e) => LEVEL_ORDER[e.level] >= min);
    }
    if (q.tags && q.tags.length > 0) {
      const tags = new Set(q.tags);
      items = items.filter((e) => tags.has(e.tag));
    }
    if (q.regex) {
      const re = new RegExp(q.regex, "i");
      items = items.filter((e) => re.test(e.message) || (e.error !== undefined && re.test(e.error)));
    }
    const limit = q.limit && q.limit > 0 ? q.limit : 500;
    const sliced = items.slice(-limit);
    return { entries: sliced, nextSeq: this.nextSeq - 1 };
  }

  clear(): number {
    const n = this.entries.length;
    this.entries.length = 0;
    return n;
  }

  size(): number {
    return this.entries.length;
  }
}
