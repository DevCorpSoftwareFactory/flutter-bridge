export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function truncate(text: string, max = 4000): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}… (${text.length - max} chars truncated)`;
}

export function summarize(value: unknown, max = 600): string {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  return truncate(text ?? "null", max);
}

/**
 * Converts a Dart VM Service value into plain JSON, replacing deeply nested
 * or oversized structures with summary strings. VM objects are already JSON,
 * but diagnostics trees can be very large.
 */
export function compact(value: unknown, depth = 0, maxDepth = 8): unknown {
  if (depth >= maxDepth) return "<nested>";
  if (Array.isArray(value)) {
    const limit = 200;
    const items = value.slice(0, limit).map((v) => compact(v, depth + 1, maxDepth));
    if (value.length > limit) items.push(`<${value.length - limit} more items>`);
    return items;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = compact(v, depth + 1, maxDepth);
    return out;
  }
  if (typeof value === "string" && value.length > 20000) {
    return `${value.slice(0, 20000)}… (${value.length - 20000} chars truncated)`;
  }
  return value;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
