/**
 * Cursor CLI lists a model once for each effort (and speed) it serves it at
 * (`grok-4.7-low`, `grok-4.7-high-fast`, …). The picker offers one model per family,
 * with the efforts there are hanging on that choice; opening a session maps the
 * family and an effort back to Cursor's id (as magpie's `cursor_models.go` does).
 */
import type { ModelEntry } from "@botiverse/oar";

/** Effort words in Cursor's ids, the level we name them, and the words names use. */
const CURSOR_EFFORTS = [
  { word: "extra-high", level: "xhigh", label: "Extra High" },
  { word: "xhigh", level: "xhigh", label: "Extra High" },
  { word: "minimal", level: "minimal", label: "Minimal" },
  { word: "none", level: "none", label: "None" },
  { word: "low", level: "low", label: "Low" },
  { word: "medium", level: "medium", label: "Medium" },
  { word: "high", level: "high", label: "High" },
  { word: "max", level: "max", label: "Max" },
] as const;

const LEVEL_RANK = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export interface CursorListedModel {
  id: string;
  name: string;
  default?: boolean;
}

interface CursorFamily {
  id: string;
  variants: CursorListedModel[];
  /** Each variant's effort; "" when the id names none. */
  efforts: string[];
}

/** A Cursor id taken apart: its family, and the effort ("" for none named). */
export function splitCursorId(id: string): { family: string; effort: string } {
  let s = id;
  let fast = false;
  let thinking = false;
  if (s.endsWith("-fast") && s.length > 5) {
    s = s.slice(0, -5);
    fast = true;
  }
  if (s.endsWith("-thinking") && s.length > 9) {
    s = s.slice(0, -9);
    thinking = true;
  }
  let effort = "";
  for (const entry of CURSOR_EFFORTS) {
    const suffix = `-${entry.word}`;
    if (s.endsWith(suffix) && s.length > suffix.length) {
      s = s.slice(0, -suffix.length);
      effort = entry.level;
      break;
    }
  }
  if (!thinking && s.endsWith("-thinking") && s.length > 9) {
    s = s.slice(0, -9);
    thinking = true;
  }
  if (thinking) {
    s += "-thinking";
  }
  if (fast) {
    s += "-fast";
  }
  return { family: s, effort };
}

function cursorLabel(level: string): string {
  return CURSOR_EFFORTS.find((entry) => entry.level === level)?.label ?? "";
}

/** Name with the first run of these words taken out, and whether it had them. */
function withoutWords(name: string, words: string): [string, boolean] {
  const ns = name.split(/\s+/u).filter(Boolean);
  const ws = words.split(/\s+/u).filter(Boolean);
  if (ws.length === 0) {
    return [name, false];
  }
  for (let i = 0; i + ws.length <= ns.length; i++) {
    if (ns.slice(i, i + ws.length).every((part, j) => part === ws[j])) {
      return [[...ns.slice(0, i), ...ns.slice(i + ws.length)].join(" "), true];
    }
  }
  return [name, false];
}

function familiesOf(raw: readonly CursorListedModel[]): CursorFamily[] {
  const out: CursorFamily[] = [];
  const by = new Map<string, CursorFamily>();
  for (const model of raw) {
    const { family, effort } = splitCursorId(model.id);
    let group = by.get(family);
    if (group === undefined) {
      group = { id: family, variants: [], efforts: [] };
      by.set(family, group);
      out.push(group);
    }
    group.variants.push(model);
    group.efforts.push(effort);
  }
  return out;
}

/**
 * The id for each effort, "" the one Cursor picks by default: the one without
 * an effort in its id, else the one whose name doesn't say its effort, else
 * medium, else the first.
 */
