import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

export type Runner = (command: string, args: string[], options: RunOptions) => Promise<CommandResult>;

/** Windows needs cmd.exe for `flutter`/`.bat`; argv stays escaped. */
export function spawnCommand(bin: string, args: string[]): { command: string; args: string[] } {
  if (process.platform !== "win32") return { command: bin, args };
  const isBatch = /\.(bat|cmd)$/i.test(bin) || bin.toLowerCase() === "flutter";
  if (!isBatch) return { command: bin, args };
  return { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", bin, ...args] };
}

export const defaultRunner: Runner = (command, args, options) => {
  const resolved = spawnCommand(command, args);
  return new Promise((resolve, reject) => {
    const proc = spawn(resolved.command, resolved.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (data: Buffer) => {
      stdout += data.toString();
    });
    proc.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });
    proc.on("error", reject);
    proc.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
};

export function findUp(start: string, fileName: string): string | undefined {
  let current = path.resolve(start);
  for (;;) {
    const candidate = path.join(current, fileName);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function readFileIfExists(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

export function backupFile(file: string): string | undefined {
  if (!fs.existsSync(file)) return undefined;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = `${file}.bak-${stamp}`;
  fs.copyFileSync(file, backup);
  return backup;
}

export function writeFileWithBackup(file: string, content: string): string | undefined {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const backup = backupFile(file);
  fs.writeFileSync(file, content);
  return backup;
}

export function readJson(file: string): unknown {
  const text = fs.readFileSync(file, "utf8");
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`invalid JSON in ${file}: ${String(err)}`);
  }
}

export function writeJson(file: string, value: unknown): string | undefined {
  return writeFileWithBackup(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function homeDir(): string {
  return os.homedir();
}

export function pathExists(file: string): boolean {
  return fs.existsSync(file);
}
