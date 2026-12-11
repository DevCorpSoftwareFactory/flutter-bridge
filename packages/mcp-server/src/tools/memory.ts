import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SessionManager } from "../session/manager.js";
import { asBridgeError, errorMessage } from "../util/errors.js";
import { errorResult, jsonResult, textResult } from "./result.js";

const sessionId = z.string().optional().describe("Target session id (defaults to the most recently active session)");

/** Upper bound on full objects fetched by one `mem_instances_of` call. */
const FULL_INSTANCE_CAP = 20;

export function registerMemoryTools(server: McpServer, manager: SessionManager): void {
  server.registerTool(
    "mem_allocation_profile",
    {
      title: "Allocation profile",
      description:
        "Returns the allocation profile of the heap per class (live/allocated bytes and instances), optionally forcing a GC first and grouping by class name across isolates.",
      inputSchema: {
        gc: z.boolean().optional().describe("Collect garbage before profiling"),
        top: z.number().int().positive().optional().describe("Return only the N classes with the most live bytes"),
        sessionId,
      },
    },
    async ({ gc, top, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        const isolateId = await session.isolateId();
        // The VM rejects `gc: false`; the flag only exists to force a GC.
        const params: Record<string, unknown> = { isolateId };
        if (gc) params["gc"] = true;
        const res = await vm.call<Record<string, unknown>>("getAllocationProfile", params);
        const members = (res["members"] as Array<Record<string, unknown>> | undefined) ?? [];
        const rows = members.map((m) => ({
          class: (m["class"] as Record<string, unknown> | undefined)?.["name"],
          instancesCurrent: m["instancesCurrent"],
          bytesCurrent: m["bytesCurrent"],
          instancesAccumulated: m["instancesAccumulated"],
          bytesAccumulated: m["bytesAccumulated"],
        }));
        rows.sort((a, b) => Number(b.bytesCurrent ?? 0) - Number(a.bytesCurrent ?? 0));
        const limited = top ? rows.slice(0, top) : rows;
        return jsonResult(
          { timestamp: res["timestamp"], classes: limited, total: rows.length },
          `Allocation profile: ${rows.length} classes${top ? `, top ${limited.length} shown` : ""}`,
        );
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "mem_classes",
    {
      title: "Heap classes",
      description: "Lists the classes of the isolate with instance counts and shallow size (getClassList).",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call<{ classes?: Array<Record<string, unknown>> }>("getClassList", {
          isolateId: await session.isolateId(),
        });
        const classes = (res.classes ?? []).map((c) => ({
          id: c["id"],
          name: (c["name"] as string | undefined) ?? (c["class"] as Record<string, unknown> | undefined)?.["name"],
          library: (c["library"] as Record<string, unknown> | undefined)?.["uri"],
          instances: c["instances"],
          bytes: c["bytes"],
        }));
        classes.sort((a, b) => Number(b.bytes ?? 0) - Number(a.bytes ?? 0));
        return jsonResult(classes, `${classes.length} classes`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "mem_instances_of",
    {
      title: "Instances of a class",
      description:
        "Lists live instances of a class from mem_classes. With `full: true` it also fetches each instance's full object with getObject, capped at 20 objects per call.",
      inputSchema: {
        classId: z.string().describe("Class id from mem_classes"),
        limit: z.number().int().positive().optional(),
        full: z
          .boolean()
          .optional()
          .describe("Fetch the full object of each instance (getObject), capped at 20 instances"),
        sessionId,
      },
    },
    async ({ classId, limit, full, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        const isolateId = await session.isolateId();
        const res = await vm.call<Record<string, unknown>>("getInstances", {
          isolateId,
          objectId: classId,
          limit: limit ?? 20,
        });
        if (!full) return jsonResult(res, "Instances");
        const instances = Array.isArray(res["instances"]) ? (res["instances"] as Array<Record<string, unknown>>) : [];
        const fetched = instances.slice(0, FULL_INSTANCE_CAP);
        const objects: Array<Record<string, unknown>> = [];
        const failures: Array<{ id: string; error: string }> = [];
        for (const instance of fetched) {
          const objectId = typeof instance["id"] === "string" ? instance["id"] : "";
          if (objectId.length === 0) continue;
          try {
            objects.push(await vm.call<Record<string, unknown>>("getObject", { isolateId, objectId }));
          } catch (error) {
            // One unreadable instance must not abort the others, and the
            // caller has to see which id failed and why.
            failures.push({ id: objectId, error: errorMessage(error) });
          }
        }
        return jsonResult(
          {
            ...res,
            objects,
            fetched: objects.length,
            cap: FULL_INSTANCE_CAP,
            ...(instances.length > FULL_INSTANCE_CAP ? { truncated: true } : {}),
            ...(failures.length > 0 ? { failures } : {}),
          },
          `Instances: ${objects.length} full object(s) fetched${failures.length > 0 ? `, ${failures.length} failed` : ""}`,
        );
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "mem_retaining_path",
    {
      title: "Retaining path",
      description:
        "Answers 'what keeps this object alive?': returns the retaining path from an object id (or from an instance found by class) up to a root (GC root, static field,…). This is the leak-hunting tool.",
      inputSchema: {
        objectId: z.string().optional().describe("Object id (from mem_instances_of / debug_instances)"),
        classId: z.string().optional().describe("Alternatively: find the first instance of this class"),
        limit: z.number().int().positive().optional(),
        sessionId,
      },
    },
    async ({ objectId, classId, limit, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        const isolateId = await session.isolateId();
        let target = objectId;
        if (!target) {
          if (!classId) return errorResult("BAD_REQUEST", "provide objectId or classId");
          const found = await vm.call<Record<string, unknown>>("getInstances", { isolateId, objectId: classId, limit: 1 });
          const instances = (found["instances"] as Array<Record<string, unknown>> | undefined) ?? [];
          const first = instances[0];
          if (!first) return errorResult("NOT_FOUND", "no live instance of that class");
          target = String(first["id"]);
        }
        const res = await vm.call("getRetainingPath", { isolateId, targetId: target, limit: limit ?? 50 });
        return jsonResult(res, "Retaining path");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "mem_inbound_refs",
    {
      title: "Inbound references",
      description: "Lists every object that references a given object (who holds it).",
      inputSchema: { objectId: z.string(), limit: z.number().int().positive().optional(), sessionId },
    },
    async ({ objectId, limit, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call("getInboundReferences", {
          isolateId: await session.isolateId(),
          targetId: objectId,
          limit: limit ?? 50,
        });
        return jsonResult(res, "Inbound references");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "mem_allocation_traces",
    {
      title: "Allocation traces",
      description:
        "Returns allocation traces (a CpuSamples object) for classes with tracing enabled by mem_trace_class_allocations. Optionally restrict to one class and to a time window [timeOriginMicros, timeOriginMicros + timeExtentMicros].",
      inputSchema: {
        classId: z.string().optional().describe("Class id from mem_classes (only traces of this class)"),
        timeOriginMicros: z.number().int().nonnegative().optional().describe("Window start, microseconds since epoch"),
        timeExtentMicros: z.number().int().nonnegative().optional().describe("Window duration in microseconds"),
        sessionId,
      },
    },
    async ({ classId, timeOriginMicros, timeExtentMicros, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call("getAllocationTraces", {
          isolateId: await session.isolateId(),
          ...(classId !== undefined ? { classId } : {}),
          ...(timeOriginMicros !== undefined ? { timeOriginMicros } : {}),
          ...(timeExtentMicros !== undefined ? { timeExtentMicros } : {}),
        });
        return jsonResult(res, "Allocation traces");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "mem_trace_class_allocations",
    {
      title: "Trace allocations of a class",
      description:
        "Enables or disables allocation tracing for one class (setTraceClassAllocation). Traces are then read with mem_allocation_traces; tracing costs performance while enabled.",
      inputSchema: {
        classId: z.string().min(1).describe("Class id from mem_classes"),
        enable: z.boolean().describe("true to start tracing allocations, false to stop"),
        sessionId,
      },
    },
    async ({ classId, enable, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const res = await session.vmClient.call("setTraceClassAllocation", {
          isolateId: await session.isolateId(),
          classId,
          enable,
        });
        return jsonResult(res, `Allocation tracing ${enable ? "enabled" : "disabled"} for ${classId}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "mem_heap_snapshot",
    {
      title: "Heap snapshot",
      description:
        "Requests a full heap snapshot and saves it to a resource file (.heapsnapshot, openable in Chrome DevTools Memory / Dart DevTools). The VM streams binary chunks; collection stops after a short idle window.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const session = manager.get(id);
        const vm = session.vmClient;
        const isolateId = await session.isolateId();
        await vm.listen("HeapSnapshot");
        const chunks: Buffer[] = [];
        let settled = false;
        const done = new Promise<void>((resolve) => {
          const finish = (): void => {
            if (settled) return;
            settled = true;
            resolve();
          };
          // HeapSnapshot frames are: a 512-byte header block (JSON-RPC header
          // padded with spaces) followed by raw snapshot bytes. The header's
          // `event.last` marks the end.
          const onBinary = (frame: Buffer): void => {
            if (frame.length <= 512) return;
            const payload = frame.subarray(512);
            if (payload.length === 0) return;
            chunks.push(payload);
            const headerText = frame.subarray(0, 512).toString("latin1").replace(/\0/g, "").trim();
            try {
              const header = JSON.parse(headerText) as { params?: { event?: { last?: boolean } } };
              if (header.params?.event?.last === true) finish();
            } catch {
              // Keep collecting; the 20s timeout closes the stream.
            }
          };
          vm.on("binary", onBinary);
          setTimeout(finish, 20000);
        });
        await vm.call("requestHeapSnapshot", { isolateId });
        await done;
        vm.removeAllListeners("binary");
        if (chunks.length === 0) {
          return errorResult("TIMEOUT", "the VM did not stream a heap snapshot (is the profiler enabled?)");
        }
        const data = Buffer.concat(chunks);
        if (data.subarray(0, 8).toString("utf8") !== "dartheap") {
          return errorResult("INTERNAL", "heap snapshot does not start with the 'dartheap' magic");
        }
        const saved = session.resources.save("heap.heapsnapshot", data);
        return textResult(`Heap snapshot saved: ${saved.path} (${saved.bytes} bytes, ${chunks.length} chunks)`, {
          path: saved.path,
          bytes: saved.bytes,
        });
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );
}
