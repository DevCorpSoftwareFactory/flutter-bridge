import path from "node:path";

export interface Config {
  flutterBin: string;
  appDir: string;
  vmServiceUri?: string;
  deviceId?: string;
  bridgeAuthToken?: string;
  resourceDir: string;
  logBufferSize: number;
  redactPatterns: string[];
  allowEval: boolean;
  allowStateWrite: boolean;
  callTimeoutMs: number;
  launchTimeoutMs: number;
}

const BUILT_IN_REDACTIONS = [
  "(?i)(authorization\\s*[:=]\\s*)[^\\r\\n]+",
  "(?i)(cookie\\s*[:=]\\s*)[^\\r\\n]+",
  "(?i)(set-cookie\\s*[:=]\\s*)[^\\r\\n]+",
  "(?i)(bearer\\s+)[A-Za-z0-9._~+/=-]+",
];

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function parseExtraRedactions(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    flutterBin: env.FLUTTER_BIN ?? "flutter",
    appDir: path.resolve(env.APP_DIR ?? process.cwd()),
    vmServiceUri: env.VM_SERVICE_URI || undefined,
    deviceId: env.DEVICE_ID || undefined,
    bridgeAuthToken: env.BRIDGE_AUTH_TOKEN || undefined,
    resourceDir: path.resolve(env.BRIDGE_RESOURCE_DIR ?? path.join(process.cwd(), ".flutter_bridge")),
    logBufferSize: Number.parseInt(env.BRIDGE_LOG_BUFFER ?? "10000", 10) || 10000,
    redactPatterns: [...BUILT_IN_REDACTIONS, ...parseExtraRedactions(env.BRIDGE_REDACT)],
    allowEval: parseBool(env.BRIDGE_ALLOW_EVAL, false),
    allowStateWrite: parseBool(env.BRIDGE_ALLOW_STATE_WRITE, false),
    callTimeoutMs: Number.parseInt(env.BRIDGE_CALL_TIMEOUT_MS ?? "30000", 10) || 30000,
    launchTimeoutMs: Number.parseInt(env.BRIDGE_LAUNCH_TIMEOUT_MS ?? "180000", 10) || 180000,
  };
}
