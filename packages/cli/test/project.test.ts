import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectProject, parsePubspecName, isFlutterPubspec } from "../src/project.js";
import { addDependency } from "../src/init.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-cli-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const PUBSPEC = `name: demo_app
description: demo
version: 1.2.3+4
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

function makeProject(): { dir: string; main: string } {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "pubspec.yaml"), PUBSPEC);
  fs.mkdirSync(path.join(dir, "lib"));
  const main = path.join(dir, "lib", "main.dart");
  fs.writeFileSync(main, "void main() {\n  WidgetsFlutterBinding.ensureInitialized();\n  runApp(const App());\n}\n");
  return { dir, main };
}

describe("detectProject", () => {
  it("finds the project upwards and reads name and version", () => {
    const { dir } = makeProject();
    const nested = path.join(dir, "lib", "feature");
    fs.mkdirSync(nested, { recursive: true });
    const project = detectProject(nested);
    expect(project.dir).toBe(dir);
    expect(project.name).toBe("demo_app");
    expect(project.version).toBe("1.2.3+4");
    expect(project.mainPath).toBe(path.join(dir, "lib", "main.dart"));
  });

  it("rejects pure Dart packages", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "pubspec.yaml"), "name: pure\nenvironment:\n  sdk: ^3.0.0\n");
    expect(() => detectProject(dir)).toThrow(/not a Flutter app/);
  });

  it("rejects a missing pubspec", () => {
    expect(() => detectProject(tempDir())).toThrow(/no pubspec.yaml/);
  });

  it("parses pubspec helpers", () => {
    expect(parsePubspecName(PUBSPEC)).toBe("demo_app");
    expect(isFlutterPubspec(PUBSPEC)).toBe(true);
    expect(isFlutterPubspec("name: x\n")).toBe(false);
  });
});

describe("addDependency", () => {
  it("adds a path dependency under dev_dependencies", () => {
    const block = ["  flutter_dev_bridge:", '    path: "../bridge"'];
    const result = addDependency(PUBSPEC, block);
    expect(result.changed).toBe(true);
    expect(result.content).toContain("  flutter_dev_bridge:\n    path: \"../bridge\"");
    // It must stay inside dev_dependencies, before the top-level flutter: key.
    expect(result.content.indexOf("flutter_dev_bridge")).toBeLessThan(result.content.indexOf("\nflutter:"));
  });

  it("adds a dev_dependencies block when missing", () => {
    const pubspec = "name: x\ndependencies:\n  flutter:\n    sdk: flutter\n";
    const result = addDependency(pubspec, ["  flutter_dev_bridge:", "    git:", "      url: u", "      path: packages/bridge", "      ref: master"]);
    expect(result.changed).toBe(true);
    expect(result.content).toContain("dev_dependencies:");
    expect(result.content).toContain("flutter_dev_bridge:");
  });

  it("is idempotent", () => {
    const once = addDependency(PUBSPEC, ["  flutter_dev_bridge:", '    path: "../bridge"']);
    const twice = addDependency(once.content, ["  flutter_dev_bridge:", '    path: "../bridge"']);
    expect(twice.changed).toBe(false);
    expect(twice.content.match(/flutter_dev_bridge:/g)?.length).toBe(1);
  });
});
