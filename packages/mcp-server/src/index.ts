#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { LogStore } from "./logs/store.js";
import { ResourceStore } from "./resources/store.js";
import { Redactor } from "./security/redactor.js";
import { SessionManager } from "./session/manager.js";
import { createServer } from "./tools/index.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logs = new LogStore(config.logBufferSize);
  const resources = new ResourceStore(config.resourceDir);
  const redactor = new Redactor(config.redactPatterns);
  const manager = new SessionManager(config, logs, resources, redactor);

  const server = createServer(manager, config);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = async () => {
    try {
      await manager.disposeAll();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("close", () => void shutdown());
}

main().catch((err) => {
  console.error("flutter-bridge-mcp failed to start:", err);
  process.exit(1);
});
