import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SessionManager } from "../session/manager.js";
import type { Config } from "../config.js";
import { asBridgeError } from "../util/errors.js";
import { errorResult, jsonResult, textResult } from "./result.js";

const sessionId = z.string().optional().describe("Target session id (defaults to the most recently active session)");

export function registerDartIoTools(server: McpServer, manager: SessionManager): void {
  const callIo = async (sessionId: string | undefined, method: string, params: Record<string, unknown> = {}) => {
    const session = manager.get(sessionId);
    const isolateId = await session.isolateId();
    return session.vmClient.call(`ext.dart.io.${method}`, { isolateId, ...params });
  };

  server.registerTool(
    "io_http_profile",
    {
      title: "HTTP profile (dart:io)",
      description:
        "Returns the HTTP requests made through dart:io HttpClient (method, uri, status, timings) without any bridge package. Call io_http_enable first to record.",
      inputSchema: {
        clear: z.boolean().optional().describe("Clear the profile after reading"),
        sessionId,
      },
    },
    async ({ clear, sessionId: id }) => {
      try {
        const res = await callIo(id, "getHttpProfile");
        if (clear) await callIo(id, "clearHttpProfile");
        return jsonResult(res, "dart:io HTTP profile");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "io_http_request",
    {
      title: "HTTP request detail (dart:io)",
      description: "Returns the headers and (when available) bodies of one request from the dart:io HTTP profile.",
      inputSchema: { id: z.string().describe("Request id from io_http_profile"), sessionId },
    },
    async ({ id: requestId, sessionId: id }) => {
      try {
        const res = await callIo(id, "getHttpProfileRequest", { id: requestId });
        return jsonResult(res, `Request ${requestId}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "io_http_enable",
    {
      title: "Enable HTTP timeline logging",
      description: "Turns timeline logging for dart:io HTTP requests on or off.",
      inputSchema: { enabled: z.boolean().default(true), sessionId },
    },
    async ({ enabled, sessionId: id }) => {
      try {
        const res = await callIo(id, "httpEnableTimelineLogging", { enabled });
        return jsonResult(res, `HTTP timeline logging ${enabled ? "enabled" : "disabled"}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "io_sockets",
    {
      title: "Socket profile",
      description: "Returns the socket profile of the app (open sockets, sent/received bytes) and optionally enables profiling.",
      inputSchema: {
        enable: z.boolean().optional().describe("Turn socket profiling on"),
        clear: z.boolean().optional().describe("Clear collected statistics"),
        sessionId,
      },
    },
    async ({ enable, clear, sessionId: id }) => {
      try {
        if (enable !== undefined) await callIo(id, "socketProfilingEnabled", { enabled: enable });
        if (clear) await callIo(id, "clearSocketProfile");
        const res = await callIo(id, "getSocketProfile");
        return jsonResult(res, "Socket profile");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "io_open_resources",
    {
      title: "Open files and processes",
      description: "Lists files and processes currently open by the app through dart:io (leaks of file handles or child processes show up here).",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const [files, processes] = await Promise.all([
          callIo(id, "getOpenFiles"),
          callIo(id, "getSpawnedProcesses"),
        ]);
        return jsonResult({ files, processes }, "Open resources");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );
}

export function registerToolchainTools(server: McpServer, manager: SessionManager, config: Config): void {
  const runFlutter = async (
    args: string[],
    timeoutMs = 240000,
    appDir = config.appDir,
  ): Promise<{ code: number | null; output: string }> => {
    const { spawn } = await import("node:child_process");
    const { spawnCommand } = await import("../util/spawn.js");
    const cmd = spawnCommand(config.flutterBin, args);
    return new Promise((resolve, reject) => {
      const proc = spawn(cmd.command, cmd.args, {
        cwd: appDir,
        windowsHide: true,
      });
      let output = "";
      const timer = setTimeout(() => {
        proc.kill();
        reject(new Error(`flutter ${args.join(" ")} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      proc.stdout.on("data", (d: Buffer) => {
        output += d.toString();
      });
      proc.stderr.on("data", (d: Buffer) => {
        output += d.toString();
      });
      proc.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.on("exit", (code) => {
        clearTimeout(timer);
        resolve({ code, output });
      });
    });
  };

  server.registerTool(
    "toolchain_doctor",
    {
      title: "Flutter doctor",
      description: "Runs `flutter doctor -v` in the app directory and returns the report.",
      inputSchema: {},
    },
    async () => {
      try {
        const { code, output } = await runFlutter(["doctor", "-v"]);
        return textResult(`flutter doctor exited with ${code}`, output);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "toolchain_pub_get",
    {
      title: "Pub get",
      description: "Runs `flutter pub get` in the app directory.",
      inputSchema: {},
    },
    async () => {
      try {
        const { code, output } = await runFlutter(["pub", "get"]);
        return textResult(code === 0 ? "pub get done" : `pub get failed (exit ${code})`, output);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "toolchain_analyze",
    {
      title: "Analyze",
      description: "Runs `flutter analyze` and returns the diagnostics.",
      inputSchema: { path: z.string().optional().describe("Analyze a sub-path instead of the whole project") },
    },
    async ({ path }) => {
      try {
        const { code, output } = await runFlutter(["analyze", ...(path ? [path] : [])]);
        return textResult(code === 0 ? "analyze: no issues" : `analyze found issues (exit ${code})`, output);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "toolchain_build_size",
    {
      title: "Build with size analysis",
      description:
        "Runs a `flutter build --analyze-size` for a target platform and saves the size analysis output (per-symbol sizes) as a resource.",
      inputSchema: {
        target: z.enum(["apk", "appbundle", "ios", "macos", "linux", "windows", "web"]).optional(),
        sessionId,
      },
    },
    async ({ target, sessionId }) => {
      try {
        const session = sessionId ? manager.get(sessionId) : undefined;
        const { code, output } = await runFlutter(
          ["build", target ?? "windows", "--analyze-size", "--debug"],
          240000,
          session?.appDir,
        );
        const saved = (session ?? manager.get()).resources.save(`app-size-${target ?? "windows"}.txt`, output);
        return textResult(
          code === 0 ? `Size analysis saved: ${saved.path}` : `build exited with ${code}; output saved: ${saved.path}`,
          output.slice(-4000),
        );
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "toolchain_integration_test",
    {
      title: "Run integration tests",
      description: "Runs `flutter test integration_test` (or a given file) on the default device and returns the results.",
      inputSchema: { file: z.string().optional().describe("Specific test file or directory") },
    },
    async ({ file }) => {
      try {
        const { code, output } = await runFlutter(["test", file ?? "integration_test"], 600000);
        return textResult(code === 0 ? "integration tests passed" : `integration tests failed (exit ${code})`, output.slice(-8000));
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );
}
