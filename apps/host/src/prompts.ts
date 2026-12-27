/*
 * Host prompt shortcuts: SQLite persistence, strict validation, and wire publication.
 * Scope columns are soft references so shortcuts bound to archived projects or offline SSH
 * machines remain visible in Settings for inspection and repair.
 */
import {
  isValidPromptSlug,
  PROMPT_SHORTCUT_LIMITS,
  promptShortcutByteLength,
  type PromptShortcutCreateInput,
  type PromptShortcutUpdateInput,
  type PromptShortcutView,
} from "@yuki/client-contracts";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { newId, type Row, type Store } from "@yuki/host-core/store";
import { op, publish, Refusal } from "@yuki/host-core/wire";

const COLUMNS =
  "id, name, slug, description, prompt, project_id, machine_id, runtime, created_at, updated_at";

const viewOf = (row: Row): PromptShortcutView => ({
  id: row.id as string,
  name: row.name as string,
  slug: row.slug as string,
  description: (row.description as string | null) ?? null,
  prompt: row.prompt as string,
  projectId: (row.project_id as string | null) ?? null,
  machineId: (row.machine_id as string | null) ?? null,
  runtime: (row.runtime as string | null) ?? null,
  createdAt: row.created_at as number,
  updatedAt: row.updated_at as number,
});

function validateName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > PROMPT_SHORTCUT_LIMITS.name) {
    throw new Refusal(
      "prompt_name_invalid",
      `Prompt name must be 1 to ${String(PROMPT_SHORTCUT_LIMITS.name)} characters.`,
    );
  }
  return trimmed;
}

function validateSlug(raw: string): string {
  if (!isValidPromptSlug(raw)) {
    throw new Refusal(
      "prompt_slug_invalid",
      `Prompt command must match lowercase letters, numbers, and hyphens (1 to ${String(PROMPT_SHORTCUT_LIMITS.slug)} characters).`,
    );
  }
  return raw;
}

function validateOptional(
  raw: string | null | undefined,
  max: number,
  code: string,
  label: string,
): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return null;
  }
  if (trimmed.length > max) {
    throw new Refusal(
      code,
      `${label} must be at most ${String(max)} characters.`,
    );
  }
  return trimmed;
}

function validateBody(raw: string): string {
  if (raw.trim() === "") {
    throw new Refusal("prompt_body_invalid", "Prompt text is required.");
  }
  if (promptShortcutByteLength(raw) > PROMPT_SHORTCUT_LIMITS.promptBytes) {
    throw new Refusal(
      "prompt_body_too_large",
      `Prompt text exceeds the ${String(PROMPT_SHORTCUT_LIMITS.promptBytes)} byte limit.`,
    );
  }
  return raw;
}

function runWithUniqueSlug(slug: string, write: () => void): void {
  try {
    write();
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      /UNIQUE constraint failed:\s*prompt_shortcut\.slug/iu.test(error.message)
    ) {
      throw new Refusal(
        "prompt_slug_conflict",
        `A prompt with command /${slug} already exists.`,
        { slug },
      );
    }
    throw error;
  }
}

export interface PromptShortcutsDeps {
  readonly store: Store;
  readonly wire: Wire;
  readonly now?: (() => number) | undefined;
}

export class PromptShortcuts {
  readonly #store: Store;
  readonly #wire: Wire;
  readonly #now: () => number;

  constructor(deps: PromptShortcutsDeps) {
    this.#store = deps.store;
    this.#wire = deps.wire;
    this.#now = deps.now ?? Date.now;
  }

  list(): PromptShortcutView[] {
    return this.#store
      .all(
        `SELECT ${COLUMNS} FROM prompt_shortcut ORDER BY slug ASC, created_at ASC`,
      )
      .map(viewOf);
  }

