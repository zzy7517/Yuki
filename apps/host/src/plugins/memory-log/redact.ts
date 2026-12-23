import { redactSecrets } from "../../redact";

const MAX_EVENT_CHARS = 16_000;

/**
 * Redact common secrets and clip oversized payloads before persisting raw events into L2.
 * Returns whether any secret pattern or clipping modified the input.
 */
export function redactEventText(raw: string): {
  text: string;
  redacted: boolean;
} {
  const scrubbed = redactSecrets(raw, { normalizeLineEndings: true });
  let { text, redacted } = scrubbed;
  if (text.length > MAX_EVENT_CHARS) {
    text = `${text.slice(0, MAX_EVENT_CHARS)}\n[truncated ${text.length - MAX_EVENT_CHARS} chars]`;
    redacted = true;
  }
  return { text, redacted };
}
