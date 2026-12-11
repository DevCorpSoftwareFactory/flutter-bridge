import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SessionManager } from "../session/manager.js";
import type { Config } from "../config.js";
import { asBridgeError, errorMessage } from "../util/errors.js";
import { ResourceStore } from "../resources/store.js";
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
        const results = await Promise.all(
          ["getOpenFiles", "getSpawnedProcesses"].map(async (method) => {
            try {
              return { method, available: true, data: await callIo(id, method) };
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              const unsupported = /Unknown method/i.test(message);
              return {
                method,
                available: false,
                error: unsupported ? "this Dart SDK does not expose the extension" : message,
              };
            }
          }),
        );
        const available = results.filter((r) => r.available);
        if (available.length === 0) {
          return errorResult(
            "UNSUPPORTED",
            "this Dart SDK does not expose getOpenFiles/getSpawnedProcesses extensions",
            { probes: results },
          );
        }
        return jsonResult({ files: results[0], processes: results[1] }, "Open resources");
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );
}

export interface AdbResult {
  code: number | null;
  output: string;
}

export type AdbRunner = (args: string[]) => Promise<AdbResult>;

/** Runs adb from PATH with argv-safe spawning. */
const defaultAdbRunner: AdbRunner = async (args) => {
  const { spawn } = await import("node:child_process");
  const { spawnCommand } = await import("../util/spawn.js");
  const cmd = spawnCommand("adb", args);
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd.command, cmd.args, { windowsHide: true });
    let output = "";
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`adb ${args.join(" ")} timed out after 30000ms`));
    }, 30000);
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

