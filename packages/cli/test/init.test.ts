import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { init } from "../src/init.js";
import type { Runner } from "../src/util.js";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const PUBSPEC = `name: demo_app
version: 1.0.0+1
environment:
  sdk: ^3.13.0
dependencies:
  flutter:
    sdk: flutter
dev_dependencies:
  flutter_test:
    sdk: flutter
flutter:
  uses-material-design: true
`;

function makeApp(): string {
  const dir = tempDir("fb-app-");
  fs.writeFileSync(path.join(dir, "pubspec.yaml"), PUBSPEC);
  fs.mkdirSync(path.join(dir, "lib"));
  fs.writeFileSync(
    path.join(dir, "lib", "main.dart"),
    "void main() {\n  WidgetsFlutterBinding.ensureInitialized();\n  runApp(const App());\n}\n",
  );
  return dir;
}

function makeBridge(): string {
  const dir = tempDir("fb-bridge-");
  fs.writeFileSync(path.join(dir, "pubspec.yaml"), "name: flutter_dev_bridge\nversion: 0.1.0\n");
  return dir;
}

function fakeRunner(): { runner: Runner; calls: Array<{ command: string; args: string[] }> } {
  const calls: Array<{ command: string; args: string[] }> = [];
  const runner: Runner = async (command, args) => {
    calls.push({ command, args });
    return { code: 0, stdout: "", stderr: "" };
  };
  return { runner, calls };
}

describe("init", () => {
  it("configures dependency, setup file, main and OpenCode end to end", async () => {
    const app = makeApp();
    const bridge = makeBridge();
    const home = tempDir("fb-home-");
    const { runner, calls } = fakeRunner();

    const result = await init(
      { projectDir: app, from: "path", bridgePath: bridge, scope: "global", allowEval: true },
      { runner, home, cwd: app, log: () => {} },
    );

    const pubspec = fs.readFileSync(path.join(app, "pubspec.yaml"), "utf8");
    expect(pubspec).toContain("flutter_dev_bridge:");
    expect(pubspec).toContain(`path: ${JSON.stringify(bridge.replace(/\\/g, "/"))}`);

    const setup = fs.readFileSync(path.join(app, "lib", "dev_bridge.dart"), "utf8");
    expect(setup).toContain("FlutterBridge.init");
    expect(setup).toContain("appName: 'demo_app'");

    const main = fs.readFileSync(path.join(app, "lib", "main.dart"), "utf8");
    expect(main).toContain("import 'dev_bridge.dart';");
    expect(main).toContain("initDevBridge();");

    const config = JSON.parse(fs.readFileSync(path.join(home, ".config", "opencode", "opencode.json"), "utf8")) as {
      mcp: { servers: Record<string, { environment: Record<string, string>; command: string[] }> };
    };
    const entry = config.mcp.servers["flutter-bridge"];
    expect(entry?.environment["APP_DIR"]).toBe(app);
    expect(entry?.environment["BRIDGE_ALLOW_EVAL"]).toBe("true");
    expect(Array.isArray(entry?.command)).toBe(true);

    expect(calls).toEqual([{ command: "flutter", args: ["pub", "get"] }]);
    expect(result.mainPatched).toBe(true);
    expect(result.warnings).toEqual([]);

    // Second run: no duplicate dependency, import or call.
    const second = await init(
      { projectDir: app, from: "path", bridgePath: bridge },
      { runner, home, cwd: app, log: () => {} },
    );
    expect(second.mainPatched).toBe(false);
    expect(calls).toHaveLength(1);
    const mainAgain = fs.readFileSync(path.join(app, "lib", "main.dart"), "utf8");
    expect(mainAgain.match(/initDevBridge\(\)/g)?.length).toBe(1);
    const pubspecAgain = fs.readFileSync(path.join(app, "pubspec.yaml"), "utf8");
    expect(pubspecAgain.match(/flutter_dev_bridge:/g)?.length).toBe(1);
  });

  it("writes nothing in dry-run mode", async () => {
    const app = makeApp();
    const bridge = makeBridge();
    const home = tempDir("fb-home-");
    const { runner, calls } = fakeRunner();

    await init(
      { projectDir: app, from: "path", bridgePath: bridge, dryRun: true },
      { runner, home, cwd: app, log: () => {} },
    );

    expect(fs.readFileSync(path.join(app, "pubspec.yaml"), "utf8")).toBe(PUBSPEC);
    expect(fs.existsSync(path.join(app, "lib", "dev_bridge.dart"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".config", "opencode", "opencode.json"))).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("supports a git source with subpath and ref", async () => {
    const app = makeApp();
    const home = tempDir("fb-home-");
    const { runner } = fakeRunner();
    await init(
      { projectDir: app, from: "git", gitUrl: "https://example.test/repo.git", gitRef: "v1" },
      { runner, home, cwd: app, log: () => {} },
    );
    const pubspec = fs.readFileSync(path.join(app, "pubspec.yaml"), "utf8");
    expect(pubspec).toContain("git:");
    expect(pubspec).toContain("url: https://example.test/repo.git");
    expect(pubspec).toContain("path: packages/bridge");
    expect(pubspec).toContain("ref: v1");
  });
});