  get(id: string): PromptShortcutView | undefined {
    const row = this.#store.get(
      `SELECT ${COLUMNS} FROM prompt_shortcut WHERE id = ?`,
      id,
    );
    return row === undefined ? undefined : viewOf(row);
  }

  create(input: PromptShortcutCreateInput): PromptShortcutView {
    const name = validateName(input.name);
    const slug = validateSlug(input.slug);
    const description = validateOptional(
      input.description,
      PROMPT_SHORTCUT_LIMITS.description,
      "prompt_description_invalid",
      "Prompt description",
    );
    const prompt = validateBody(input.prompt);
    const projectId = validateOptional(
      input.projectId,
      PROMPT_SHORTCUT_LIMITS.scopeId,
      "prompt_scope_invalid",
      "projectId",
    );
    const machineId = validateOptional(
      input.machineId,
      PROMPT_SHORTCUT_LIMITS.scopeId,
      "prompt_scope_invalid",
      "machineId",
    );
    const runtime = validateOptional(
      input.runtime,
      PROMPT_SHORTCUT_LIMITS.scopeId,
      "prompt_scope_invalid",
      "runtime",
    );

    const id = newId();
    const now = this.#now();
    runWithUniqueSlug(slug, () => {
      this.#store.run(
        `INSERT INTO prompt_shortcut
         (id, name, slug, description, prompt, project_id, machine_id, runtime, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        name,
        slug,
        description,
        prompt,
        projectId,
        machineId,
        runtime,
        now,
        now,
      );
    });
    const created = this.get(id)!;
    this.#wire.pushNow("prompts");
    return created;
  }

  update(input: PromptShortcutUpdateInput): PromptShortcutView {
    const current = this.get(input.id);
    if (current === undefined) {
      throw new Refusal("prompt_not_found", "Prompt shortcut not found.");
    }
    const name =
      input.name === undefined ? current.name : validateName(input.name);
    const slug =
      input.slug === undefined ? current.slug : validateSlug(input.slug);
    const description =
      input.description === undefined
        ? current.description
        : validateOptional(
            input.description,
            PROMPT_SHORTCUT_LIMITS.description,
            "prompt_description_invalid",
            "Prompt description",
          );
    const prompt =
      input.prompt === undefined ? current.prompt : validateBody(input.prompt);
    const projectId =
      input.projectId === undefined
        ? current.projectId
        : validateOptional(
            input.projectId,
            PROMPT_SHORTCUT_LIMITS.scopeId,
            "prompt_scope_invalid",
            "projectId",
          );
    const machineId =
      input.machineId === undefined
        ? current.machineId
        : validateOptional(
            input.machineId,
            PROMPT_SHORTCUT_LIMITS.scopeId,
            "prompt_scope_invalid",
            "machineId",
          );
    const runtime =
      input.runtime === undefined
        ? current.runtime
        : validateOptional(
            input.runtime,
            PROMPT_SHORTCUT_LIMITS.scopeId,
            "prompt_scope_invalid",
            "runtime",
          );

    const updatedAt = this.#now();
    runWithUniqueSlug(slug, () => {
      this.#store.run(
        `UPDATE prompt_shortcut
         SET name = ?, slug = ?, description = ?, prompt = ?,
             project_id = ?, machine_id = ?, runtime = ?, updated_at = ?
         WHERE id = ?`,
        name,
        slug,
        description,
        prompt,
        projectId,
        machineId,
        runtime,
        updatedAt,
        current.id,
      );
    });
    const updated = this.get(current.id)!;
    this.#wire.pushNow("prompts");
    return updated;
  }

  delete(id: string): boolean {
    const deleted =
      Number(
        this.#store.run("DELETE FROM prompt_shortcut WHERE id = ?", id).changes,
      ) > 0;
    if (deleted) {
      this.#wire.pushNow("prompts");
    }
    return deleted;
  }

  register(): () => void {
    const offs = [
      publish(
        this.#wire,
        "prompts",
        { list: () => this.list() },
        { eager: true },
      ),
      op(this.#wire, "prompts", "create", (args) => ({
        prompt: this.create({
          name: args.optionalString("name") ?? "",
          slug: args.optionalString("slug") ?? "",
          description: args.nullableString("description"),
          prompt: args.optionalString("prompt") ?? "",
          projectId: args.nullableString("projectId"),
          machineId: args.nullableString("machineId"),
          runtime: args.nullableString("runtime"),
        }),
      })),
      op(this.#wire, "prompts", "update", (args) => ({
        prompt: this.update({
          id: args.string("id"),
          name: args.optionalString("name"),
          slug: args.optionalString("slug"),
          description: args.nullableString("description"),
          prompt: args.optionalString("prompt"),
          projectId: args.nullableString("projectId"),
          machineId: args.nullableString("machineId"),
          runtime: args.nullableString("runtime"),
        }),
      })),
      op(this.#wire, "prompts", "delete", (args) => ({
        deleted: this.delete(args.string("id")),
      })),
    ];
    return () => {
      for (const off of offs) {
        off();
      }
    };
  }
}
