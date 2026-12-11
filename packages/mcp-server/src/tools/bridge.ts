import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SessionManager } from "../session/manager.js";
import type { Config } from "../config.js";
import { Redactor } from "../security/redactor.js";
import { asBridgeError, BridgeError } from "../util/errors.js";
import { errorResult, imageResult, jsonResult, textResult } from "./result.js";

const sessionId = z.string().optional().describe("Target session id (defaults to the most recently active session)");

const target = z
  .object({
    by: z.enum(["key", "text", "semantics", "type", "inspectorId", "offset"]),
    value: z.string().describe("Key value, visible text, semantics label, widget type, inspector node id, or 'x,y' for offset"),
    index: z.number().int().nonnegative().optional().describe("Which match when several widgets match"),
    exact: z.boolean().optional().describe("Exact text match (default true for text/semantics)"),
  })
  .describe("How to locate the widget to interact with");

export function registerBridgeTools(server: McpServer, manager: SessionManager, config: Config): void {
  const bridgeTool = <T>(
    op: string,
    capability: string,
    handler: (session: ReturnType<SessionManager["get"]>, args: T) => Promise<{ summary: string; data: unknown }>,
  ) => {
    return async (args: T & { sessionId?: string }) => {
      try {
        const session = manager.get(args.sessionId);
        await session.bridge.requireCapability(capability);
        const { summary, data } = await handler(session, args);
        return jsonResult(data, summary);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message, e.details);
      }
    };
  };

  server.registerTool(
    "bridge_status",
    {
      title: "Bridge status",
      description:
        "Reports whether the app includes flutter_dev_bridge (and which capabilities it enables). Call this before bridge-dependent tools.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const ping = await session.bridge.ping(true);
        return jsonResult(ping, `Bridge ${ping.bridge} (protocol ${ping.protocol}) with capabilities: ${ping.capabilities.join(", ") || "none"}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(
          e.code === "INTERNAL" || e.code === "NOT_FOUND" ? "UNSUPPORTED" : e.code,
          "the app does not expose flutter_dev_bridge: add it as a dev_dependency and call FlutterBridge.init() in main()",
        );
      }
    },
  );

  server.registerTool(
    "bridge_app_info",
    {
      title: "App info",
      description: "Returns app name, package, version, build mode, platform, device, locale, theme and the current route stack.",
      inputSchema: { sessionId },
    },
    bridgeTool("core.getAppInfo", "objects", async (session) => {
      const data = await session.bridge.call("core.getAppInfo");
      return { summary: `Route ${String(data["route"])}`, data };
    }),
  );

  server.registerTool(
    "bridge_screen_capture",
    {
      title: "Screen capture",
      description:
        "Captures the current screen, a widget by inspector id, or a rectangular region as a PNG. Unlike the inspector screenshot, this works for the whole viewport.",
      inputSchema: {
        target: z.string().optional().describe("Inspector id of a widget, or omit for the whole screen"),
        rect: z
          .object({
            left: z.number(),
            top: z.number(),
            width: z.number().positive(),
            height: z.number().positive(),
          })
          .optional()
          .describe("Logical-pixel region to capture; mutually exclusive with target"),
        margin: z.number().int().nonnegative().optional(),
        maxPixelRatio: z.number().positive().optional(),
        sessionId,
      },
    },
    async ({ target: t, rect, margin, maxPixelRatio, sessionId: id }) => {
      try {
        const session = manager.get(id);
        await session.bridge.requireCapability("screen");
        if (rect && t) {
          throw new BridgeError("BAD_REQUEST", "pass either 'target' or 'rect' to bridge_screen_capture, not both");
        }
        const data = rect
          ? await session.bridge.call("screen.captureRegion", {
              rect,
              ...(maxPixelRatio !== undefined ? { maxPixelRatio } : {}),
            })
          : await session.bridge.call("screen.capture", {
              ...(t ? { target: t } : {}),
              ...(margin !== undefined ? { margin } : {}),
              ...(maxPixelRatio !== undefined ? { maxPixelRatio } : {}),
            });
        const base64 = String(data["base64"] ?? "");
        if (!base64) throw new BridgeError("INTERNAL", "bridge returned no image data");
        return imageResult(
          `Screen captured (${String(data["width"])}×${String(data["height"])})`,
          { data: base64, mimeType: "image/png" },
          { width: data["width"], height: data["height"], pixelRatio: data["pixelRatio"] },
        );
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message, e.details);
      }
    },
  );

  server.registerTool(
    "ui_tap",
    {
      title: "Tap a widget",
      description: "Taps a widget located by key, text, semantics label, type, inspector id or offset.",
      inputSchema: { target, warnIfMissed: z.boolean().optional(), sessionId },
    },
    bridgeTool("ui.tap", "ui", async (session, args: { target: unknown; warnIfMissed?: boolean }) => {
      const data = await session.bridge.call("ui.tap", { target: args.target, ...(args.warnIfMissed !== undefined ? { warnIfMissed: args.warnIfMissed } : {}) });
      return { summary: `Tapped ${JSON.stringify(data["tapped"])}`, data };
    }),
  );

  server.registerTool(
    "ui_long_press",
    {
      title: "Long press a widget",
      description: "Long-presses a widget located by the same selectors as ui_tap.",
      inputSchema: { target, durationMs: z.number().int().positive().optional(), sessionId },
    },
    bridgeTool("ui.longPress", "ui", async (session, args: { target: unknown; durationMs?: number }) => {
      const data = await session.bridge.call("ui.longPress", { target: args.target, ...(args.durationMs ? { durationMs: args.durationMs } : {}) });
      return { summary: "Long pressed", data };
    }),
  );

  server.registerTool(
    "ui_drag",
    {
      title: "Drag a widget",
      description: "Drags from a widget by dx/dy pixels.",
      inputSchema: { target, dx: z.number(), dy: z.number(), durationMs: z.number().int().positive().optional(), sessionId },
    },
    bridgeTool("ui.drag", "ui", async (session, args: { target: unknown; dx: number; dy: number; durationMs?: number }) => {
      const data = await session.bridge.call("ui.drag", { target: args.target, dx: args.dx, dy: args.dy, ...(args.durationMs ? { durationMs: args.durationMs } : {}) });
      return { summary: `Dragged (${args.dx}, ${args.dy})`, data };
    }),
  );

  server.registerTool(
    "ui_scroll",
    {
      title: "Scroll",
      description: "Scrolls by dx/dy, optionally until a target widget is visible.",
      inputSchema: {
        target: target.optional().describe("Scrollable to scroll (defaults to the primary scroll view)"),
        dx: z.number().optional(),
        dy: z.number().optional(),
        untilVisible: target.optional(),
        sessionId,
      },
    },
    bridgeTool("ui.scroll", "ui", async (session, args: { target?: unknown; dx?: number; dy?: number; untilVisible?: unknown }) => {
      const data = await session.bridge.call("ui.scroll", {
        ...(args.target ? { target: args.target } : {}),
        ...(args.dx !== undefined ? { dx: args.dx } : {}),
        ...(args.dy !== undefined ? { dy: args.dy } : {}),
        ...(args.untilVisible ? { untilVisible: args.untilVisible } : {}),
      });
      return { summary: "Scrolled", data };
    }),
  );

  server.registerTool(
    "ui_enter_text",
    {
      title: "Enter text",
      description: "Enters text into a text field (by target, or the focused field) and optionally submits.",
      inputSchema: { target: target.optional(), text: z.string(), submit: z.boolean().optional(), sessionId },
    },
    bridgeTool("ui.enterText", "ui", async (session, args: { target?: unknown; text: string; submit?: boolean }) => {
      const data = await session.bridge.call("ui.enterText", {
        ...(args.target ? { target: args.target } : {}),
        text: args.text,
        ...(args.submit !== undefined ? { submit: args.submit } : {}),
      });
      return { summary: `Entered ${args.text.length} chars`, data };
    }),
  );

  server.registerTool(
    "ui_press_key",
    {
      title: "Press a key",
      description: "Sends a key event (enter, escape, tab, backspace, arrows…).",
      inputSchema: { key: z.string(), sessionId },
    },
    bridgeTool("ui.pressKey", "ui", async (session, args: { key: string }) => {
      const data = await session.bridge.call("ui.pressKey", { key: args.key });
      return { summary: `Pressed ${args.key}`, data };
    }),
  );

  server.registerTool(
    "ui_navigate",
    {
      title: "Navigate",
      description: "Navigates the app: push/replace/go to a location or pop the current route (works with go_router when integrated).",
      inputSchema: {
        op: z.enum(["push", "pop", "replace", "go"]),
        location: z.string().optional(),
        arguments: z.record(z.string(), z.unknown()).optional(),
        sessionId,
      },
    },
    bridgeTool("ui.navigate", "ui", async (session, args: { op: string; location?: string; arguments?: Record<string, unknown> }) => {
      const data = await session.bridge.call("ui.navigate", {
        op: args.op,
        ...(args.location ? { location: args.location } : {}),
        ...(args.arguments ? { arguments: args.arguments } : {}),
      });
      return { summary: `Navigated (${args.op}) → ${String(data["route"] ?? "")}`, data };
    }),
  );

  server.registerTool(
    "ui_route",
    {
      title: "Current route",
      description: "Returns the current route and the route stack.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      // Read-only: works in profile too, so it is not gated on the debug-only
      // `ui` capability.
      try {
        const session = manager.get(id);
        const data = await session.bridge.call("ui.route");
        return jsonResult(data, `Route ${String(data["route"])}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message, e.details);
      }
    },
  );

  server.registerTool(
    "state_list",
    {
      title: "List state paths",
      description: "Lists the state paths the app exposes to the bridge (readable/writable).",
      inputSchema: { prefix: z.string().optional(), sessionId },
    },
    bridgeTool("state.listPaths", "state.read", async (session, args: { prefix?: string }) => {
      const data = await session.bridge.call("state.listPaths", { ...(args.prefix ? { prefix: args.prefix } : {}) });
      return { summary: `${(data["paths"] as unknown[] | undefined)?.length ?? 0} state path(s)`, data };
    }),
  );

  server.registerTool(
    "state_get",
    {
      title: "Read state",
      description: "Reads one state value by dot path (e.g. 'cart.items' or 'auth.user').",
      inputSchema: { path: z.string(), sessionId },
    },
    bridgeTool("state.getState", "state.read", async (session, args: { path: string }) => {
      const data = await session.bridge.call("state.getState", { path: args.path });
      return { summary: `state[${args.path}]`, data };
    }),
  );

  server.registerTool(
    "state_set",
    {
      title: "Write state",
      description:
        "Writes one state value by dot path. Debug-only and disabled unless BRIDGE_ALLOW_STATE_WRITE=true (both client and app must allow it).",
      inputSchema: { path: z.string(), value: z.unknown(), sessionId },
    },
    async ({ path, value, sessionId: id }) => {
      try {
        if (!config.allowStateWrite) {
          return errorResult("DISABLED", "state_set is disabled; set BRIDGE_ALLOW_STATE_WRITE=true to enable writing app state");
        }
        const session = manager.get(id);
        await session.bridge.requireCapability("state.write");
        const data = await session.bridge.call("state.setState", { path, value });
        return jsonResult(data, `state[${path}] updated`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message, e.details);
      }
    },
  );

  server.registerTool(
    "state_snapshot",
    {
      title: "Snapshot state",
      description: "Takes a labeled snapshot of the exposed state (for before/after diffs).",
      inputSchema: { label: z.string(), sessionId },
    },
    bridgeTool("state.snapshot", "state.read", async (session, args: { label: string }) => {
      const data = await session.bridge.call("state.snapshot", { label: args.label });
      return { summary: `Snapshot '${args.label}' taken`, data };
    }),
  );

  server.registerTool(
    "state_diff",
    {
      title: "Diff snapshots",
      description: "Diffs two labeled state snapshots and returns the changed paths.",
      inputSchema: { fromLabel: z.string(), toLabel: z.string(), sessionId },
    },
    bridgeTool("state.diff", "state.read", async (session, args: { fromLabel: string; toLabel: string }) => {
      const data = await session.bridge.call("state.diff", { fromLabel: args.fromLabel, toLabel: args.toLabel });
      const changes = (data["changes"] as unknown[] | undefined)?.length ?? 0;
      return { summary: `${changes} state change(s) between snapshots`, data };
    }),
  );

  server.registerTool(
    "action_list",
    {
      title: "List actions",
      description: "Lists the business actions the app registered with the bridge.",
      inputSchema: { sessionId },
    },
    bridgeTool("actions.listActions", "actions", async (session) => {
      const data = await session.bridge.call("actions.listActions");
      return { summary: `${(data["actions"] as unknown[] | undefined)?.length ?? 0} action(s)`, data };
    }),
  );

  server.registerTool(
    "action_run",
    {
      title: "Run an action",
      description: "Runs a registered app action (e.g. login, checkout) with JSON args and returns its result. Debug-only.",
      inputSchema: { name: z.string(), args: z.record(z.string(), z.unknown()).optional(), sessionId },
    },
    bridgeTool("actions.runAction", "actions", async (session, args: { name: string; args?: Record<string, unknown> }) => {
      const data = await session.bridge.call("actions.runAction", { name: args.name, ...(args.args ? { args: args.args } : {}) });
      return { summary: `Action '${args.name}' ran in ${String(data["durationMs"])}ms`, data };
    }),
  );

  server.registerTool(
    "flow_list",
    {
      title: "List flows",
      description: "Lists the flows defined in the app (YAML assets or Dart registrations).",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const flows = await session.flows.list();
        return jsonResult(flows, "Flows");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message, e.details);
      }
    },
  );

  server.registerTool(
    "flow_run",
    {
      title: "Run a flow",
      description:
        "Runs a named flow inside the app. By default it waits and returns the per-step result (asserts, logs and, when requested, screenshot refs); pass wait:false to get {runId, status} back immediately and poll flow_status / flow_result. Steps are tagged in the VM timeline for profiling.",
      inputSchema: {
        name: z.string(),
        params: z.record(z.string(), z.unknown()).optional().describe("Values for {{param}} placeholders in the step args"),
        group: z.string().optional().describe("Tag attached to the run, its events, its timeline entries and the result"),
        timeoutMs: z.number().int().positive().optional(),
        wait: z.boolean().optional().describe("Wait for the result (default true); false returns the run id immediately"),
        includeScreenshots: z.boolean().optional().describe("Include screenshot object refs in the result (default false)"),
        sessionId,
      },
    },
    async ({ name, params, group, timeoutMs, wait, includeScreenshots, sessionId: id }) => {
      try {
        const session = manager.get(id);
        if (wait === false) {
          const started = await session.flows.start(name, params, group);
          return jsonResult(started, `Flow '${name}' started (${started.runId}); poll flow_status or flow_result`);
        }
        const result = await session.flows.run(name, params, group, timeoutMs, {
          includeScreenshots: includeScreenshots === true,
        });
        const failed = result.steps.filter((s) => s.status === "failed").length;
        const groupNote = result.group ? ` in group '${result.group}'` : "";
        return jsonResult(
          result,
          result.status === "passed"
            ? `Flow '${name}' passed${groupNote} (${result.steps.length} steps)`
            : `Flow '${name}' ${result.status}${groupNote}${failed ? ` (${failed} failed step(s))` : ""}`,
        );
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message, e.details);
      }
    },
  );

  server.registerTool(
    "flow_status",
    {
      title: "Flow run status",
      description: "Returns the status of a flow run started with flow_run: running, passed, failed or cancelled, plus step progress.",
      inputSchema: { runId: z.string(), sessionId },
    },
    async ({ runId, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const status = await session.flows.status(runId);
        const progress = status.total !== undefined ? ` (step ${status.currentStep ?? 0}/${status.total})` : "";
        return jsonResult(status, `Flow ${status.runId} is ${status.status}${progress}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message, e.details);
      }
    },
  );

  server.registerTool(
    "flow_result",
    {
      title: "Flow result",
      description:
        "Returns a flow run's result: per-step status, errors, log sequence ids and the label of each step's screenshot. Screenshots are object refs and only included when includeScreenshots is true.",
      inputSchema: {
        runId: z.string(),
        includeScreenshots: z.boolean().optional().describe("Include screenshot object refs in the result (default false)"),
        sessionId,
      },
    },
    async ({ runId, includeScreenshots, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const result = await session.flows.result(runId, includeScreenshots === true);
        return jsonResult(result, `Flow ${runId} is ${result.status} (${result.steps.length} step(s) recorded)`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message, e.details);
      }
    },
  );

  server.registerTool(
    "flow_cancel",
    {
      title: "Cancel a flow",
      description: "Cancels a running flow by run id.",
      inputSchema: { runId: z.string(), sessionId },
    },
    async ({ runId, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const cancelled = await session.flows.cancel(runId);
        return textResult(cancelled ? `Flow ${runId} cancelled` : `Flow ${runId} was not running`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message, e.details);
      }
    },
  );

  server.registerTool(
    "frames_stats",
    {
      title: "Frame stats",
      description: "Returns frame timing statistics collected by the bridge (jank count, worst frame, percentiles).",
      inputSchema: { reset: z.boolean().optional(), sessionId },
    },
    bridgeTool("frames.stats", "frames", async (session, args: { reset?: boolean }) => {
      const data = await session.bridge.call("frames.stats", { ...(args.reset ? { reset: true } : {}) });
      return { summary: `${String(data["count"])} frames, ${String(data["janky"])} janky, worst ${String(data["worstMs"])}ms`, data };
    }),
  );

  server.registerTool(
    "net_requests",
    {
      title: "Network requests",
      description:
        "Lists HTTP requests captured by the bridge (method, uri, status, duration). For dart:io traffic without the bridge, use vm_info's dart:io HTTP profile through the VM extensions.",
      inputSchema: { sinceSeq: z.number().int().nonnegative().optional(), limit: z.number().int().positive().optional(), sessionId },
    },
    bridgeTool("net.getRequests", "net", async (session, args: { sinceSeq?: number; limit?: number }) => {
      const data = await session.bridge.call("net.getRequests", {
        ...(args.sinceSeq !== undefined ? { sinceSeq: args.sinceSeq } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      });
      const entries = (data["entries"] as unknown[] | undefined) ?? [];
      return { summary: `${entries.length} request(s)`, data };
    }),
  );

  server.registerTool(
    "net_request_detail",
    {
      title: "Request detail",
      description: "Returns headers and (optionally) bodies of one captured request. Bodies are redacted before leaving the app.",
      inputSchema: { id: z.string(), includeBody: z.boolean().optional(), sessionId },
    },
    bridgeTool("net.getRequest", "net", async (session, args: { id: string; includeBody?: boolean }) => {
      const data = await session.bridge.call("net.getRequest", {
        id: args.id,
        ...(args.includeBody ? { includeBody: true } : {}),
      });
      return { summary: `Request ${args.id}`, data };
    }),
  );

  server.registerTool(
    "bridge_events",
    {
      title: "Bridge push events",
      description:
        "Returns push events received from the app (type, seq, ts, payload): logs, state changes, janky frames, network traffic and flow steps. Use sinceSeq/nextSeq to page; flow events are always delivered.",
      inputSchema: {
        sinceSeq: z.number().int().nonnegative().optional().describe("Only events with seq greater than this (from a previous nextSeq)"),
        types: z.array(z.string()).optional().describe("Only these event types (log, state, action, flow, frame, net)"),
        limit: z.number().int().positive().optional().describe("Max events (default 200, newest kept)"),
        sessionId,
      },
    },
    async ({ sinceSeq, types, limit, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const { events, nextSeq } = session.bridgeEvents.query({ sinceSeq, types, limit });
        return jsonResult(
          { events, nextSeq },
          `${events.length} bridge event${events.length === 1 ? "" : "s"} (nextSeq ${nextSeq})`,
        );
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message, e.details);
      }
    },
  );

  server.registerTool(
    "state_watch",
    {
      title: "Watch state",
      description: "Subscribes to change notifications for one state path; changes arrive as bridge_events of type 'state'.",
      inputSchema: { path: z.string().describe("Dot path, e.g. 'cart.items'"), sessionId },
    },
    bridgeTool("state.watch", "state.read", async (session, args: { path: string }) => {
      const data = await session.bridge.call("state.watch", { path: args.path });
      return { summary: `Watching state[${args.path}]`, data };
    }),
  );

  server.registerTool(
    "state_unwatch",
    {
      title: "Unwatch state",
      description: "Stops change notifications for one state path.",
      inputSchema: { path: z.string(), sessionId },
    },
    bridgeTool("state.unwatch", "state.read", async (session, args: { path: string }) => {
      const data = await session.bridge.call("state.unwatch", { path: args.path });
      return { summary: `Stopped watching state[${args.path}]`, data };
    }),
  );

  server.registerTool(
    "net_watch",
    {
      title: "Watch network traffic",
      description: "Enables or disables push notifications for captured network exchanges (bridge_events of type 'net').",
      inputSchema: { enabled: z.boolean(), sessionId },
    },
    bridgeTool("net.watch", "net", async (session, args: { enabled: boolean }) => {
      const data = await session.bridge.call(args.enabled ? "net.watch" : "net.unwatch");
      return { summary: args.enabled ? "Network capture watching" : "Network capture stopped", data };
    }),
  );

  server.registerTool(
    "net_clear",
    {
      title: "Clear network capture",
      description: "Clears the network exchanges buffered in the app.",
      inputSchema: { sessionId },
    },
    bridgeTool("net.clear", "net", async (session) => {
      const data = await session.bridge.call("net.clear");
      return { summary: `Cleared ${String(data["cleared"])} request(s)`, data };
    }),
  );

  server.registerTool(
    "frames_watch",
    {
      title: "Watch frames",
      description: "Enables or disables push notifications for frame timings (bridge_events of type 'frame').",
      inputSchema: { enabled: z.boolean(), sessionId },
    },
    bridgeTool("frames.watch", "frames", async (session, args: { enabled: boolean }) => {
      const data = await session.bridge.call(args.enabled ? "frames.watch" : "frames.unwatch");
      return { summary: args.enabled ? "Frame timing watching" : "Frame timing stopped", data };
    }),
  );

  server.registerTool(
    "objects_dispose",
    {
      title: "Dispose object ids",
      description: "Frees `$ref` object ids the app retained for earlier tool results (optionally scoped to one group).",
      inputSchema: {
        ids: z.array(z.string()).describe("Object ids such as 'obj_12'"),
        group: z.string().optional().describe("Object group the ids belong to"),
        sessionId,
      },
    },
    bridgeTool("objects.dispose", "objects", async (session, args: { ids: string[]; group?: string }) => {
      const data = await session.bridge.call("objects.dispose", {
        ids: args.ids,
        ...(args.group ? { group: args.group } : {}),
      });
      return { summary: `Disposed ${String(data["disposed"])} object(s)`, data };
    }),
  );

  server.registerTool(
    "bridge_set_config",
    {
      title: "Configure the app bridge",
      description:
        "Updates the in-app bridge config (redaction patterns, log buffer size, screenshot pixel budget). The new redaction patterns also apply to the server's own log and event buffers.",
      inputSchema: {
        redact: z.array(z.string()).optional().describe("Additional redaction regexes (applied on top of the built-ins)"),
        logBuffer: z.number().int().positive().optional().describe("App log ring buffer capacity"),
        maxScreenshotPixels: z.number().int().positive().optional().describe("Pixel budget for screen captures"),
        sessionId,
      },
    },
    async ({ redact, logBuffer, maxScreenshotPixels, sessionId: id }) => {
      try {
        if (redact && redact.length > 0) {
          try {
            // Validate before touching the app so a bad pattern surfaces as
            // BAD_REQUEST instead of leaving half-applied config.
            new Redactor(redact);
          } catch (err) {
            return errorResult("BAD_REQUEST", `invalid redact pattern: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        const session = manager.get(id);
        const data = await session.bridge.call("core.setConfig", {
          ...(redact ? { redact } : {}),
          ...(logBuffer !== undefined ? { logBuffer } : {}),
          ...(maxScreenshotPixels !== undefined ? { maxScreenshotPixels } : {}),
        });
        if (redact && redact.length > 0) session.redactor.addPatterns(redact);
        const applied = (data["applied"] as string[] | undefined) ?? [];
        return jsonResult(data, `Bridge config applied: ${applied.join(", ") || "nothing"}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message, e.details);
      }
    },
  );

  server.registerTool(
    "ui_lifecycle",
    {
      title: "App lifecycle",
      description: "Returns the app lifecycle state, locale, theme mode and brightness exactly as the bridge reports them.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const data = await session.bridge.call("ui.lifecycle");
        return jsonResult(data, `Lifecycle ${String(data["state"])} (${String(data["themeMode"])}, ${String(data["brightness"])})`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message, e.details);
      }
    },
  );
}
