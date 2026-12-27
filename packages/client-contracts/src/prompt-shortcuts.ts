/**
 * Prompt Shortcuts: reusable prompt templates triggered with `/` (or Chinese `、`)
 * in chat and task composers, with optional 3-axis scoping (project, machine, runtime).
 */

export const PROMPT_SHORTCUT_LIMITS = {
  name: 60,
  slug: 40,
  description: 240,
  promptBytes: 256 * 1024,
  scopeId: 200,
} as const;

export const PROMPT_SHORTCUT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/u;

export interface PromptShortcutScope {
  projectId: string | null;
  machineId: string | null;
  runtime: string | null;
}

export interface PromptShortcutView extends PromptShortcutScope {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  prompt: string;
  createdAt: number;
  updatedAt: number;
}

export interface PromptShortcutCreateInput {
  name: string;
  slug: string;
  description?: string | null | undefined;
  prompt: string;
  projectId?: string | null | undefined;
  machineId?: string | null | undefined;
  runtime?: string | null | undefined;
}

export type PromptShortcutUpdateInput = { id: string } & {
  [K in keyof PromptShortcutCreateInput]?:
    | PromptShortcutCreateInput[K]
    | undefined;
};

export interface PromptShortcutArgs {
  create: PromptShortcutCreateInput;
  update: PromptShortcutUpdateInput;
  delete: { id: string };
}

export interface PromptShortcutResults {
  create: { prompt: PromptShortcutView };
  update: { prompt: PromptShortcutView };
  delete: { deleted: boolean };
}

export interface PromptShortcutSections {
  list: PromptShortcutView[];
}

export type PromptShortcutMismatchAxis = "project" | "machine" | "runtime";

export type PromptShortcutAvailability =
  | { kind: "available" }
  | { kind: "unavailable"; axis: PromptShortcutMismatchAxis; expected: string };

export interface PromptShortcutCandidate {
  readonly shortcut: PromptShortcutView;
  readonly availability: PromptShortcutAvailability;
  readonly rank: number;
  readonly exactSlug: boolean;
}

export interface LeadingSlashTrigger {
  readonly trigger: "/" | "、";
  readonly query: string;
  readonly rawQuery: string;
  readonly hasArgs: boolean;
}

const utf8Encoder = new TextEncoder();

export const promptShortcutByteLength = (value: string): number =>
  utf8Encoder.encode(value).byteLength;

export const slugifyPromptName = (name: string): string =>
  name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, PROMPT_SHORTCUT_LIMITS.slug);

export const isValidPromptSlug = (slug: string): boolean =>
  PROMPT_SHORTCUT_SLUG_PATTERN.test(slug);

/** True when `name` conveys meaning beyond `/slug` (e.g. CJK titles or distinct aliases). */
export function hasDistinctPromptName(name: string, slug: string): boolean {
  const trimmed = name.trim();
  if (trimmed === "") {
    return false;
  }
  const normalized = trimmed
    .toLowerCase()
    .replaceAll(/[\s_-]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "");
  return normalized !== slug.toLowerCase();
}

/** Check 3-axis scope compatibility in deterministic `project -> machine -> runtime` order. */
export function resolvePromptShortcutAvailability(
  shortcut: PromptShortcutScope,
  context: PromptShortcutScope,
): PromptShortcutAvailability {
  if (shortcut.projectId !== null && shortcut.projectId !== context.projectId) {
    return {
      kind: "unavailable",
      axis: "project",
      expected: shortcut.projectId,
    };
  }
  if (shortcut.machineId !== null && shortcut.machineId !== context.machineId) {
    return {
      kind: "unavailable",
      axis: "machine",
      expected: shortcut.machineId,
    };
  }
  if (shortcut.runtime !== null && shortcut.runtime !== context.runtime) {
    return { kind: "unavailable", axis: "runtime", expected: shortcut.runtime };
  }
  return { kind: "available" };
}

/** Rank a prompt shortcut across `slug`, `name`, and `description`; lower is stronger. */
export function rankPromptShortcutMatch(
  shortcut: Pick<PromptShortcutView, "slug" | "name" | "description">,
  query: string,
): number | null {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return 0;
  }
  const slug = shortcut.slug.toLowerCase();
  const name = shortcut.name.trim().toLowerCase();
  const desc = (shortcut.description ?? "").trim().toLowerCase();
  if (slug === needle) {
    return 0;
  }
  if (slug.startsWith(needle)) {
    return 1;
  }
  if (name === needle) {
    return 2;
  }
  if (name.startsWith(needle)) {
    return 3;
  }
  if (slug.includes(needle)) {
    return 4;
  }
  if (name.includes(needle)) {
    return 5;
  }
  if (desc !== "" && desc.includes(needle)) {
    return 6;
  }
  return null;
}

/** Filter and sort prompt candidates; incompatible entries appear only on exact `/slug`. */
export function selectPromptShortcutCandidates(
  shortcuts: readonly PromptShortcutView[],
  context: PromptShortcutScope,
  query: string,
  limit = 50,
): PromptShortcutCandidate[] {
  const needle = query.trim().toLowerCase();
  const candidates: PromptShortcutCandidate[] = [];
  for (const shortcut of shortcuts) {
    const rank = rankPromptShortcutMatch(shortcut, needle);
    if (rank === null) {
      continue;
    }
    const exactSlug = needle !== "" && shortcut.slug.toLowerCase() === needle;
    const availability = resolvePromptShortcutAvailability(shortcut, context);
    if (availability.kind !== "available" && !exactSlug) {
      continue;
    }
    candidates.push({ shortcut, availability, rank, exactSlug });
  }
  candidates.sort((a, b) => {
    const disabledDiff =
      Number(a.availability.kind !== "available") -
      Number(b.availability.kind !== "available");
    if (disabledDiff !== 0) {
      return disabledDiff;
    }
    if (needle !== "" && a.rank !== b.rank) {
      return a.rank - b.rank;
    }
    return a.shortcut.slug.localeCompare(b.shortcut.slug);
  });
  return candidates.slice(0, limit);
}

/** Parse a single-line draft beginning with `/` or Chinese `、`. */
export function parseLeadingSlashTrigger(
  text: string,
): LeadingSlashTrigger | null {
  if (text.includes("\n")) {
    return null;
  }
  const trimmed = text.trimStart();
  const first = trimmed[0];
  if (first !== "/" && first !== "、") {
    return null;
  }
  const rest = trimmed.slice(1);
  const spaceIndex = rest.search(/\s/u);
  const hasArgs = spaceIndex >= 0;
  const rawQuery = hasArgs ? rest.slice(0, spaceIndex) : rest;
  return { trigger: first, rawQuery, query: rawQuery.toLowerCase(), hasArgs };
}
