import { errorMessage } from "./errors.js";

/** Severity of an internal, best-effort failure reported on a `diagnostic` event. */
export type DiagnosticLevel = "debug" | "warn" | "error";

/**
 * An observable record of an operation that failed but did not abort the
 * caller. Emitters (FlutterTool, VmClient) publish these on the `diagnostic`
 * event and the session copies them into its LogStore, so no failure is
 * swallowed silently. Messages must never contain secrets: they only describe
 * the operation, never a token-bearing VM service URI.
 */
export interface Diagnostic {
  level: DiagnosticLevel;
  /** Stable operation name, e.g. `app.stop`, `resubscribe`, `kill-wait`. */
  operation: string;
  message: string;
  error?: string;
}

export const DIAGNOSTIC_EVENT = "diagnostic";

/** Builds a diagnostic, converting the error to a stable string when present. */
export function diagnostic(
  level: DiagnosticLevel,
  operation: string,
  message: string,
  error?: unknown,
): Diagnostic {
  return {
    level,
    operation,
    message,
    ...(error !== undefined ? { error: errorMessage(error) } : {}),
  };
}
