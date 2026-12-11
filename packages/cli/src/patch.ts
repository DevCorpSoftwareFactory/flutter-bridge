export interface PatchOptions {
  importLine?: string;
  callLine?: string;
}

export interface PatchResult {
  content: string;
  changed: boolean;
  reason?: string;
}

const MARKER = "initDevBridge(";

/**
 * Inserts the bridge bootstrap into `main.dart` without rewriting user code:
 * the import goes after the last import, and the call goes right after
 * `WidgetsFlutterBinding.ensureInitialized();` or after the `runApp(...)`
 * statement. Running it twice is a no-op.
 */
export function patchMain(source: string, options: PatchOptions = {}): PatchResult {
  const importLine = options.importLine ?? "import 'dev_bridge.dart';";
  const callLine = options.callLine ?? "initDevBridge();";

  if (source.includes(MARKER)) {
    return { content: source, changed: false, reason: "already initialized" };
  }

  let content = source;
  if (!content.includes(importLine)) {
    const importIndex = lastImportEnd(content);
    if (importIndex >= 0) {
      content = `${content.slice(0, importIndex)}\n${importLine}${content.slice(importIndex)}`;
    } else {
      content = `${importLine}\n${content}`;
    }
  }

  const anchor = findAnchor(content);
  if (!anchor) {
    return {
      content: source,
      changed: false,
      reason: "no anchor found: add initDevBridge(); manually inside main()",
    };
  }

  const { index, indent } = anchor;
  const insertion = `${content.slice(0, index)}\n${indent}${callLine}${content.slice(index)}`;
  return { content: insertion, changed: true };
}

function lastImportEnd(content: string): number {
  const regex = /^import\s+[^;]+;$/gm;
  let end = -1;
  for (const match of content.matchAll(regex)) {
    end = (match.index ?? -1) + match[0].length;
  }
  return end;
}

function findAnchor(content: string): { index: number; indent: string } | undefined {
  const ensure = "WidgetsFlutterBinding.ensureInitialized();";
  const ensureIndex = content.indexOf(ensure);
  if (ensureIndex >= 0) {
    const lineStart = content.lastIndexOf("\n", ensureIndex) + 1;
    const indent = /^\s*/.exec(content.slice(lineStart))?.[0] ?? "";
    return { index: ensureIndex + ensure.length, indent };
  }

  const runAppIndex = content.indexOf("runApp(");
  if (runAppIndex < 0) return undefined;
  const open = content.indexOf("(", runAppIndex);
  let depth = 0;
  let inString = false;
  let quote = "";
  let escaped = false;
  let close = -1;
  for (let i = open; i < content.length; i++) {
    const ch = content[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) inString = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return undefined;
  const semicolon = content.indexOf(";", close);
  if (semicolon < 0) return undefined;
  const lineStart = content.lastIndexOf("\n", runAppIndex) + 1;
  const indent = /^\s*/.exec(content.slice(lineStart))?.[0] ?? "";
  return { index: semicolon + 1, indent };
}
