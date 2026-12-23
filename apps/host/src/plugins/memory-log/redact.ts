import { redactSecrets } from "../../redact";

export const MAX_EVENT_CHARS = 16_000;
export const MAX_FULL_BLOB_CHARS = 512_000;

export interface RedactedEventText {
  text: string;
  redacted: boolean;
  fullText?: string;
}

/**
 * Redact common secrets and clip oversized payloads before persisting raw events into L2.
 * Returns whether any secret pattern or clipping modified the input, plus the secret-redacted
 * full text (capped at `MAX_FULL_BLOB_CHARS`) when hot-table clipping occurred.
 */
export function redactEventText(raw: string): RedactedEventText {
  const scrubbed = redactSecrets(raw, { normalizeLineEndings: true });
  let { text, redacted } = scrubbed;
  if (text.length > MAX_EVENT_CHARS) {
    const fullText =
      text.length <= MAX_FULL_BLOB_CHARS
        ? text
        : `${text.slice(0, MAX_FULL_BLOB_CHARS)}\n[blob capped: omitted ${text.length - MAX_FULL_BLOB_CHARS} chars]`;
    text = `${text.slice(0, MAX_EVENT_CHARS)}\n[truncated ${text.length - MAX_EVENT_CHARS} chars]`;
    redacted = true;
    return { text, redacted, fullText };
  }
  return { text, redacted };
}
