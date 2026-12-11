import fs from "node:fs";
import path from "node:path";
import { detectProject } from "./project.js";
import { globalConfigPath, hasServer, loadConfig } from "./opencode.js";
import { isRecord } from "./util.js";

export interface Check {
  status: "ok" | "fail" | "warn";
  message: string;
}

export interface DoctorOptions {
  projectDir?: string;
  home: string;
  cwd: string;
}

export function doctor(options: DoctorOptions): { ok: boolean; checks: Check[] } {
  const checks: Check[] = [];
  let project;
  try {
    project = detectProject(options.projectDir ?? options.cwd);
    checks.push({ status: "ok", message: `Flutter project ${project.name} at ${project.dir}` });
  } catch (err) {
    checks.push({ status: "fail", message: String(err instanceof Error ? err.message : err) });
    return { ok: false, checks };
  }

  const pubspec = fs.readFileSync(project.pubspecPath, "utf8");
  if (/^\s{2}flutter_dev_bridge:/m.test(pubspec)) {
    checks.push({ status: "ok", message: "flutter_dev_bridge is declared in dev_dependencies" });
  } else {
    checks.push({ status: "fail", message: "flutter_dev_bridge is missing from dev_dependencies (run: flutter-bridge init)" });
  }

  const setup = path.join(project.dir, "lib", "dev_bridge.dart");
  checks.push(
    fs.existsSync(setup)
      ? { status: "ok", message: "lib/dev_bridge.dart exists" }
      : { status: "fail", message: "lib/dev_bridge.dart is missing (run: flutter-bridge init)" },
  );

  const main = fs.readFileSync(project.mainPath, "utf8");
  checks.push(
    main.includes("initDevBridge(")
      ? { status: "ok", message: "main() calls initDevBridge()" }
      : { status: "fail", message: "main.dart does not call initDevBridge()" },
  );

  const configs = [
    globalConfigPath(options.home),
    path.join(project.dir, "opencode.json"),
  ];
  const found = configs.find((file) => {
    try {
      return hasServer(loadConfig(file));
    } catch {
      return false;
    }
  });
  if (found) {
    checks.push({ status: "ok", message: `OpenCode server registered in ${found}` });
    const config = loadConfig(found);
    const servers = ((config["mcp"] as Record<string, unknown>)?.["servers"] ?? {}) as Record<string, unknown>;
    const entry = servers["flutter-bridge"];
    if (isRecord(entry)) {
      const env = (entry["environment"] ?? {}) as Record<string, unknown>;
      if (String(env["APP_DIR"] ?? "") === project.dir) {
        checks.push({ status: "ok", message: "APP_DIR points at this project" });
      } else {
        checks.push({ status: "warn", message: `APP_DIR is ${String(env["APP_DIR"] ?? "unset")}, expected ${project.dir}` });
      }
      const command = entry["command"];
      if (Array.isArray(command) && command[0] === "node") {
        const target = String(command[1] ?? "");
        checks.push(
          fs.existsSync(target)
            ? { status: "ok", message: `Server bundle found at ${target}` }
            : { status: "fail", message: `Server bundle missing at ${target} (rebuild packages/mcp-server)` },
        );
      }
    }
  } else {
    checks.push({ status: "fail", message: "OpenCode has no flutter-bridge MCP server (run: flutter-bridge init)" });
  }

  return { ok: checks.every((check) => check.status !== "fail"), checks };
}
