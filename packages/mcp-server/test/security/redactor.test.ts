import { describe, expect, it } from "vitest";
import { Redactor } from "../../src/security/redactor.js";

describe("Redactor", () => {
  it("redacts bearer tokens and authorization headers in text", () => {
    const r = new Redactor(["(?i)(authorization\\s*[:=]\\s*)[^\\r\\n]+", "(?i)(bearer\\s+)[A-Za-z0-9._~+/=-]+"]);
    expect(r.redactText("Authorization: Bearer abc.def.ghi")).toContain("<redacted>");
    expect(r.redactText("Authorization: Bearer abc.def.ghi")).not.toContain("abc.def.ghi");
    expect(r.redactText("token=Bearer abc.def.ghi&x=1")).not.toContain("abc.def.ghi");
    expect(r.redactText("nothing secret here")).toBe("nothing secret here");
  });

  it("redacts sensitive keys in values", () => {
    const r = new Redactor([]);
    const out = r.redactValue({
      authorization: "Bearer x",
      nested: { password: "hunter2", token: "abc", safe: "hello" },
      list: [{ apiKey: "k" }],
    }) as Record<string, unknown>;
    expect(out["authorization"]).toBe("<redacted>");
    expect((out["nested"] as Record<string, unknown>)["password"]).toBe("<redacted>");
    expect((out["nested"] as Record<string, unknown>)["token"]).toBe("<redacted>");
    expect((out["nested"] as Record<string, unknown>)["safe"]).toBe("hello");
    expect(((out["list"] as Array<Record<string, unknown>>)[0])?.["apiKey"]).toBe("<redacted>");
  });

  it("redacts a literal secret wherever it appears", () => {
    const r = new Redactor([]);
    r.addSecret("tok.en+[1]");
    expect(r.redactText("payload token=tok.en+[1]&x=1")).toBe("payload token=<redacted>&x=1");
    // The pattern is literal: a near-miss value is untouched.
    expect(r.redactText("tokXen+[1]")).toBe("tokXen+[1]");
  });

  it("handles cyclic-free deep structures without touching plain values", () => {
    const r = new Redactor(["(?i)(secret=)\\w+"]);
    expect(r.redactValue({ a: 1, b: true, c: null, d: "secret=abc123" })).toEqual({
      a: 1,
      b: true,
      c: null,
      d: "secret=<redacted>",
    });
  });
});
