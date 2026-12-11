/**
 * Compiles a redaction pattern. Dart/user configs often use PCRE-style inline
 * flags; JS has no (?i), so honor it by compiling case-insensitively and
 * stripping the prefix.
 */
function compilePattern(pattern: string): RegExp {
  let source = pattern;
  let flags = "gi";
  if (source.startsWith("(?i)")) source = source.slice(4);
  else if (source.startsWith("(?-i)")) {
    source = source.slice(5);
    flags = "g";
  }
  return new RegExp(source, flags);
}

export class Redactor {
  private readonly patterns: RegExp[];
  private readonly secrets = new Set<string>();

  constructor(patterns: string[]) {
    this.patterns = patterns.map((p) => compilePattern(p));
  }

  /**
   * Adds patterns for redaction without dropping the built-ins. Used by
   * `bridge_set_config` so an agent's extra rules apply to data captured
   * after the call.
   */
  addPatterns(patterns: string[]): void {
    // Compile first so a single invalid pattern cannot leave the redactor
    // half-updated.
    const compiled = patterns.map((p) => compilePattern(p));
    this.patterns.push(...compiled);
  }

  /**
   * Redacts one literal secret (the bridge auth token) wherever it appears.
   * The value is escaped, so tokens with regex metacharacters are matched
   * literally, and duplicates are ignored.
   */
  addSecret(secret: string): void {
    if (secret.length === 0) return;
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (this.secrets.has(secret)) return;
    this.secrets.add(secret);
    this.patterns.push(new RegExp(escaped, "g"));
  }

  redactText(text: string): string {
    let out = text;
    for (const pattern of this.patterns) {
      out = out.replace(pattern, (match, prefix: string | undefined) => {
        if (typeof prefix === "string" && prefix.length < match.length) {
          return `${prefix}<redacted>`;
        }
        return "<redacted>";
      });
    }
    return out;
  }

  redactValue(value: unknown, depth = 0): unknown {
    if (depth > 20) return value;
    if (typeof value === "string") return this.redactText(value);
    if (Array.isArray(value)) return value.map((v) => this.redactValue(v, depth + 1));
    if (typeof value === "object" && value !== null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (/^(authorization|cookie|set-cookie|password|secret|token|api[-_]?key)$/i.test(k)) {
          out[k] = "<redacted>";
        } else {
          out[k] = this.redactValue(v, depth + 1);
        }
      }
      return out;
    }
    return value;
  }
}
