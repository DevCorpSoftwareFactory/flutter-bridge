import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SessionManager } from "../session/manager.js";
import { asBridgeError } from "../util/errors.js";
import { errorResult, jsonResult, textResult } from "./result.js";

const sessionId = z.string().optional().describe("Target session id (defaults to the most recently active session)");

export function registerPerfTools(server: McpServer, manager: SessionManager): void {
  server.registerTool(
    "perf_timeline_flags",
    {
      title: "Timeline flags",
      description: "Reads or sets which timeline streams are recorded (Dart, GC, Compiler, Embedder, API…). Set flags before starting a trace for complete data.",
      inputSchema: {
        set: z.array(z.string()).optional().describe("Streams to enable, e.g. ['Dart','GC','Embedder','Compiler','API']"),
        clear: z.boolean().optional().describe("Clear the recorded timeline first"),
        sessionId,
      },
    },
    async ({ set, clear, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        if (clear) await vm.call("clearVMTimeline", {});
        if (set) await vm.call("setVMTimelineFlags", { recordedStreams: set });
        const flags = await vm.call("getVMTimelineFlags", {});
        return jsonResult(flags, set ? `Timeline streams set: ${set.join(", ")}` : "Timeline flags");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "perf_capture_timeline",
    {
      title: "Capture timeline",
      description:
        "Captures the VM timeline (optionally since a microsecond timestamp) and saves it as a resource file for Perfetto analysis. Returns the file path and a size summary.",
      inputSchema: {
        sinceMicros: z.number().int().nonnegative().optional().describe("Only events since this microsecond timestamp (from perf_timeline_now)"),
        perfetto: z.boolean().optional().describe("Export in Perfetto format (default true)"),
        sessionId,
      },
    },
    async ({ sinceMicros, perfetto, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        const window = sinceMicros !== undefined ? { timeOriginMicros: sinceMicros } : {};

        if (perfetto ?? true) {
          const res = await vm.call<Record<string, unknown>>("getPerfettoVMTimeline", window);
          const trace = String(res["trace"] ?? "");
          if (trace) {
            // Perfetto returns a Base64 proto, not JSON text.
            const bytes = Buffer.from(trace, "base64");
            if (bytes.byteLength === 0) {
              return errorResult("INTERNAL", "the VM returned an empty Perfetto trace");
            }
            const saved = session.resources.save("timeline.perfetto-trace", bytes);
            return textResult(`Timeline saved: ${saved.path} (${saved.bytes} bytes). Open it at https://ui.perfetto.dev`, {
              path: saved.path,
              bytes: saved.bytes,
              format: "perfetto",
            });
          }
          // Empty Perfetto buffer: fall through to the JSON timeline.
        }

        const res = await vm.call<Record<string, unknown>>("getVMTimeline", window);
        const events = Array.isArray(res["traceEvents"]) ? (res["traceEvents"] as unknown[]) : [];
        if (events.length === 0) {
          return errorResult(
            "NOT_FOUND",
            "the VM returned an empty timeline: interact with the app first or widen the time window",
          );
        }
        const saved = session.resources.save("timeline.json", JSON.stringify(res, null, 2));
        return textResult(
          `Timeline saved: ${saved.path} (${saved.bytes} bytes, ${events.length} events). Open it at https://ui.perfetto.dev`,
          { path: saved.path, bytes: saved.bytes, format: "json", events: events.length },
        );
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "perf_timeline_now",
    {
      title: "Timeline clock",
      description: "Returns the current timeline microsecond timestamp (use it as sinceMicros for the next capture).",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call<Record<string, unknown>>("getVMTimelineMicros", {});
        return textResult(`Timeline micros: ${String(res["timestamp"])}`, res);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "perf_cpu_profile",
    {
      title: "CPU profile",
      description:
        "Collects CPU samples of the isolate over a time window (default: everything since start) and aggregates the hottest functions. Optionally filters samples by a user tag set by the app or by flow steps.",
      inputSchema: {
        userTag: z.string().optional().describe("Only samples with this user tag (timeline tags set by the app or flows)"),
        timeOriginMicros: z.number().int().nonnegative().optional().describe("Window start (default 0)"),
        timeExtentMicros: z.number().int().positive().optional().describe("Window length (default: up to now)"),
        topFunctions: z.number().int().positive().optional().describe("Return this many hottest functions (default 20)"),
        sessionId,
      },
    },
    async ({ userTag, timeOriginMicros, timeExtentMicros, topFunctions, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        const isolateId = await session.isolateId();
        const now = (await vm.call<Record<string, unknown>>("getVMTimelineMicros", {}))["timestamp"] as number;
        const origin = timeOriginMicros ?? 0;
        const extent = timeExtentMicros ?? Math.max(1, now - origin);
        const res = await vm.call<Record<string, unknown>>("getCpuSamples", {
          isolateId,
          timeOriginMicros: origin,
          timeExtentMicros: extent,
        });
        const samples = (res["samples"] as Array<Record<string, unknown>> | undefined) ?? [];
        const functions = (res["functions"] as Array<Record<string, unknown>> | undefined) ?? [];
        const filtered = userTag ? samples.filter((s) => s["userTag"] === userTag) : samples;
        const counts = new Map<number, number>();
        for (const s of filtered) {
          const stack = (s["stack"] as number[] | undefined) ?? [];
          const top = stack[0];
          if (typeof top === "number") counts.set(top, (counts.get(top) ?? 0) + 1);
        }
        const hot = [...counts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, topFunctions ?? 20)
          .map(([fnIdx, count]) => {
            const fn = functions[fnIdx] as Record<string, unknown> | undefined;
            return {
              name: fn?.["name"],
              owner: (fn?.["function"] as Record<string, unknown> | undefined)?.["name"],
              samples: count,
            };
          });
        return jsonResult(
          { sampleCount: filtered.length, totalSamples: samples.length, hottest: hot },
          `CPU profile: ${filtered.length} samples${userTag ? ` (tag ${userTag})` : ""}`,
        );
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );
}
