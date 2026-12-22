const MAX_EVENT_CHARS = 16_000;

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
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/giu, "Bearer [REDACTED_TOKEN]"],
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

/**
 * Redact common secrets and clip oversized payloads before persisting raw events into L2.
 * Returns whether any secret pattern or clipping modified the input.
 */
export function redactEventText(raw: string): {
  text: string;
  redacted: boolean;
} {
  let text = raw.replace(/\r\n/gu, "\n");
  let redacted = false;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    const next = text.replace(pattern, replacement);
    if (next !== text) {
      text = next;
      redacted = true;
    }
  }
  if (text.length > MAX_EVENT_CHARS) {
    text = `${text.slice(0, MAX_EVENT_CHARS)}\n[truncated ${text.length - MAX_EVENT_CHARS} chars]`;
    redacted = true;
  }
  return { text, redacted };
}
