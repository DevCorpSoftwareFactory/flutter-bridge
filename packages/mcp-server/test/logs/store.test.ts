import { describe, expect, it } from "vitest";
import { LogStore } from "../../src/logs/store.js";

describe("LogStore", () => {
  it("assigns increasing sequence numbers and timestamps", () => {
    const store = new LogStore(10);
    const a = store.add({ level: "info", tag: "t", message: "one" });
    const b = store.add({ level: "error", tag: "t", message: "two" });
    expect(a.seq).toBe(1);
    expect(b.seq).toBe(2);
    expect(a.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("queries since a cursor, by level, tag and regex", () => {
    const store = new LogStore(100);
    store.add({ level: "info", tag: "app", message: "hello" });
    store.add({ level: "error", tag: "http", message: "boom 500" });
    store.add({ level: "debug", tag: "app", message: "detail" });

    const after = store.query({ sinceSeq: 1 });
    expect(after.entries.map((e) => e.seq)).toEqual([2, 3]);
    expect(after.nextSeq).toBe(3);

    const errors = store.query({ level: "error" });
    expect(errors.entries).toHaveLength(1);
    expect(errors.entries[0]?.message).toBe("boom 500");

    const http = store.query({ tags: ["http"] });
    expect(http.entries).toHaveLength(1);

    const regex = store.query({ regex: "hello" });
    expect(regex.entries).toHaveLength(1);
  });

  it("keeps only the newest entries up to capacity", () => {
    const store = new LogStore(3);
    for (let i = 0; i < 5; i++) store.add({ level: "info", tag: "t", message: `m${i}` });
    const { entries } = store.query({});
    expect(entries.map((e) => e.message)).toEqual(["m2", "m3", "m4"]);
    expect(store.size()).toBe(3);
  });

  it("limits results to the newest N", () => {
    const store = new LogStore(100);
    for (let i = 0; i < 10; i++) store.add({ level: "info", tag: "t", message: `m${i}` });
    const { entries } = store.query({ limit: 3 });
    expect(entries.map((e) => e.message)).toEqual(["m7", "m8", "m9"]);
  });

  it("clears the buffer", () => {
    const store = new LogStore(10);
    store.add({ level: "info", tag: "t", message: "x" });
    expect(store.clear()).toBe(1);
    expect(store.size()).toBe(0);
  });
});
