import { describe, expect, it } from "vitest";
import { PayloadStore, payloadStore } from "../../src/tools/payloads.js";
import { jsonResult, MAX_INLINE_CHARS } from "../../src/tools/result.js";

describe("PayloadStore", () => {
  it("returns the exact text when all pages are concatenated", () => {
    const store = new PayloadStore(1000);
    const text = JSON.stringify({ rows: Array.from({ length: 300 }, (_, i) => ({ i, v: "x".repeat(20) })) });
    const stored = store.put(text);
    expect(stored.totalPages).toBeGreaterThan(1);

    let rebuilt = "";
    for (let page = 1; page <= stored.totalPages; page++) {
      const chunk = store.page(stored.id, page);
      expect(chunk).toBeDefined();
      rebuilt += chunk!.chunk;
      expect(chunk!.complete).toBe(page === stored.totalPages);
      expect(chunk!.nextPage).toBe(page === stored.totalPages ? null : page + 1);
    }
    expect(rebuilt).toBe(text);
  });

  it("rejects unknown ids and out-of-range pages", () => {
    const store = new PayloadStore(100);
    expect(store.page("pl_999", 1)).toBeUndefined();
    const stored = store.put("abc");
    expect(store.page(stored.id, 0)).toBeUndefined();
    expect(store.page(stored.id, 2)).toBeUndefined();
  });

  it("drops payloads and evicts the oldest beyond capacity", () => {
    const store = new PayloadStore(10, 2);
    const a = store.put("a".repeat(20));
    store.put("b".repeat(20));
    store.put("c".repeat(20));
    expect(store.size()).toBe(2);
    expect(store.page(a.id, 1)).toBeUndefined();
    const d = store.put("d");
    expect(store.drop(d.id)).toBe(true);
    expect(store.drop(d.id)).toBe(false);
  });
});

describe("jsonResult paging", () => {
  it("returns a paged envelope and reconstructs the full payload from all pages", () => {
    const big = { blob: "y".repeat(MAX_INLINE_CHARS + 50_000) };
    const first = jsonResult(big);
    const text = (first.content[0] as { text: string }).text;
    const envelope = JSON.parse(text) as {
      paged: boolean;
      payloadId: string;
      page: number;
      totalPages: number;
      chunk: string;
      nextPage: number | null;
      complete: boolean;
      totalChars: number;
    };
    expect(envelope.paged).toBe(true);
    expect(envelope.page).toBe(1);
    expect(envelope.complete).toBe(false);
    expect(envelope.nextPage).toBe(2);
    expect(envelope.totalChars).toBeGreaterThan(MAX_INLINE_CHARS);

    let rebuilt = envelope.chunk;
    for (let page = 2; page <= envelope.totalPages; page++) {
      const chunk = payloadStore.page(envelope.payloadId, page);
      expect(chunk).toBeDefined();
      rebuilt += chunk!.chunk;
    }
    expect(rebuilt).toBe(JSON.stringify(big, null, 2));
    expect(JSON.parse(rebuilt)).toEqual(big);
    payloadStore.drop(envelope.payloadId);
  });

  it("keeps normal payloads inline", () => {
    const result = jsonResult({ a: 1 }, "summary");
    const text = (result.content[0] as { text: string }).text;
    expect(text).toBe('summary\n\n{\n  "a": 1\n}');
  });
});
