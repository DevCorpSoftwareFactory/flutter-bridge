import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SessionManager } from "../session/manager.js";
import type { Config } from "../config.js";
import { asBridgeError, BridgeError } from "../util/errors.js";
import { errorResult, jsonResult, textResult } from "./result.js";

const sessionId = z.string().optional().describe("Target session id (defaults to the most recently active session)");

export function registerDebugTools(server: McpServer, manager: SessionManager, config: Config): void {
  server.registerTool(
    "debug_pause",
    {
      title: "Pause the app",
      description: "Pauses the main isolate (the VM stops executing Dart).",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call("pause", { isolateId: await session.isolateId() });
        return jsonResult(res, "Isolate paused");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_resume",
    {
      title: "Resume the app",
      description: "Resumes the main isolate after a pause or breakpoint.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call("resume", { isolateId: await session.isolateId() });
        return jsonResult(res, "Isolate resumed");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_add_breakpoint",
    {
      title: "Add a breakpoint",
      description:
        "Adds a breakpoint by script URI and line, or at the entry of a function. Returns the breakpoint id.",
      inputSchema: {
        scriptUri: z.string().optional().describe("Script URI like package:my_app/main.dart"),
        line: z.number().int().positive().optional().describe("Line number (1-based)"),
        functionId: z.string().optional().describe("Function id to break at entry instead of script/line"),
        sessionId,
      },
    },
    async ({ scriptUri, line, functionId, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        const isolateId = await session.isolateId();
        if (functionId) {
          const res = await vm.call("addBreakpointAtEntry", { isolateId, functionId });
          return jsonResult(res, "Breakpoint set at function entry");
        }
        if (!scriptUri || !line) {
          return errorResult("BAD_REQUEST", "provide either functionId, or scriptUri and line");
        }
        const res = await vm.call("addBreakpointWithScriptUri", { isolateId, scriptUri, line });
        return jsonResult(res, "Breakpoint set");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_remove_breakpoint",
    {
      title: "Remove a breakpoint",
      description: "Removes a breakpoint by its id.",
      inputSchema: { breakpointId: z.string(), sessionId },
    },
    async ({ breakpointId, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call("removeBreakpoint", {
          isolateId: await session.isolateId(),
          breakpointId,
        });
        return jsonResult(res, "Breakpoint removed");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_stack",
    {
      title: "Stack trace",
      description: "Returns the current stack of the paused isolate, with frames, functions, scripts and line numbers.",
      inputSchema: { limit: z.number().int().positive().optional(), sessionId },
    },
    async ({ limit, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call("getStack", {
          isolateId: await session.isolateId(),
          ...(limit ? { limit } : {}),
        });
        return jsonResult(res, "Stack");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_eval",
    {
      title: "Evaluate in the app",
      description:
        "Evaluates a Dart expression in the currently paused frame (or at top level when running). Disabled unless BRIDGE_ALLOW_EVAL=true. Use it to read variables or call getters.",
      inputSchema: {
        expression: z.string(),
        frameIndex: z.number().int().nonnegative().optional().describe("Frame to evaluate in (requires a paused stack)"),
        sessionId,
      },
    },
    async ({ expression, frameIndex, sessionId: id }) => {
      try {
        if (!config.allowEval) {
          return errorResult(
            "DISABLED",
            "debug_eval is disabled by default because it executes arbitrary code in the app; set BRIDGE_ALLOW_EVAL=true to enable it",
          );
        }
        const session = manager.get(id);
        const vm = session.vmClient;
        const isolateId = await session.isolateId();
        if (frameIndex !== undefined) {
          const stack = await vm.call<{ frames?: Array<Record<string, unknown>> }>("getStack", { isolateId, limit: frameIndex + 1 });
          const frame = stack.frames?.[frameIndex];
          if (!frame) return errorResult("NOT_FOUND", `no frame at index ${frameIndex}`);
          const res = await vm.call("evaluateInFrame", { isolateId, frameIndex, expression });
          return jsonResult(res, `Evaluated in frame ${frameIndex}: ${expression}`);
        }
        const isolate = await vm.call<Record<string, unknown>>("getIsolate", { isolateId });
        const rootLib = isolate["rootLib"] as Record<string, unknown> | undefined;
        const targetId = String(rootLib?.["id"] ?? (isolate["libraries"] as Array<Record<string, unknown>>)[0]?.["id"]);
        const res = await vm.call("evaluate", { isolateId, targetId, expression });
        return jsonResult(res, `Evaluated: ${expression}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_instances",
    {
      title: "Instances of a class",
      description:
        "Lists live instances of a class (getInstances). Find classes by name with `className: 'CartModel'` after listing classes via the library id, or pass classId directly.",
      inputSchema: {
        classId: z.string().optional().describe("Class id (from a library or getObject)"),
        className: z.string().optional().describe("Class name to resolve from the isolate's root library"),
        limit: z.number().int().positive().optional(),
        includeSubclasses: z.boolean().optional(),
        sessionId,
      },
    },
    async ({ classId, className, limit, includeSubclasses, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        const isolateId = await session.isolateId();
        let target = classId;
        if (!target) {
          if (!className) return errorResult("BAD_REQUEST", "provide classId or className");
          target = await resolveClassId(vm, isolateId, className);
        }
        const res = await vm.call("getInstances", {
          isolateId,
          objectId: target,
          limit: limit ?? 50,
          includeSubclasses: includeSubclasses ?? false,
        });
        return jsonResult(res, "Instances");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_scripts",
    {
      title: "Scripts and libraries",
      description: "Lists the scripts of the app (URIs and ids) so breakpoints and evaluation can target them.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call("getScripts", { isolateId: await session.isolateId() });
        return jsonResult(res, "Scripts");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_source_report",
    {
      title: "Coverage report",
      description:
        "Returns a source report for the isolate: coverage (hit/missed lines per script), possible breakpoints or branch coverage.",
      inputSchema: {
        kind: z.enum(["coverage", "possibleBreakpoints", "branchCoverage"]).optional(),
        scriptId: z.string().optional().describe("Restrict to one script id (from debug_scripts)"),
        sessionId,
      },
    },
    async ({ kind, scriptId, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const reportKind =
          kind === "possibleBreakpoints" ? "PossibleBreakpoints" : kind === "branchCoverage" ? "BranchCoverage" : "Coverage";
        const res = await session.vmClient.call("getSourceReport", {
          isolateId: await session.isolateId(),
          reports: [reportKind],
          ...(scriptId ? { scriptId } : {}),
        });
        return jsonResult(res, "Source report");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_set_pause_mode",
    {
      title: "Isolate pause mode",
      description:
        "Sets when the isolate pauses on exceptions: none, unhandled or all (setIsolatePauseMode).",
      inputSchema: { mode: z.enum(["none", "unhandled", "all"]), sessionId },
    },
    async ({ mode, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call("setIsolatePauseMode", {
          isolateId: await session.isolateId(),
          exceptionPauseMode: pauseMode(mode),
        });
        return jsonResult(res, `Isolate pause mode: ${mode}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_set_exception_mode",
    {
      title: "Exception pause mode (legacy)",
      description:
        "Sets when the VM pauses on thrown exceptions: none, unhandled or all (setExceptionPauseMode). Kept separate from debug_set_pause_mode because it targets the deprecated, exception-specific RPC.",
      inputSchema: { mode: z.enum(["none", "unhandled", "all"]), sessionId },
    },
    async ({ mode, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call("setExceptionPauseMode", {
          isolateId: await session.isolateId(),
          mode: pauseMode(mode),
        });
        return jsonResult(res, `Exception pause mode: ${mode}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_list_breakpoints",
    {
      title: "List breakpoints",
      description: "Lists the breakpoints currently set in the isolate (the breakpoints field of getIsolate).",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const isolate = await session.vmClient.call<Record<string, unknown>>("getIsolate", {
          isolateId: await session.isolateId(),
        });
        const breakpoints = (isolate["breakpoints"] as unknown[] | undefined) ?? [];
        return jsonResult({ breakpoints, count: breakpoints.length }, `${breakpoints.length} breakpoint(s)`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_pause_event",
    {
      title: "Isolate pause event",
      description:
        "Returns the event that describes why the isolate is paused (breakpoint, exception, interrupt, exit, …) via getIsolatePauseEvent.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const event = await session.vmClient.call("getIsolatePauseEvent", {
          isolateId: await session.isolateId(),
        });
        return jsonResult(event, "Isolate pause event");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_object",
    {
      title: "Inspect an object",
      description:
        "Returns a VM object by id: instances show their fields, lists/maps/strings can be paginated with offset and count (getObject).",
      inputSchema: {
        objectId: z.string().min(1).describe("Object id (from debug_instances, debug_eval, debug_object fields, …)"),
        offset: z.number().int().nonnegative().optional().describe("Start index for indexable objects"),
        count: z.number().int().positive().optional().describe("Maximum number of elements to return"),
        sessionId,
      },
    },
    async ({ objectId, offset, count, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call("getObject", {
          isolateId: await session.isolateId(),
          objectId,
          ...(offset !== undefined ? { offset } : {}),
          ...(count !== undefined ? { count } : {}),
        });
        return jsonResult(res, `Object ${objectId}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_invoke",
    {
      title: "Invoke a method",
      description:
        "Invokes a regular method (not a getter, setter or constructor) on an object, class or library by selector, with optional argument object ids (invoke). Does not evaluate source code and is not gated by BRIDGE_ALLOW_EVAL.",
      inputSchema: {
        targetId: z.string().min(1).describe("Receiver object id, class id or library id"),
        selector: z.string().min(1).describe("Method name, e.g. toString or add"),
        argumentIds: z.array(z.string()).optional().describe("Object ids of the positional arguments"),
        sessionId,
      },
    },
    async ({ targetId, selector, argumentIds, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call<Record<string, unknown>>("invoke", {
          isolateId: await session.isolateId(),
          targetId,
          selector,
          argumentIds: argumentIds ?? [],
        });
        const type = res["type"];
        if (type === "@Error" || type === "Error") {
          return errorResult("BAD_REQUEST", `invoke ${selector} on ${targetId} failed`, res);
        }
        return jsonResult(res, `Invoked ${selector} on ${targetId}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_kill_isolate",
    {
      title: "Kill an isolate",
      description:
        "Kills an isolate as Isolate.kill(IMMEDIATE) would (kill). Defaults to the main isolate; killing it terminates the running app.",
      inputSchema: {
        isolateId: z.string().optional().describe("Isolate id (from vm_isolates). Defaults to the main isolate"),
        sessionId,
      },
    },
    async ({ isolateId, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const target = isolateId ?? (await session.isolateId());
        const res = await session.vmClient.call("kill", { isolateId: target });
        session.bridge.invalidate();
        return jsonResult(res, `Isolate ${target} killed`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "debug_set_library_debuggable",
    {
      title: "Set library debuggability",
      description:
        "Enables or disables breakpoints and stepping for one library (setLibraryDebuggable). Useful to mute framework or dependency code while debugging.",
      inputSchema: {
        libraryId: z.string().min(1).describe("Library id (from getIsolate libraries or debug_scripts)"),
        debuggable: z.boolean().describe("true to allow breakpoints/stepping in the library, false to disable them"),
        sessionId,
      },
    },
    async ({ libraryId, debuggable, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call("setLibraryDebuggable", {
          isolateId: await session.isolateId(),
          libraryId,
          isDebuggable: debuggable,
        });
        return jsonResult(
          { libraryId, debuggable, result: res },
          `Library ${libraryId} is now ${debuggable ? "debuggable" : "not debuggable"}`,
        );
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );
}

function pauseMode(mode: "none" | "unhandled" | "all"): "None" | "Unhandled" | "All" {
  return mode === "none" ? "None" : mode === "unhandled" ? "Unhandled" : "All";
}

interface ClassListEntry extends Record<string, unknown> {
  id?: unknown;
  name?: unknown;
  library?: { uri?: unknown };
  isSystem?: unknown;
}

function isSystemClass(entry: ClassListEntry): boolean {
  if (entry["isSystem"] === true) return true;
  const uri = String(entry.library?.uri ?? "");
  return uri.startsWith("dart:");
}

/**
 * Resolves a class name through getClassList. This deliberately never uses
 * the VM `evaluate` RPC: class lookup must work even when BRIDGE_ALLOW_EVAL
 * is false.
 */
async function resolveClassId(
  vm: { call: (m: string, p: Record<string, unknown>) => Promise<unknown> },
  isolateId: string,
  className: string,
): Promise<string> {
  const res = (await vm.call("getClassList", { isolateId })) as { classes?: ClassListEntry[] };
  const classes = res.classes ?? [];
  const matches = classes.filter((entry) => String(entry["name"] ?? "") === className);
  if (matches.length === 0) {
    const needle = className.toLowerCase();
    const threshold = Math.max(3, Math.floor(className.length / 2));
    const candidates = [...new Set(classes.map((entry) => String(entry["name"] ?? "")))]
      .map((name) => ({ name, distance: editDistance(needle, name.toLowerCase()) }))
      .filter((entry) => entry.name.length > 0 && entry.distance <= threshold)
      .sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name))
      .slice(0, 10)
      .map((entry) => entry.name);
    throw new BridgeError(
      "NOT_FOUND",
      `class '${className}' not found${candidates.length > 0 ? `; closest candidates: ${candidates.join(", ")}` : ""}`,
      { candidates },
    );
  }
  // A same-named class may exist in dart:core/dart:ui; prefer user code.
  const chosen = matches.find((entry) => !isSystemClass(entry)) ?? matches[0]!;
  const id = chosen["id"];
  if (typeof id !== "string") {
    throw new BridgeError("NOT_FOUND", `class '${className}' has no object id in getClassList`);
  }
  return id;
}

function editDistance(a: string, b: string): number {
  const previous: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0]!;
    previous[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = previous[j]!;
      previous[j] = Math.min(
        previous[j]! + 1,
        previous[j - 1]! + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return previous[b.length]!;
}
