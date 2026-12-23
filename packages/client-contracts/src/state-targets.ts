/**
 * Authoritative catalog of wire state targets and section keys published by the host
 * (`publish(wire, target, sections)` and `wire.stateOf(target, ...)`).
 *
 * Mirrors `OPERATION_ACTIONS` (`./operations.ts`) for the state-push half of the protocol so
 * renaming a target or section fails at compile time and in contract parity tests rather than
 * silently yielding `undefined` on clients.
 */

export const STATE_TARGET_SECTIONS = {
  agents: ["list", "deleted"],
  archivedConversations: ["list"],
  channels: ["list"],
  collaboration: ["list"],
  conversations: [
    "list",
    "archiveCounts",
    "archiveSettings",
    "settings",
    "leaderInstructions",
    "memory",
    "globalLeader",
    "occupied",
  ],
  inbox: ["list", "approvals", "items"],
  machines: ["list"],
  mcp: ["list", "unread"],
  places: ["recent", "clones"],
  projects: ["singleLeader", "list", "deleted"],
  relay: ["status", "devices"],
  rustAcceleration: ["hosts"],
  schedules: ["list"],
  skills: ["list", "roots", "projects"],
  sshHosts: ["list", "prompt"],
  subscription: ["list"],
  tasks: ["list", "archived", "settings"],
  usage: [
    "agents",
    "days",
    "providers",
    "models",
    "routines",
    "hourly",
    "since",
    "customPrices",
    "pricing",
  ],
  workspaces: ["list", "settings", "report"],
} as const satisfies Record<string, readonly string[]>;

export const DYNAMIC_STATE_TARGET_SECTIONS = {
  "conversations.*": ["info", "members", "timeline", "usage"],
  "tasks.*": ["task", "timeline", "activity", "usage"],
  "sessions.*": [
    "core",
    "transcript",
    "usage",
    "model",
    "context",
    "spend",
    "rate",
    "tasks",
    "nativeChildren",
    "subagents",
    "nativeGoal",
    "ledger",
    "liveFacts",
  ],
  "sessions.*.nativeChild.*": ["meta", "committed", "tail"],
  "taskWorkspace.terminals.*": ["status"],
} as const satisfies Record<string, readonly string[]>;

export type StaticStateTarget = keyof typeof STATE_TARGET_SECTIONS;
export type DynamicStateTargetPattern =
  keyof typeof DYNAMIC_STATE_TARGET_SECTIONS;

export type DynamicStateTarget =
  | `conversations.${string}`
  | `tasks.${string}`
  | `sessions.${string}.nativeChild.${string}`
  | `sessions.${string}`
  | `taskWorkspace.terminals.${string}`;

export type KnownStateTarget = StaticStateTarget | DynamicStateTarget;

export type StateSectionNameOf<T extends KnownStateTarget> =
  T extends StaticStateTarget
    ? (typeof STATE_TARGET_SECTIONS)[T][number]
    : T extends `sessions.${string}.nativeChild.${string}`
      ? (typeof DYNAMIC_STATE_TARGET_SECTIONS)["sessions.*.nativeChild.*"][number]
      : T extends `sessions.${string}`
        ? (typeof DYNAMIC_STATE_TARGET_SECTIONS)["sessions.*"][number]
        : T extends `conversations.${string}`
          ? (typeof DYNAMIC_STATE_TARGET_SECTIONS)["conversations.*"][number]
          : T extends `tasks.${string}`
            ? (typeof DYNAMIC_STATE_TARGET_SECTIONS)["tasks.*"][number]
            : T extends `taskWorkspace.terminals.${string}`
              ? (typeof DYNAMIC_STATE_TARGET_SECTIONS)["taskWorkspace.terminals.*"][number]
              : never;

/** Optional sections on dynamic targets (`tasks.<id>.timeline` is omitted once a task chat exists). */
type OptionalSectionOf<T extends KnownStateTarget> = T extends `tasks.${string}`
  ? "timeline"
  : never;

export type StateSectionReaders<T extends KnownStateTarget> = {
  readonly [K in Exclude<
    StateSectionNameOf<T>,
    OptionalSectionOf<T>
  >]: () => unknown;
} & {
  readonly [K in Extract<StateSectionNameOf<T>, OptionalSectionOf<T>>]?:
    | (() => unknown)
    | undefined;
};

/** Build typed dynamic target strings without ad-hoc concatenation drift. */
export const stateTargets = {
  conversation: (id: string): `conversations.${string}` =>
    `conversations.${id}`,
  task: (id: string): `tasks.${string}` => `tasks.${id}`,
  session: (id: string): `sessions.${string}` => `sessions.${id}`,
  nativeChild: (
    sessionId: string,
    streamId: string,
  ): `sessions.${string}.nativeChild.${string}` =>
    `sessions.${sessionId}.nativeChild.${streamId}`,
  workspaceTerminal: (
    terminalId: string,
  ): `taskWorkspace.terminals.${string}` =>
    `taskWorkspace.terminals.${terminalId}`,
} as const;

/** Resolve the catalogued section list for a concrete runtime target string, if declared. */
export function sectionsOfStateTarget(
  target: string,
): readonly string[] | undefined {
  if (Object.hasOwn(STATE_TARGET_SECTIONS, target)) {
    return STATE_TARGET_SECTIONS[target as StaticStateTarget];
  }
  if (/^sessions\.[^.]+\.nativeChild\.[^.]+$/u.test(target)) {
    return DYNAMIC_STATE_TARGET_SECTIONS["sessions.*.nativeChild.*"];
  }
  if (/^sessions\.[^.]+$/u.test(target)) {
    return DYNAMIC_STATE_TARGET_SECTIONS["sessions.*"];
  }
  if (/^conversations\.[^.]+$/u.test(target)) {
    return DYNAMIC_STATE_TARGET_SECTIONS["conversations.*"];
  }
  if (/^tasks\.[^.]+$/u.test(target)) {
    return DYNAMIC_STATE_TARGET_SECTIONS["tasks.*"];
  }
  if (/^taskWorkspace\.terminals\.[^.]+$/u.test(target)) {
    return DYNAMIC_STATE_TARGET_SECTIONS["taskWorkspace.terminals.*"];
  }
  return undefined;
}

export function isKnownStateTarget(target: string): target is KnownStateTarget {
  return sectionsOfStateTarget(target) !== undefined;
}
