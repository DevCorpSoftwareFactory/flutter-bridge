#!/usr/bin/env node
import { doctor } from "./doctor.js";
import { init, type InitOptions } from "./init.js";
import { homeDir } from "./util.js";

const HELP = `flutter-bridge — installer for the flutter-bridge MCP server

Usage:
  flutter-bridge init [options]     configure a Flutter project and OpenCode
  flutter-bridge doctor [options]   verify the installation
  flutter-bridge --help

init options:
  --project <dir>            Flutter project directory (default: cwd)
  --scope global|project     Where to register the MCP server (default: global)
  --from path|git|pub        Bridge dependency source (default: path if available, else git)
  --bridge-path <dir>        Local flutter_dev_bridge package (for --from path)
  --git-url <url>            Git source URL (for --from git)
  --git-ref <ref>            Git branch/tag (default: master)
  --allow-eval               Enable BRIDGE_ALLOW_EVAL for this app
  --allow-state-write        Enable BRIDGE_ALLOW_STATE_WRITE for this app
  --no-patch-main            Do not edit lib/main.dart
  --dry-run                  Show what would change without writing

doctor options:
  --project <dir>            Flutter project directory (default: cwd)
`;

interface Args {
  command: string;
  flags: Map<string, string | true>;
}

function parseArgs(argv: string[]): Args {
  const [command = "help", ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? "";
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i++;
    } else {
      flags.set(key, true);
    }
  }
  return { command, flags };
}

function str(flags: Map<string, string | true>, key: string): string | undefined {
  const value = flags.get(key);
  return typeof value === "string" ? value : undefined;
}

async function main(): Promise<number> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (flags.has("help") || command === "help" || command === "--help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (flags.has("version") || command === "version" || command === "--version") {
    process.stdout.write("0.1.0\n");
    return 0;
  }

  if (command === "init") {
    const from = str(flags, "from");
    const scope = str(flags, "scope");
    const options: InitOptions = {
      ...(str(flags, "project") ? { projectDir: str(flags, "project") } : {}),
      ...(scope === "global" || scope === "project" ? { scope } : {}),
      ...(from === "auto" || from === "path" || from === "git" || from === "pub" ? { from } : {}),
      ...(str(flags, "bridge-path") ? { bridgePath: str(flags, "bridge-path") } : {}),
      ...(str(flags, "git-url") ? { gitUrl: str(flags, "git-url") } : {}),
      ...(str(flags, "git-ref") ? { gitRef: str(flags, "git-ref") } : {}),
      allowEval: flags.has("allow-eval"),
      allowStateWrite: flags.has("allow-state-write"),
      patchMain: !flags.has("no-patch-main"),
      dryRun: flags.has("dry-run"),
    };
    const result = await init(options);
    console.log("");
    console.log("Done. Next steps:");
    console.log("  1. Run the app:  flutter run -d <device>");
    console.log("  2. OpenCode will load the 'flutter-bridge' MCP server automatically.");
    console.log("  3. Ask the agent to inspect the running app, or run: flutter-bridge doctor");
    for (const warning of result.warnings) console.log(`  ! ${warning}`);
    return 0;
  }

  if (command === "doctor") {
    const result = doctor({
      ...(str(flags, "project") ? { projectDir: str(flags, "project") } : {}),
      home: homeDir(),
      cwd: process.cwd(),
    });
    for (const check of result.checks) {
      const icon = check.status === "ok" ? "OK  " : check.status === "warn" ? "WARN" : "FAIL";
      console.log(`[${icon}] ${check.message}`);
    }
    return result.ok ? 0 : 1;
  }

  process.stderr.write(`unknown command '${command}'\n\n${HELP}`);
  return 2;
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error(`flutter-bridge: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