function byEffort(family: CursorFamily): Record<string, string> {
  const out: Record<string, string> = {};
  let def = family.efforts.indexOf("");
  for (let i = 0; i < family.variants.length; i++) {
    const effort = family.efforts[i]!;
    const id = family.variants[i]!.id;
    if (out[effort] === undefined) {
      out[effort] = id;
    }
    if (def < 0 && effort !== "") {
      const [, said] = withoutWords(
        family.variants[i]!.name,
        cursorLabel(effort),
      );
      if (!said) {
        def = i;
      }
    }
  }
  if (def < 0) {
    const medium = family.efforts.indexOf("medium");
    def = medium >= 0 ? medium : 0;
  }
  out[""] = family.variants[def]!.id;
  return out;
}

function familyModel(family: CursorFamily): CursorListedModel & {
  efforts: string[];
  defaultEffort?: string;
} {
  const variants = byEffort(family);
  const def = variants[""]!;
  let name = family.id;
  let isDefault = false;
  for (let i = 0; i < family.variants.length; i++) {
    const variant = family.variants[i]!;
    if (variant.id === def) {
      [name] = withoutWords(variant.name, cursorLabel(family.efforts[i]!));
      isDefault = variant.default === true;
    }
  }
  const efforts = LEVEL_RANK.filter((level) => family.efforts.includes(level));
  const defaultEffort =
    family.efforts[family.variants.findIndex((v) => v.id === def)];
  return {
    id: family.id,
    name,
    ...(isDefault ? { default: true } : {}),
    efforts,
    ...(defaultEffort !== undefined && defaultEffort !== ""
      ? { defaultEffort }
      : {}),
  };
}

/** Cursor's list with each family one model; a family of one keeps Cursor's id and name. */
export function collapseCursorModels(
  raw: readonly CursorListedModel[],
): Array<CursorListedModel & { efforts: string[]; defaultEffort?: string }> {
  const out: Array<
    CursorListedModel & { efforts: string[]; defaultEffort?: string }
  > = [];
  for (const family of familiesOf(raw)) {
    if (family.variants.length === 1) {
      const alone = family.variants[0]!;
      out.push({ ...alone, efforts: [] });
      continue;
    }
    out.push(familyModel(family));
  }
  return out;
}

/** ModelEntry list for oar: collapsed families, efforts as `effortLevels`. */
export function projectCursorModels(
  raw: readonly CursorListedModel[],
): ModelEntry[] {
  return collapseCursorModels(raw).map((model) => ({
    id: model.id,
    ...(model.name === model.id ? {} : { displayName: model.name }),
    ...(model.default === true ? { default: true as const } : {}),
    ...(model.efforts.length > 0 ? { effortLevels: model.efforts } : {}),
    ...(model.defaultEffort !== undefined
      ? { defaultEffort: model.defaultEffort }
      : {}),
  }));
}

/**
 * The concrete Cursor id for a family (or a legacy variant id) at an effort.
 * Absent effort uses the family's default. An id that stands for no family is
 * returned as asked.
 */
export function resolveCursorModelId(
  raw: readonly CursorListedModel[],
  model: string,
  effort?: string,
): string {
  // A name the CLI reported ("Grok 4.7 256K High") is not an id. With no effort
  // asked, that variant is the one to pass; an effort still hangs on its family.
  const named = raw.find((entry) => entry.name === model);
  if (named !== undefined && (effort === undefined || effort === "")) {
    return named.id;
  }
  const asked = named?.id ?? model;
  const groups = familiesOf(raw);
  const family =
    groups.find((entry) => entry.id === asked && entry.variants.length > 1) ??
    ((): CursorFamily | undefined => {
      const { family: base } = splitCursorId(asked);
      if (base === asked) {
        return undefined;
      }
      const found = groups.find(
        (entry) =>
          entry.id === base &&
          entry.variants.length > 1 &&
          entry.variants.some((variant) => variant.id === asked),
      );
      return found;
    })();
  if (family === undefined) {
    return asked;
  }
  const variants = byEffort(family);
  if (effort !== undefined && effort !== "") {
    const picked = variants[effort];
    if (picked !== undefined) {
      return picked;
    }
    throw new Error(
      `Cursor model ${family.id} does not offer effort ${effort}; it lists ${
        Object.keys(variants)
          .filter((key) => key !== "")
          .join(", ") || "none"
      }`,
    );
  }
  return variants[""]!;
}
