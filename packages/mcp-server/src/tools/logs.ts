import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SessionManager } from "../session/manager.js";
import { asBridgeError, errorMessage } from "../util/errors.js";
import { errorResult, jsonResult, textResult } from "./result.js";

const sessionId = z.string().optional().describe("Target session id (defaults to the most recently active session)");

export function registerLogsTools(server: McpServer, manager: SessionManager): void {
  server.registerTool(
    "logs_tail",
    {
      title: "Tail app logs",
      description:
        "Returns buffered logs from the app (print, debugPrint, developer.log, Flutter errors and structured bridge logs). Filter by level, tag or regex; use sinceSeq/nextSeq to page.",
      inputSchema: {
        sinceSeq: z.number().int().nonnegative().optional().describe("Only entries with seq greater than this (from a previous nextSeq)"),
        level: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).optional().describe("Minimum level"),
        tags: z.array(z.string()).optional().describe("Only entries with these tags"),
        regex: z.string().optional().describe("Case-insensitive regex over message/error"),
        limit: z.number().int().positive().optional().describe("Max entries (default 500, newest kept)"),
        sessionId,
      },
    },
    async ({ sinceSeq, level, tags, regex, limit, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const { entries, nextSeq } = session.logs.query({ sinceSeq, level, tags, regex, limit });
        return jsonResult({ entries, nextSeq }, `${entries.length} log entr${entries.length === 1 ? "y" : "ies"} (nextSeq ${nextSeq})`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "logs_errors",
    {
      title: "Recent errors",
      description: "Returns error/fatal log entries (uncaught exceptions, Flutter framework errors) since a cursor.",
      inputSchema: { sinceSeq: z.number().int().nonnegative().optional(), sessionId },
    },
    async ({ sinceSeq, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const { entries, nextSeq } = session.logs.query({ sinceSeq, level: "error" });
        return jsonResult({ entries, nextSeq }, `${entries.length} error entr${entries.length === 1 ? "y" : "ies"}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "logs_clear",
    {
      title: "Clear log buffer",
      description: "Clears the server-side log buffer for the session and the app's own log buffer (when the bridge is available).",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const cleared = session.logs.clear();
        const warnings: string[] = [];
        let appCleared: number | undefined;
        try {
          const data = await session.bridge.call("logs.clearLogs");
          const value = Number(data["cleared"]);
          if (Number.isFinite(value)) appCleared = value;
        } catch (error) {
          // Best effort: apps without the bridge keep only the server buffer,
          // but the caller must know the app-side buffer was not cleared.
          const message = `app buffer not cleared: ${errorMessage(error)}`;
          warnings.push(message);
          session.logs.add({ level: "warn", tag: "logs", message });
        }
        const suffix =
          appCleared !== undefined
            ? ` (${appCleared} in the app)`
            : warnings.length > 0
              ? ` (${warnings[0]})`
              : "";
        return textResult(`Cleared ${cleared} log entries${suffix}`, {
          cleared,
          ...(appCleared !== undefined ? { appCleared } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        });
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );
}
