/**
 * Unified secret redaction for host persistence, tool logs, native subagent projections,
 * and upstream diagnostic sanitization.
 */

const SECRET_KEY_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|secret|client[_-]?secret|password|passwd|private[_-]?key|token|密码)$/iu;

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
    "[REDACTED_PRIVATE_KEY]",
  ],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/gu, "[REDACTED_PRIVATE_KEY]"],
  [
    /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]*):([^/\s@]+)@/gu,
    "$1$2:[REDACTED]@",
  ],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, "[REDACTED_AWS_KEY]"],
  [/\bxox[a-z](?:\.xox[a-z])?-[0-9A-Za-z-]{10,}\b/gu, "[REDACTED_SLACK_TOKEN]"],
  [/\b(?:sk|pk|rk)-(?:proj-|live-|test-)?[\w-]{12,}\b/gu, "[REDACTED_KEY]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[\w]{16,}\b/gu, "[REDACTED_GH_TOKEN]"],
  [/\bgithub_pat_[\w_]{16,}\b/gu, "[REDACTED_GH_PAT]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/giu, "Bearer [REDACTED]"],
  [
    /("(?:[^"\\:\r\n]{0,40}(?:api[_ -]?key|access[_ -]?key|secret|password|passwd|token|密码)[^"\\:\r\n]{0,20})"\s*:\s*")((?:\\.|[^"\\\r\n])+)(")/giu,
    "$1[REDACTED]$3",
  ],
  [
    /('(?:[^'\\:\r\n]{0,40}(?:api[_ -]?key|access[_ -]?key|secret|password|passwd|token|密码)[^'\\:\r\n]{0,20})'\s*:\s*')((?:\\.|[^'\\\r\n])+)(')/giu,
    "$1[REDACTED]$3",
  ],
  [
    /((?:api[_ -]?key|secret|password|passwd|token|密码)\s*[:=：]\s*)(\S+)/giu,
    "$1[REDACTED]",
  ],
];

export interface RedactJsonOptions {
  readonly maxDepth?: number;
  readonly maxArrayLength?: number;
}

/** Redact inline secret patterns from arbitrary text and report whether any pattern matched. */
export function redactSecrets(
  raw: string,
  options?: { readonly normalizeLineEndings?: boolean },
): { text: string; redacted: boolean } {
  let text =
    options?.normalizeLineEndings === true ? raw.replaceAll("\r\n", "\n") : raw;
  let redacted = false;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    const next = text.replace(pattern, replacement);
    if (next !== text) {
      text = next;
      redacted = true;
    }
  }
  return { text, redacted };
}

/** Redact inline secret patterns from text, returning the scrubbed string directly. */
export function sanitizeSecretText(raw: string): string {
  return redactSecrets(raw).text;
}

/** Test whether an object property key names a secret credential field. */
export function isSecretFieldKey(key: string): boolean {
  return SECRET_KEY_RE.test(key);
}

/** Recursively scrub secret keys and inline secret strings from a parsed JSON value. */
export function redactJsonValue(
  value: unknown,
  options?: RedactJsonOptions,
  depth = 0,
): unknown {
  const maxDepth = options?.maxDepth ?? 8;
  const maxArrayLength = options?.maxArrayLength ?? 64;
  if (depth > maxDepth) {
    return "[Truncated]";
  }
  if (typeof value === "string") {
    return sanitizeSecretText(value);
  }
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, maxArrayLength)
      .map((item) => redactJsonValue(item, options, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (
        isSecretFieldKey(key) &&
        typeof item === "string" &&
        item.length > 0
      ) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactJsonValue(item, options, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}
