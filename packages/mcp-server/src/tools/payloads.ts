/**
 * In-memory store for oversized tool payloads.
 *
 * A single MCP message must stay below the transport limit, so a large result
 * is stored whole and returned in ordered pages. Nothing is truncated: pages
 * concatenated in order reconstruct the exact JSON text.
 */
export interface StoredPayload {
  id: string;
  text: string;
  createdAt: number;
  totalChars: number;
  pageSize: number;
  totalPages: number;
}

export interface PayloadPage {
  payloadId: string;
  page: number;
  totalPages: number;
  totalChars: number;
  chunk: string;
  nextPage: number | null;
  complete: boolean;
}

export class PayloadStore {
  private readonly entries = new Map<string, StoredPayload>();
  private counter = 0;

  constructor(
    private readonly pageSize = 400_000,
    private readonly maxEntries = 20,
    private readonly ttlMs = 10 * 60 * 1000,
  ) {}

  put(text: string): StoredPayload {
    this.sweep();
    if (this.entries.size >= this.maxEntries) {
      const oldest = [...this.entries.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (oldest) this.entries.delete(oldest.id);
    }
    const id = `pl_${++this.counter}`;
    const entry: StoredPayload = {
      id,
      text,
      createdAt: Date.now(),
      totalChars: text.length,
      pageSize: this.pageSize,
      totalPages: Math.max(1, Math.ceil(text.length / this.pageSize)),
    };
    this.entries.set(id, entry);
    return entry;
  }

  page(id: string, page: number): PayloadPage | undefined {
    this.sweep();
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (page < 1 || page > entry.totalPages) return undefined;
    const start = (page - 1) * entry.pageSize;
    return {
      payloadId: id,
      page,
      totalPages: entry.totalPages,
      totalChars: entry.totalChars,
      chunk: entry.text.slice(start, start + entry.pageSize),
      nextPage: page < entry.totalPages ? page + 1 : null,
      complete: page === entry.totalPages,
    };
  }

  drop(id: string): boolean {
    return this.entries.delete(id);
  }

  size(): number {
    return this.entries.size;
  }

  private sweep(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [id, entry] of this.entries) {
      if (entry.createdAt < cutoff) this.entries.delete(id);
    }
  }
}

/** One store per MCP server process. Page size stays well under the inline cap. */
export const payloadStore = new PayloadStore(250_000);
