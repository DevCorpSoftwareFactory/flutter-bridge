/**
 * Helpers for producing MCP tool results: a short human summary plus the full
 * structured payload as JSON text, and image results for screenshots.
 */
export interface ToolResult {
  [key: string]: unknown;
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
}

export function textResult(summary: string, data?: unknown): ToolResult {
  const parts = [summary];
  if (data !== undefined) parts.push(JSON.stringify(data, null, 2));
  return { content: [{ type: "text", text: parts.join("\n\n") }] };
}

export function jsonResult(data: unknown, summary?: string): ToolResult {
  const text = summary ? `${summary}\n\n${JSON.stringify(data, null, 2)}` : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text }] };
}

export function imageResult(
  summary: string,
  image: { data: string; mimeType?: string },
  extra?: unknown,
): ToolResult {
  const content: ToolResult["content"] = [
    { type: "text", text: summary },
    { type: "image", data: image.data, mimeType: image.mimeType ?? "image/png" },
  ];
  if (extra !== undefined) content.push({ type: "text", text: JSON.stringify(extra, null, 2) });
  return { content };
}

export function errorResult(code: string, message: string, details?: unknown): ToolResult {
  const payload = { error: { code, message, ...(details !== undefined ? { details } : {}) } };
  return {
    content: [{ type: "text", text: `Error [${code}]: ${message}\n\n${JSON.stringify(payload, null, 2)}` }],
    isError: true,
  };
}
