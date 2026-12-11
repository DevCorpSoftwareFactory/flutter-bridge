import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildServerEntry,
  globalConfigPath,
  hasServer,
  loadConfig,
  mergeServer,
  saveConfig,
} from "../src/opencode.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-open-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("OpenCode config", () => {
  it("computes the global config path", () => {
    expect(globalConfigPath("/home/u")).toBe(path.join("/home/u", ".config", "opencode", "opencode.json"));
  });

  it("builds a local entry with APP_DIR and optional gates", () => {
    const entry = buildServerEntry({
      projectDir: "/apps/demo",
      command: ["node", "/srv/index.js"],
      allowEval: true,
    });
    expect(entry.type).toBe("local");
    expect(entry.command).toEqual(["node", "/srv/index.js"]);
    expect(entry.environment).toEqual({ APP_DIR: "/apps/demo", BRIDGE_ALLOW_EVAL: "true" });
  });

  it("merges without dropping existing servers or unrelated keys", () => {
    const config = {
      theme: "dark",
      mcp: { servers: { other: { type: "local", command: ["x"] } } },
    };
    const merged = mergeServer(config, buildServerEntry({ projectDir: "/apps/demo", command: ["node", "i.js"] }));
    expect(merged["theme"]).toBe("dark");
    const servers = (merged["mcp"] as Record<string, unknown>)["servers"] as Record<string, unknown>;
    expect(servers["other"]).toBeDefined();
    expect(servers["flutter-bridge"]).toBeDefined();
    expect(hasServer(merged)).toBe(true);
  });

  it("creates mcp.servers when missing", () => {
    const merged = mergeServer({}, buildServerEntry({ projectDir: "/a", command: ["node", "i.js"] }));
    expect(hasServer(merged)).toBe(true);
  });

  it("loads a missing file as an empty config and round-trips", () => {
    const dir = tempDir();
    const file = path.join(dir, "nested", "opencode.json");
    expect(loadConfig(file)).toEqual({});
    const config = mergeServer({}, buildServerEntry({ projectDir: "/a", command: ["node", "i.js"] }));
    saveConfig(file, config);
    expect(hasServer(loadConfig(file))).toBe(true);
  });

  it("refuses invalid JSON instead of overwriting it", () => {
    const dir = tempDir();
    const file = path.join(dir, "opencode.json");
    fs.writeFileSync(file, "{ broken");
    expect(() => loadConfig(file)).toThrow(/invalid JSON/);
  });
});