export function registerToolchainTools(
  server: McpServer,
  manager: SessionManager,
  config: Config,
  adbRunner: AdbRunner = defaultAdbRunner,
): void {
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

  const resolveAppDir = (sid?: string): string => (sid === undefined ? config.appDir : manager.get(sid).appDir);

  server.registerTool(
    "toolchain_doctor",
    {
      title: "Flutter doctor",
      description: "Runs `flutter doctor -v` in the app directory and returns the report.",
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const { code, output } = await runFlutter(["doctor", "-v"], 240000, resolveAppDir(id));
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
      inputSchema: { sessionId },
    },
    async ({ sessionId: id }) => {
      try {
        const { code, output } = await runFlutter(["pub", "get"], 240000, resolveAppDir(id));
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
      inputSchema: {
        path: z.string().optional().describe("Analyze a sub-path instead of the whole project"),
        sessionId,
      },
    },
    async ({ path, sessionId: id }) => {
      try {
        const { code, output } = await runFlutter(["analyze", ...(path ? [path] : [])], 240000, resolveAppDir(id));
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
        "Runs `flutter build <target> --analyze-size` (the flag is rejected on debug builds) and saves the raw analyzer output as a text resource. The output is not parsed: read the saved file for per-symbol sizes.",
      inputSchema: {
        target: z.enum(["apk", "appbundle", "ios", "macos", "linux", "windows", "web"]).optional(),
        sessionId,
      },
    },
    async ({ target, sessionId }) => {
      try {
        const session = sessionId ? manager.get(sessionId) : undefined;
        const { code, output } = await runFlutter(
          ["build", target ?? "windows", "--analyze-size", "--release"],
          240000,
          session?.appDir,
        );
        // No session is required for an offline build: fall back to the
        // configured global resource directory.
        const resources = session?.resources ?? new ResourceStore(config.resourceDir);
        const saved = resources.save(`app-size-${target ?? "windows"}.txt`, output);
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
      inputSchema: {
        file: z.string().optional().describe("Specific test file or directory"),
        sessionId,
      },
    },
    async ({ file, sessionId: id }) => {
      try {
        const { code, output } = await runFlutter(["test", file ?? "integration_test"], 600000, resolveAppDir(id));
        return textResult(code === 0 ? "integration tests passed" : `integration tests failed (exit ${code})`, output.slice(-8000));
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );

  server.registerTool(
    "toolchain_deeplink_validate",
    {
      title: "Validate a deep link on Android",
      description:
        "Launches a deep link on a connected Android device with adb (`am start -W -a android.intent.action.VIEW -d <uri>`) and reports the launch status and resolved activity. adb must be on PATH. Returns UNSUPPORTED when no Android device is reachable, when several devices are connected and no deviceId is given, or when the given package is not installed.",
      inputSchema: {
        uri: z.string().min(1).describe("Deep link URI, e.g. myapp://orders/42"),
        packageName: z
          .string()
          .min(1)
          .optional()
          .describe("Android application id to verify on the device before launching, e.g. com.example.my_app"),
        deviceId: z
          .string()
          .min(1)
          .optional()
          .describe("adb device serial; defaults to the session device, then to the only connected Android device"),
        sessionId,
      },
    },
    async ({ uri, packageName, deviceId, sessionId: id }) => {
      try {
        const session = manager.get(id);
        const device = await resolveAdbDevice(adbRunner, deviceId ?? session.deviceId);
        if (typeof device !== "string") {
          return errorResult(device.code, device.message, device.details);
        }
        if (packageName !== undefined) {
          const pm = await adbRunner(["-s", device, "shell", "pm", "list", "packages", packageName]);
          if (pm.code !== 0) {
            return errorResult("UNSUPPORTED", `adb could not list packages on device '${device}'`, {
              deviceId: device,
              output: pm.output,
            });
          }
          const installed = pm.output
            .split(/\r?\n/)
            .some((line) => line.trim() === `package:${packageName}`);
          if (!installed) {
            return errorResult("UNSUPPORTED", `package '${packageName}' is not installed on device '${device}'`, {
              deviceId: device,
              packageName,
            });
          }
        }
        const launch = await adbRunner([
          "-s",
          device,
          "shell",
          "am",
          "start",
          "-W",
          "-a",
          "android.intent.action.VIEW",
          "-d",
          uri,
        ]);
        const status = amField(launch.output, "Status");
        const activity = amField(launch.output, "Activity");
        const launchState = amField(launch.output, "LaunchState");
        const errorType = amField(launch.output, "Error type");
        const errorLine = /(^|\n)\s*Error\b/.test(launch.output);
        const ok = launch.code === 0 && errorType === undefined && !errorLine && status?.toLowerCase() !== "error";
        const payload = {
          deviceId: device,
          uri,
          packageName: packageName ?? null,
          status,
          activity,
          launchState,
          exitCode: launch.code,
        };
        if (!ok) {
          return errorResult("BAD_REQUEST", `am start could not launch the deep link (exit ${launch.code})`, {
            ...payload,
            output: launch.output,
          });
        }
        return jsonResult({ ...payload, output: launch.output }, `Deep link launched on ${device}: ${activity ?? status ?? "ok"}`);
      } catch (err) {
        const e = asBridgeError(err);
        return errorResult(e.code, e.message);
      }
    },
  );
}

interface DeviceResolutionFailure {
  code: "UNSUPPORTED" | "BAD_REQUEST";
  message: string;
  details?: Record<string, unknown>;
}

/**
 * Resolves the adb serial to use: the explicit/session device when present,
 * otherwise the only device `adb devices` reports in the `device` state.
 */
async function resolveAdbDevice(
  runAdb: AdbRunner,
  preferred?: string,
): Promise<string | DeviceResolutionFailure> {
  if (preferred !== undefined) {
    let state: AdbResult;
    try {
      state = await runAdb(["-s", preferred, "get-state"]);
    } catch (err) {
      return {
        code: "UNSUPPORTED",
        message: `adb is not available: ${errorMessage(err)}`,
        details: { deviceId: preferred },
      };
    }
    const reported = state.output.trim();
    if (state.code !== 0 || reported !== "device") {
      return {
        code: "UNSUPPORTED",
        message: `device '${preferred}' is not available to adb (state: ${reported.length > 0 ? reported : "unknown"})`,
        details: { deviceId: preferred },
      };
    }
    return preferred;
  }
  let devices: AdbResult;
  try {
    devices = await runAdb(["devices"]);
  } catch (err) {
    return { code: "UNSUPPORTED", message: `adb is not available: ${errorMessage(err)}` };
  }
  if (devices.code !== 0) {
    return {
      code: "UNSUPPORTED",
      message: `adb devices failed (exit ${devices.code})`,
      details: { output: devices.output },
    };
  }
  const serials = devices.output
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length > 1 && parts[1] === "device")
    .map((parts) => parts[0]!)
    .filter((serial) => serial.length > 0);
  if (serials.length === 0) {
    return {
      code: "UNSUPPORTED",
      message: "no Android device is connected to adb (adb devices reports none in the 'device' state)",
    };
  }
  if (serials.length > 1) {
    return {
      code: "UNSUPPORTED",
      message: `multiple Android devices are connected; pass deviceId (one of: ${serials.join(", ")})`,
      details: { devices: serials },
    };
  }
  return serials[0]!;
}

/** Reads a `Name: value` line from `am start -W` output. */
function amField(output: string, name: string): string | undefined {
  const match = new RegExp(`^${name}:\\s*(.+)$`, "m").exec(output);
  return match?.[1]?.trim();
}
