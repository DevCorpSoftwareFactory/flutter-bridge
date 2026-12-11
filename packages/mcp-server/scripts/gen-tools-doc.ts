/**
 * Generates docs/TOOLS.md from the live MCP server so the reference cannot
 * drift from the registered tools.
 *
 * Run from packages/mcp-server:  npm run docs:tools
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { Redactor } from "../src/security/redactor.js";
import { SessionManager } from "../src/session/manager.js";
import { createServer } from "../src/tools/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const outputPath = path.resolve(here, "../../../docs/TOOLS.md");

const config = loadConfig();
const manager = new SessionManager(config, new Redactor(config.redactPatterns));
const server = createServer(manager, config);
const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "doc-generator", version: "0.0.1" });
await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
const { tools } = await client.listTools();

interface SchemaProperty {
  type?: string;
  description?: string;
  enum?: unknown[];
  anyOf?: SchemaProperty[];
  items?: SchemaProperty;
  properties?: Record<string, SchemaProperty>;
}

function typeOf(prop: SchemaProperty | undefined): string {
  if (!prop) return "any";
  if (prop.enum) return prop.enum.map((v) => `\`${String(v)}\``).join(" | ");
  if (prop.anyOf) {
    const parts = prop.anyOf.map((p) => typeOf(p)).filter((t) => t !== "null");
    return parts.join(" | ") || "any";
  }
  if (prop.type === "array") return `array<${typeOf(prop.items)}>`;
  if (prop.type === "object" && prop.properties) {
    const inner = Object.entries(prop.properties)
      .map(([k, v]) => `${k}: ${typeOf(v)}`)
      .join(", ");
    return `{ ${inner} }`;
  }
  return prop.type ?? "any";
}

const groups = new Map<string, Array<{ name: string; description: string; schema: Record<string, SchemaProperty> }>>();
const withSession: string[] = [];
const withoutSession: string[] = [];
for (const tool of tools) {
  const prefix = tool.name.split("_")[0] ?? "other";
  const list = groups.get(prefix) ?? [];
  const schema = ((tool.inputSchema ?? {}) as { properties?: Record<string, SchemaProperty> }).properties ?? {};
  const acceptsSession = "sessionId" in schema;
  delete schema["sessionId"]; // documented once, globally
  (acceptsSession ? withSession : withoutSession).push(tool.name);
  list.push({ name: tool.name, description: tool.description ?? "", schema });
  groups.set(prefix, list);
}

const lines: string[] = [];
lines.push("# flutter-bridge — MCP tool reference");
lines.push("");
lines.push("Generated from the running server (`npm run docs:tools`); do not edit by hand.");
lines.push("");
lines.push(`**${tools.length} tools** across ${groups.size} families.`);
lines.push("");
lines.push(
  `Tools that operate on a session accept an optional \`sessionId\` argument that targets a`,
);
lines.push("specific session (defaults to the most recently active one), so it is omitted from");
lines.push("each table below.");
lines.push("");
lines.push(
  `The ${withoutSession.length} global tools do not accept \`sessionId\`: ${withoutSession
    .sort()
    .map((name) => `\`${name}\``)
    .join(", ")}.`,
);
lines.push("");

const GROUP_TITLES: Record<string, string> = {
  session: "Session lifecycle",
  logs: "Logs",
  vm: "VM service",
  debug: "Debugger and evaluation",
  inspect: "Flutter inspector",
  bridge: "Bridge, UI, state, actions, flows and screens",
  ui: "UI interaction (bridge)",
  state: "State (bridge)",
  action: "Actions (bridge)",
  flow: "Flows (bridge)",
  frames: "Frame statistics (bridge)",
  net: "Network capture (bridge)",
  objects: "Object ids (bridge)",
  perf: "Performance and timeline",
  mem: "Memory and leaks",
  io: "dart:io extensions",
  toolchain: "Flutter toolchain",
};

for (const [prefix, list] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  lines.push(`## ${GROUP_TITLES[prefix] ?? prefix}`);
  lines.push("");
  for (const tool of list.sort((a, b) => a.name.localeCompare(b.name))) {
    lines.push(`### \`${tool.name}\``);
    lines.push("");
    lines.push(tool.description);
    lines.push("");
    const params = Object.entries(tool.schema);
    if (params.length === 0) {
      lines.push("_No parameters._");
    } else {
      lines.push("| Parameter | Type | Description |");
      lines.push("|---|---|---|");
      for (const [name, prop] of params) {
        const desc = (prop.description ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
        lines.push(`| \`${name}\` | ${typeOf(prop)} | ${desc} |`);
      }
    }
    lines.push("");
  }
}

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, lines.join("\n"));
console.log(`Wrote ${outputPath} (${tools.length} tools, ${groups.size} families)`);
process.exit(0);
