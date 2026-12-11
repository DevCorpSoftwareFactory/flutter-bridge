import fs from "node:fs";
import path from "node:path";
import { findUp } from "./util.js";

export interface FlutterProject {
  dir: string;
  name: string;
  version: string;
  pubspecPath: string;
  mainPath: string;
}

export function parsePubspecName(text: string): string | undefined {
  return /^name:\s*([A-Za-z0-9_]+)\s*$/m.exec(text)?.[1];
}

export function parsePubspecVersion(text: string): string | undefined {
  return /^version:\s*([0-9][^\s#]*)\s*$/m.exec(text)?.[1];
}

/** A Flutter app (not a pure Dart package) declares flutter from the SDK. */
export function isFlutterPubspec(text: string): boolean {
  return /flutter:\s*\n\s+sdk:\s*flutter\s*$/m.test(text);
}

export function detectProject(start = process.cwd()): FlutterProject {
  const pubspecPath = findUp(start, "pubspec.yaml");
  if (!pubspecPath) {
    throw new Error(`no pubspec.yaml found from ${path.resolve(start)} upwards; run this inside a Flutter project`);
  }
  const text = fs.readFileSync(pubspecPath, "utf8");
  if (!isFlutterPubspec(text)) {
    throw new Error(`${pubspecPath} is not a Flutter app (missing flutter: sdk: flutter)`);
  }
  const name = parsePubspecName(text);
  if (!name) throw new Error(`${pubspecPath} has no valid package name`);
  const dir = path.dirname(pubspecPath);
  const mainPath = path.join(dir, "lib", "main.dart");
  if (!fs.existsSync(mainPath)) {
    throw new Error(`Flutter entrypoint not found at ${mainPath}`);
  }
  return {
    dir,
    name,
    version: parsePubspecVersion(text) ?? "0.0.0",
    pubspecPath,
    mainPath,
  };
}
