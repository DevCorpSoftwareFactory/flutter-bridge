import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SessionManager } from "../session/manager.js";
import type { Config } from "../config.js";
import { RpcError } from "../vm/client.js";
import { asBridgeError, errorMessage } from "../util/errors.js";
import { errorResult, jsonResult, textResult } from "./result.js";

const sessionId = z.string().optional().describe("Target session id (defaults to the most recently active session)");

export function registerVmTools(server: McpServer, manager: SessionManager, config: Config): void {
  server.registerTool(
    "vm_info",
    {
      title: "VM info",
      description: "Returns VM information: version, pid, all isolates with their runnable state, and the Dart/Flutter versions of the running app.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        const [info, version] = await Promise.all([vm.call("getVM", {}), vm.call("getVersion", {})]);
        return jsonResult({ vm: info, version }, "VM info");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "vm_isolates",
    {
      title: "List isolates",
      description: "Lists isolates of the running app with their pause state, libraries count and extension RPCs (useful to detect the bridge and inspector extensions).",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        const v = await vm.call<{ isolates?: Array<Record<string, unknown>> }>("getVM", {});
        const out = [];
        for (const iso of v.isolates ?? []) {
          if (iso["isSystemIsolate"]) {
            out.push({ id: iso["id"], name: iso["name"], isSystemIsolate: true });
            continue;
          }
          const full = await vm.call<Record<string, unknown>>("getIsolate", { isolateId: iso["id"] });
          const rpcs = (full["extensionRPCs"] as string[] | undefined) ?? [];
          out.push({
            id: iso["id"],
            name: iso["name"],
            pauseEvent: full["pauseEvent"],
            libraries: (full["libraries"] as unknown[] | undefined)?.length ?? 0,
            extensionRPCs: rpcs,
            hasBridge: rpcs.some((rpc) => rpc.startsWith("ext.flutter.bridge.")),
            hasInspector: rpcs.some((rpc) => rpc.startsWith("ext.flutter.inspector.")),
          });
        }
        return jsonResult(out, `${out.length} isolate(s)`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "vm_memory",
    {
      title: "Memory usage",
      description: "Returns heap/process memory usage: whole process and per-isolate group breakdown.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        const isolateId = await session.isolateId();
        const [process, isolate] = await Promise.all([
          vm.call("getProcessMemoryUsage", {}),
          vm.call("getMemoryUsage", { isolateId }),
        ]);
        return jsonResult({ process, isolate }, "Memory usage");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "vm_flags",
    {
      title: "VM flags",
      description: "Lists the VM flags of the running app with their values (getFlagList).",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const flags = await session.vmClient.call("getFlagList", {});
        return jsonResult(flags, "VM flags");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "vm_set_flag",
    {
      title: "Set a VM flag",
      description: "Sets a VM flag at runtime (e.g. verbose_gc). Use vm_flags first to see supported names.",
      inputSchema: {
        name: z.string().describe("Flag name"),
        value: z.string().describe("Flag value"),
        sessionId,
      },
    },
    async ({ name, value, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call<Record<string, unknown>>("setFlag", { name, value });
        if (res["type"] === "Error") {
          return errorResult("UNSUPPORTED", `the VM refused to set '${name}': ${String(res["message"] ?? "unknown reason")}`);
        }
        return textResult(`Flag ${name} set to ${value}`, res);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "vm_ports",
    {
      title: "Ports and microtasks",
      description: "Lists the isolate's open ports and queued microtasks (a growing microtask queue reveals pending work).",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        const isolateId = await session.isolateId();
        let microtasksError: string | undefined;
        const [ports, microtasks] = await Promise.all([
          vm.call("getPorts", { isolateId }),
          vm.call("getQueuedMicrotasks", { isolateId }).catch((error: unknown) => {
            // Older SDKs may not expose this RPC; keep the ports result but
            // report why the microtask queue is missing.
            microtasksError = `getQueuedMicrotasks failed: ${errorMessage(error)}`;
            session.logs.add({ level: "debug", tag: "vm", message: microtasksError });
            return undefined;
          }),
        ]);
        return jsonResult(
          {
            ports,
            microtasks,
            ...(microtasksError !== undefined ? { warnings: [microtasksError] } : {}),
          },
          "Ports and microtasks",
        );
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "vm_streams",
    {
      title: "Manage VM stream subscriptions",
      description:
        "Subscribes to (listen) or unsubscribes from (cancel) a Dart VM service stream (streamListen/streamCancel). Useful streams: Debug, GC, Profiler, Timeline, Extension, Logging, Isolate. Subscriptions made here are re-established automatically after a reconnect.",
      inputSchema: {
        stream: z.string().min(1).describe("VM stream id, e.g. Debug, GC, Profiler, Timeline, Extension, Logging or Isolate"),
        action: z.enum(["listen", "cancel"]).describe("Subscribe (listen) or unsubscribe (cancel)"),
        sessionId,
      },
    },
    async ({ stream, action, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        let note: string | undefined;
        try {
          if (action === "listen") await vm.listen(stream);
          else await vm.cancel(stream);
        } catch (err) {
          // 103 = stream already subscribed, 104 = stream not subscribed.
          // These are expected states, not failures; surface them as a note.
          const code = rpcErrorCode(err);
          if (action === "listen" && code === 103) note = `already subscribed to the '${stream}' stream`;
          else if (action === "cancel" && code === 104) note = `was not subscribed to the '${stream}' stream`;
          else throw err;
        }
        return jsonResult(
          { stream, action, subscribed: action === "listen", ...(note !== undefined ? { note } : {}) },
          `${action === "listen" ? "Listening to" : "Cancelled"} VM stream ${stream}`,
        );
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "vm_set_name",
    {
      title: "Rename the VM or an isolate",
      description:
        "Changes the debugging name shown in DevTools and debug output: setName for the isolate when isolateId is given, or setVMName for the whole VM otherwise.",
      inputSchema: {
        name: z.string().min(1).describe("New debugging name"),
        isolateId: z.string().optional().describe("Isolate id (from vm_isolates). Omit to rename the VM itself"),
        sessionId,
      },
    },
    async ({ name, isolateId, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        if (isolateId !== undefined) {
          const res = await vm.call("setName", { isolateId, name });
          return jsonResult({ target: "isolate", isolateId, name, result: res }, `Renamed isolate ${isolateId} to ${name}`);
        }
        const res = await vm.call("setVMName", { name });
        return jsonResult({ target: "vm", name, result: res }, `Renamed the VM to ${name}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "vm_eval",
    {
      title: "Evaluate Dart code",
      description:
        "Evaluates a Dart expression in the running app (VM evaluate RPC). Powerful and dangerous: disabled unless BRIDGE_ALLOW_EVAL=true. The expression runs in the library scope you pass.",
      inputSchema: {
        expression: z.string().describe("Dart expression, e.g. 'WidgetsBinding.instance.platformDispatcher.textScaleFactor'"),
        libraryId: z
          .string()
          .optional()
          .describe("Library id to evaluate in (from debug_scripts). Defaults to the root library of the main isolate."),
        sessionId,
      },
    },
    async ({ expression, libraryId, sessionId: id }) => {
      try {
        if (!config.allowEval) {
          return errorResult(
            "DISABLED",
            "vm_eval is disabled by default because it executes arbitrary code in the app; set BRIDGE_ALLOW_EVAL=true to enable it",
          );
        }
        const session = manager.get(id);
        const vm = session.vmClient;
        const isolateId = await session.isolateId();
        const target = libraryId ?? (await rootLibraryId(vm, isolateId));
        const res = await vm.call("evaluate", { isolateId, targetId: target, expression });
        return jsonResult(res, `Evaluated: ${expression}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );
}

function rpcErrorCode(err: unknown): number | undefined {
  return err instanceof RpcError ? err.rpc.code : undefined;
}

export async function rootLibraryId(vm: { call: (m: string, p: Record<string, unknown>) => Promise<unknown> }, isolateId: string): Promise<string> {
  const isolate = await vm.call("getIsolate", { isolateId }) as Record<string, unknown>;
  const rootLib = isolate["rootLib"] as Record<string, unknown> | undefined;
  if (rootLib && typeof rootLib["id"] === "string") return rootLib["id"];
  const libraries = (isolate["libraries"] as Array<Record<string, unknown>> | undefined) ?? [];
  const first = libraries[0];
  if (first && typeof first["id"] === "string") return first["id"];
  throw new Error("could not determine a library to evaluate in");
}
