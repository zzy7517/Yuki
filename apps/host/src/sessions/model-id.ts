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

/** The model's own name out of an agent's `runtime:modelId`. */
export function modelIdOf(model: string | null): string | null {
  if (model === null) {
    return null;
  }
  const cut = model.indexOf(":");
  return cut <= 0 ? model : model.slice(cut + 1);
}

/**
 * The id the next launch passes. A display name the runtime reported is not
 * one (`model-id.ts`); the agent's id is used instead, as Multica keeps the
 * configured id on `--model` and the label off it.
 */
export function modelForLaunch(
  stored: string | null,
  agentModel: string | null,
): string | null {
  return modelAskedFor(stored) ?? modelAskedFor(modelIdOf(agentModel));
}
