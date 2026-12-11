import path from "node:path";
import { isRecord, readJson, writeJson } from "./util.js";

export interface ServerEntry {
  type: "local";
  command: string[];
  environment?: Record<string, string>;
}

export function globalConfigPath(home: string): string {
  return path.join(home, ".config", "opencode", "opencode.json");
}

export function buildServerEntry(options: {
  projectDir: string;
  command: string[];
  allowEval?: boolean;
  allowStateWrite?: boolean;
}): ServerEntry {
  const environment: Record<string, string> = { APP_DIR: options.projectDir };
  if (options.allowEval) environment["BRIDGE_ALLOW_EVAL"] = "true";
  if (options.allowStateWrite) environment["BRIDGE_ALLOW_STATE_WRITE"] = "true";
  return { type: "local", command: options.command, environment };
}

/** Merges the server into an existing OpenCode config without dropping anything. */
export function mergeServer(config: unknown, entry: ServerEntry): Record<string, unknown> {
  const root = isRecord(config) ? structuredClone(config) : {};
  const mcp = isRecord(root["mcp"]) ? (root["mcp"] as Record<string, unknown>) : {};
  const servers = isRecord(mcp["servers"]) ? (mcp["servers"] as Record<string, unknown>) : {};
  servers["flutter-bridge"] = entry;
  mcp["servers"] = servers;
  root["mcp"] = mcp;
  return root;
}

export function hasServer(config: unknown): boolean {
  if (!isRecord(config)) return false;
  const mcp = config["mcp"];
  if (!isRecord(mcp)) return false;
  const servers = mcp["servers"];
  if (!isRecord(servers)) return false;
  return isRecord(servers["flutter-bridge"]);
}

export function loadConfig(file: string): Record<string, unknown> {
  try {
    const parsed = readJson(file);
    if (!isRecord(parsed)) throw new Error(`${file} does not contain a JSON object`);
    return parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

export function saveConfig(file: string, config: Record<string, unknown>): string | undefined {
  return writeJson(file, config);
}
