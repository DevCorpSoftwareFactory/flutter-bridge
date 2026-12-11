/**
 * Helpers for producing MCP tool results: a short human summary plus the full
 * structured payload as JSON text, and image results for screenshots.
 *
 * Payloads larger than the safe inline size are stored whole and delivered in
 * ordered pages (see payloads.ts); they are never truncated.
 */
import { payloadStore } from "./payloads.js";

export interface ToolResult {
  [key: string]: unknown;
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
}

/** Keeps one MCP message far below the 16 MiB transport limit. */
export const MAX_INLINE_CHARS = 400_000;

export function payloadText(data: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(data, null, 2);
  } catch (err) {
    return JSON.stringify({ error: { code: "INTERNAL", message: `could not serialize result: ${String(err)}` } });
  }
  if (text.length <= MAX_INLINE_CHARS) return text;

  const stored = payloadStore.put(text);
  const first = payloadStore.page(stored.id, 1);
  if (!first) return JSON.stringify({ error: { code: "INTERNAL", message: "could not page the result" } });
  return JSON.stringify(
    {
      paged: true,
      payloadId: first.payloadId,
      page: first.page,
      totalPages: first.totalPages,
      totalChars: first.totalChars,
      chunk: first.chunk,
      nextPage: first.nextPage,
      complete: first.complete,
      note: "Result is larger than the inline limit. Concatenate the chunk fields in page order, or fetch each page with payload_page.",
    },
    null,
    2,
  );
}

export function textResult(summary: string, data?: unknown): ToolResult {
  const parts = [summary];
  if (data !== undefined) parts.push(payloadText(data));
  return { content: [{ type: "text", text: parts.join("\n\n") }] };
}

export function jsonResult(data: unknown, summary?: string): ToolResult {
  const text = summary ? `${summary}\n\n${payloadText(data)}` : payloadText(data);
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

/**
 * Serializes without the paging layer. Used by payload_page, whose chunk is
 * already sized below the inline cap; paging it again would recurse.
 */
export function rawJsonResult(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}
