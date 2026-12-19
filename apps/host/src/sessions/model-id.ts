/**
 * The model id a later launch can hand a CLI.
 *
 * What a runtime reports for the transcript ("Grok 4.7 256K High") is a label.
 * Multica keeps that label off the next `--model` (`cursorUsageModel` is usage
 * only; `buildCursorArgs` passes the configured id). A label has whitespace;
 * the ids these CLIs take do not.
 */
export function modelAskedFor(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const id = value.trim();
  if (id === "" || /\s/u.test(id)) {
    return null;
  }
  return id;
}
