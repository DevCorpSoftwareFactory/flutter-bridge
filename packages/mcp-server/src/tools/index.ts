import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "../session/manager.js";
import type { Config } from "../config.js";
import { registerSessionTools } from "./session.js";
import { registerVmTools } from "./vm.js";
import { registerLogsTools } from "./logs.js";
import { registerInspectTools } from "./inspect.js";
import { registerDebugTools } from "./debug.js";
import { registerBridgeTools } from "./bridge.js";
import { registerPerfTools } from "./perf.js";
import { registerMemoryTools } from "./memory.js";
import { registerDartIoTools, registerToolchainTools } from "./io.js";
import { registerPayloadTools } from "./payloads_tools.js";

export function createServer(manager: SessionManager, config: Config): McpServer {
  const server = new McpServer({ name: "flutter-bridge", version: "0.1.0" });
  registerSessionTools(server, manager, config);
  registerLogsTools(server, manager);
  registerVmTools(server, manager, config);
  registerInspectTools(server, manager);
  registerDebugTools(server, manager, config);
  registerBridgeTools(server, manager, config);
  registerPerfTools(server, manager);
  registerMemoryTools(server, manager);
  registerDartIoTools(server, manager);
  registerToolchainTools(server, manager, config);
  registerPayloadTools(server);
  return server;
}
