import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SessionManager } from "../session/manager.js";
import type { FlutterSession } from "../session/session.js";
import type { Config } from "../config.js";
import { listFlutterDevices } from "../session/flutter_tool.js";
import { asBridgeError, errorMessage } from "../util/errors.js";
import { errorResult, jsonResult, textResult } from "./result.js";

const sessionId = z.string().optional().describe("Target session id (defaults to the most recently active session)");

/**
 * Removes a session whose launch/attach failed. The removal itself may fail
 * (a broken dispose), so the failure is logged on the session and returned so
 * the tool result can carry it as a warning instead of discarding it.
 */
async function removeFailedSession(
  manager: SessionManager,
  session: FlutterSession,
): Promise<string[]> {
  try {
    await manager.remove(session.id);
    return [];
  } catch (error) {
    const warning = `could not remove session ${session.id} after the failure: ${errorMessage(error)}`;
    session.logs.add({ level: "warn", tag: "session", message: warning });
    return [warning];
  }
}

export function registerSessionTools(server: McpServer, manager: SessionManager, config: Config): void {
  server.registerTool(
    "session_devices",
    {
      title: "List Flutter devices",
      description:
        "Lists devices and emulators available to the Flutter tool (flutter devices). Use before session_launch to pick a device id.",
      inputSchema: {},
    },
    async () => {
      try {
        // The machine protocol is only available while a flutter run process
        // is alive; otherwise discover devices with a one-shot flutter call.
        const tool = manager.list().find((session) => session.flutterTool?.running)?.flutterTool;
        const devices = tool?.running
          ? await tool.listDevices()
          : await listFlutterDevices({ flutterBin: config.flutterBin, appDir: config.appDir });
        return jsonResult(devices, `${devices.length} device(s) available`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "session_launch",
    {
      title: "Launch the Flutter app",
      description:
        "Starts the app with `flutter run --machine` (device, mode, flavor, dart-defines and entrypoint), discovers the VM service URI and connects. Creates a new session unless one is already running. Profile mode is read-only: UI, actions and state writes are debug-gated.",
      inputSchema: {
        deviceId: z.string().min(1).optional().describe("Target device id from session_devices"),
        appDir: z.string().min(1).optional().describe("Override the app directory (default: APP_DIR or cwd)"),
        mode: z.enum(["debug", "profile"]).optional().describe("Build mode (default: debug); profile disables mutating bridge ops"),
        flavor: z.string().min(1).optional().describe("Android/iOS build flavor (`--flavor`)"),
        dartDefines: z.array(z.string().min(1)).optional().describe("`--dart-define KEY=VALUE` entries, in order"),
        target: z.string().min(1).optional().describe("Entrypoint file (`-t`), e.g. lib/main_dev.dart"),
      },
    },
    async ({ deviceId, appDir, mode, flavor, dartDefines, target }) => {
      let warnings: string[] = [];
      try {
        const existing = manager.active();
        if (existing?.flutterTool?.running) {
          return errorResult("CONFLICT", "a flutter process is already running in the active session", {
            sessionId: existing.id,
          });
        }
        const session = manager.create({
          ...(deviceId ? { deviceId } : {}),
          ...(appDir ? { appDir } : {}),
          ...(mode ? { mode } : {}),
          ...(flavor ? { flavor } : {}),
          ...(dartDefines ? { dartDefines } : {}),
          ...(target ? { target } : {}),
        });
        try {
          await session.launch();
        } catch (err) {
          // A failed launch must not leave a phantom session as the default.
          warnings = await removeFailedSession(manager, session);
          throw err;
        }
        const status = await session.status();
        return textResult(
          `App launched and connected (session ${session.id}). VM service: ${status.vmServiceUri ?? "connected"}`,
          status,
        );
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message, warnings.length > 0 ? { warnings } : undefined);
      }
    },
  );

  server.registerTool(
    "session_attach",
    {
      title: "Attach to a running Flutter app",
      description:
        "Connects to an already running debug/profile session by VM service URI (from `flutter run` output or an IDE). Use when the app was started outside this server.",
      inputSchema: {
        vmServiceUri: z
          .string()
          .optional()
          .describe("VM service URI like http://127.0.0.1:51830/u37pq71Re0k=/ (default: VM_SERVICE_URI)"),
      },
    },
    async ({ vmServiceUri }) => {
      let warnings: string[] = [];
      try {
        const uri = vmServiceUri ?? config.vmServiceUri;
        const session = manager.create(uri ? { vmServiceUri: uri } : {});
        try {
          await session.attach(vmServiceUri);
        } catch (err) {
          warnings = await removeFailedSession(manager, session);
          throw err;
        }
        const status = await session.status();
        return textResult(`Attached (session ${session.id})`, status);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message, warnings.length > 0 ? { warnings } : undefined);
      }
    },
  );

  server.registerTool(
    "session_status",
    {
      title: "Session status",
      description:
        "Reports the active session: connection, VM service URI, isolates, DevTools URI, Flutter process and the installed bridge capabilities.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const status = await session.status();
        return textResult(
          status.connected
            ? `Connected to ${status.vmServiceUri ?? "VM service"} (session ${session.id})${status.bridge ? `; bridge ${status.bridge.bridge} protocol ${status.bridge.protocol}` : "; no flutter_dev_bridge in the app"}`
            : `Session ${session.id} is not connected`,
          status,
        );
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "session_list",
    {
      title: "List sessions",
      description: "Lists every session managed by this server with its connection state.",
      inputSchema: {},
    },
    async () => {
      const out = [];
      for (const session of manager.list()) {
        out.push(await session.status());
      }
      return jsonResult(out, `${out.length} session(s)`);
    },
  );

  server.registerTool(
    "session_hot_reload",
    {
      title: "Hot reload",
      description: "Hot reloads the app (keeps state). Uses the flutter tool when launched here, otherwise reloadSources on the VM.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const result = await session.hotReload();
        return textResult("Hot reload done", result);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "session_hot_restart",
    {
      title: "Hot restart",
      description: "Hot restarts the app (resets state). Requires a session launched by this server.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const result = await session.hotRestart();
        return textResult("Hot restart done", result);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "session_devtools_uri",
    {
      title: "DevTools URI",
      description: "Returns the DevTools URL for the current session (open it in a browser for the human DevTools UI).",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const uri = await session.devtoolsUri();
        if (!uri) return errorResult("NOT_FOUND", "no DevTools URI for this session");
        return textResult(`DevTools: ${uri}`, { uri });
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "session_stop",
    {
      title: "Stop session",
      description: "Stops the flutter process (if any), closes the VM connection and removes the session.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id ?? undefined);
        const target = id ?? session.id;
        const removed = await manager.remove(target);
        return textResult(removed ? `Session ${target} stopped` : `Session ${target} not found`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );
}
