import type {
  AgentView,
  ProjectSkillView,
  SkillConflict,
  SkillPlacementView,
  SkillPlacementState,
  SkillSource,
  SkillView,
  SkillRootsView,
} from "@yuki/client-contracts";
import { machineOfAgent } from "../../../services/agent-machine";
import { runtimeName } from "../../../services/machine-refusal";
import { uiText } from "../../../i18n";

export type LibraryTarget = Pick<
  AgentView,
  "id" | "name" | "machineId" | "runtime"
> & { legacy?: readonly string[] };

/** A key of the client's words. */
export type MessageKey = Parameters<typeof uiText>[0];

/**
 * A git address as `owner/repo`: the last two of its path, of whichever way it was written
 * (`https://host/owner/repo.git`, `git@host:owner/repo`, `ssh://git@host/owner/repo`), or of a
 * page of the repository someone pasted (`…/tree/main/skills/x`).
 */
export function shortGit(address: string): string {
  const trimmed = address
    .trim()
    .replace(/[?#].*$/u, "")
    .replace(/\/+$/u, "");
  const hasHost =
    /^[a-z+][a-z0-9+.-]*:\/\//iu.test(trimmed) ||
    /^[^/]+@[^/]+[:/]/u.test(trimmed);
  const bare = trimmed
    .replace(/^[a-z+][a-z0-9+.-]*:\/\//iu, "")
    .replace(/\/(?:tree|blob)\/.*$/iu, "")
    .replace(/\.git$/iu, "");
  // `git@host:owner/repo`: the path follows a colon, not a slash.
  const scp = /^(?:[^@/]+@)?[^:/]+:(.+)$/u.exec(bare);
  const path = scp
    ? (scp[1] ?? "")
    : hasHost
      ? bare.replace(/^[^/]*\//u, "") || bare
      : bare;
  const parts = path.split("/").filter((part) => part !== "");
  return parts.length > 2 ? parts.slice(-2).join("/") : path;
}

/** Where a skill came from, as a list row says it: a local folder, or `owner/repo`. */
export function sourceShort(source: SkillSource): string {
  // A skill made in the library came from no folder.
  if (source.kind === "folder") {
    return source.path === ""
      ? uiText("librarySourceNew")
      : uiText("librarySourceFolder");
  }
  return shortGit(source.url);
}

/** Where a skill came from, as its dialog says it: the folder, or the address and what was read of the repository. */
export function sourceParts(source: SkillSource): string[] {
  if (source.kind === "folder") {
    return [source.path];
  }
  return [
    source.url,
    ...(source.ref === null ? [] : [source.ref]),
    ...(source.subPath === null ? [] : [source.subPath]),
  ];
}

/** What in a skill asks to be looked at, as a row's small marks say it. */
export interface SkillMark {
  key: "missing" | "edited" | "update" | "conflict" | "copy";
  /**
   * `red` for what failed; `warning` for what waits for the user (an update, a decision); `neutral`
   * for what is only a fact (docs/DESIGN.md §9).
   */
  tone: "red" | "warning" | "neutral";
}

const markText = {
  missing: "libraryMarkMissing",
  edited: "libraryMarkEdited",
  update: "libraryMarkUpdate",
  conflict: "libraryMarkConflict",
  copy: "libraryMarkCopy",
} as const satisfies Record<SkillMark["key"], MessageKey>;

export const markLabel = (mark: SkillMark): string =>
  uiText(markText[mark.key]);

/** What the projects are given, as the library's `projects` section says it: by the project's id. */
export type Given = Record<string, ProjectSkillView[]>;

/**
 * Where a skill is placed inside the projects it is given to. The library's `list` carries the
 * folders of the agents; a project's own folders are in its `projects` section.
 */
export function projectPlacementsOf(
  skillId: string,
  given: Given | undefined,
): SkillPlacementView[] {
  return Object.values(given ?? {}).flatMap((one) =>
    one
      .filter((skill) => skill.skillId === skillId)
      .flatMap((skill) => skill.placements),
  );
}

export function marksOf(skill: SkillView, given?: Given): SkillMark[] {
  const placements = [
    ...skill.placements,
    ...projectPlacementsOf(skill.id, given),
  ];
  const out: SkillMark[] = [];
  if (skill.missing) {
    out.push({ key: "missing", tone: "red" });
  }
  // A fact, said because it is what an update will ask about first.
  if (skill.edited) {
    out.push({ key: "edited", tone: "neutral" });
  }
  if (skill.update?.state === "available") {
    out.push({ key: "update", tone: "warning" });
  }
  if (placements.some((one) => one.state === "conflict")) {
    out.push({ key: "conflict", tone: "warning" });
  }
  if (placements.some((one) => one.state === "copied")) {
    out.push({ key: "copy", tone: "neutral" });
  }
  return out;
}

/** Whether something the host did not put stands where this skill should be, for an agent or in a project. */
export function inConflict(skill: SkillView, given?: Given): boolean {
  return marksOf(skill, given).some((mark) => mark.key === "conflict");
}

const stateText = {
  linked: "libraryStateLinked",
  copied: "libraryStateCopied",
  conflict: "libraryStateConflict",
  kept: "libraryStateKept",
  error: "libraryStateError",
} as const satisfies Record<SkillPlacementState, MessageKey>;

/** How a placement stands, in a word. */
export const placementLabel = (state: SkillPlacementState): string =>
  uiText(stateText[state]);

/** How a placement stands, as a mark of state says it (docs/DESIGN.md §9): a dot in the state's colour, a cross for the one that failed. */
export function placementTone(state: SkillPlacementState): {
  color: "green" | "muted" | "warning" | "red";
  failed: boolean;
} {
  switch (state) {
    case "linked":
      return { color: "green", failed: false };
    case "copied":
    case "kept":
      return { color: "muted", failed: false };
    case "conflict":
      return { color: "warning", failed: false };
    case "error":
      return { color: "red", failed: true };
  }
}

const conflictText = {
  folder: "libraryConflictFolder",
  file: "libraryConflictFile",
  link: "libraryConflictLink",
} as const satisfies Record<SkillConflict, MessageKey>;

/** What stands in a placement's way, as the host says of what it found. */
export const conflictLabel = (conflict: SkillConflict): string =>
  uiText(conflictText[conflict]);

/** The machine an agent is on, as the library counts it: the one it is pinned to, else this computer; where the machines are not known yet, the library's own. */
export function agentMachine(
  agent: LibraryTarget,
  primaryId: string | undefined,
  roots: SkillRootsView | undefined,
): string {
  return machineOfAgent(agent, primaryId) ?? roots?.machineId ?? "";
}

/**
 * Why an agent cannot be ticked for a skill: it is on another machine than the library, or its
 * runtime has no skills folder here (the host's `roots`); undefined where it can.
 */
export function tickBlocked(
  agent: LibraryTarget,
  roots: SkillRootsView | undefined,
  primaryId: string | undefined,
): MessageKey | undefined {
  if (!roots) {
    return undefined;
  }
  if (agentMachine(agent, primaryId, roots) !== roots.machineId) {
    return "libraryAgentOtherMachine";
  }
  if (!roots.runtimes.some((one) => one.runtime === agent.runtime)) {
    return "libraryAgentNoFolder";
  }
  return undefined;
}

/** The agents that are not ticked for a skill but read it all the same: each shares a runtime and a machine with a ticked one, so their skills folder is the ticked agent's. */
export function alsoReading(
  agents: readonly LibraryTarget[],
  tickedIds: readonly string[],
  roots: SkillRootsView | undefined,
  primaryId: string | undefined,
): LibraryTarget[] {
  const ticked = agents.filter((agent) => tickedIds.includes(agent.id));
  return agents.filter(
    (agent) =>
      !tickedIds.includes(agent.id) &&
      ticked.some(
        (one) =>
          one.runtime === agent.runtime &&
          agentMachine(one, primaryId, roots) ===
            agentMachine(agent, primaryId, roots),
      ),
  );
}

/** The runtime a placement's folder belongs to, as the interface calls it; nothing when the host does not say one. */
export const placementRuntime = (runtime: string | null): string | undefined =>
  runtime === null ? undefined : runtimeName(runtime);

/** A commit id, as a git address's `note` carries it; anything else is a sentence. */
export const commitLike = (note: string): boolean =>
  /^[0-9a-f]{7,40}$/u.test(note);
