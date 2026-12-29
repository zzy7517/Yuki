/*
 * A slash command the person typed, as the runtime should see it.
 *
 * OAR discovers commands independently of execution. Native commands (Claude's
 * `/compact`, a skill invoked as `/name`) run when the prompt is that text and
 * nothing else. Wrapping it in a briefing would make the model read it as a
 * sentence. `/clear` and `/new` are this host's: the client starts a new
 * session with them (`conversations.resetContext`), and they are not handed to
 * the runtime. Active host plugin slash commands (such as `/review`) are
 * likewise host-intercepted and never forwarded to a Worker CLI.
 *
 * A bare `/compact` is the one command OAR also offers as `Session.compact`.
 * The engine calls that when the open session has it, and sends the text
 * otherwise. Anything after the name stays text: `compact` takes no instructions.
 */

const HOST_COMMANDS = new Set(["clear", "new", "swarm"]);
const SLASH_NAME = /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*$/u;

function usableSlashName(
  name: string,
  reserved?: ReadonlySet<string>,
): boolean {
  const lowered = name.toLowerCase();
  return (
    SLASH_NAME.test(name) &&
    !HOST_COMMANDS.has(lowered) &&
    !(reserved?.has(lowered) ?? false)
  );
}

/**
 * The prompt to give the runtime, when `text` is one slash command and nothing
 * else. Undefined when it is ordinary talk, more than one line, `/clear` /
 * `/new` / `/swarm`, or an active host-intercepted plugin slash command.
 */
export function runtimeSlash(
  text: string,
  reserved?: ReadonlySet<string>,
): string | undefined {
  const line = text.trim();
  if (line.includes("\n")) {
    return undefined;
  }
  const match = /^\/(\S+)(?:\s+\S.*)?$/u.exec(line);
  const name = match?.[1];
  if (name === undefined || !usableSlashName(name, reserved)) {
    return undefined;
  }
  return line;
}

/**
 * Match a host-intercepted plugin slash command (`/<name> [args]`).
 * Returns undefined when the message is multi-line or not in `pluginSlashes`.
 */
export function pluginSlash(
  text: string,
  pluginSlashes: ReadonlySet<string>,
): { name: string; args: string } | undefined {
  if (pluginSlashes.size === 0) {
    return undefined;
  }
  const line = text.trim();
  if (line.includes("\n")) {
    return undefined;
  }
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(line);
  if (match === null) {
    return undefined;
  }
  const rawName = match[1];
  if (rawName === undefined) {
    return undefined;
  }
  const name = rawName.toLowerCase();
  if (!pluginSlashes.has(name)) {
    return undefined;
  }
  return { name, args: match[2]?.trim() ?? "" };
}

/**
 * Match a host-handled `/swarm [goal]` invocation (case-insensitive, supports single-line and
 * multi-line goals). Returns `undefined` for non-matching text or prefixes like `/swarmx`.
 */
export function swarmSlash(text: string): { goal: string } | undefined {
  const match = /^\/swarm(?:\s+([\s\S]*))?$/iu.exec(text.trim());
  if (match === null) {
    return undefined;
  }
  return { goal: (match[1] ?? "").trim() };
}

/** `/compact` with no argument: `Session.compact`, not a prompt that happens to start that way. */
export function bareCompact(command: string): boolean {
  return command.trim().toLowerCase() === "/compact";
}

/** One entry the composer offers after `/`. */
export interface SlashEntry {
  name: string;
  description?: string;
  argumentHint?: string;
  uncertain?: boolean;
}

/** Built-in host slash entry advertised in eligible single-agent chats. */
export const SWARM_SLASH_ENTRY: Readonly<SlashEntry> = {
  name: "swarm",
  description: "Start or coordinate a multi-agent swarm on a shared board",
  argumentHint: "<goal>",
};

export interface SlashCatalogOptions {
  /** Include the host built-in `/swarm` entry ahead of runtime commands. */
  canSwarm?: boolean | undefined;
}

/**
 * Slash names a person can type: host built-ins (when enabled) and host plugin commands
 * (highest precedence), then the runtime's commands, then skills a person may invoke. A skill
 * the runtime marked `userInvocable: false` stays out. A name already offered is not listed
 * twice. Names are stored without a leading slash.
 */
export function slashCatalog(
  commands: readonly {
    name: string;
    description?: string;
    argumentHint?: string;
    aliases?: readonly string[];
  }[],
  skills: readonly {
    name: string;
    description?: string;
    userInvocable?: boolean;
    enabled?: boolean;
  }[],
  pluginCommands: readonly SlashEntry[] = [],
  options?: SlashCatalogOptions,
): SlashEntry[] {
  const listed: SlashEntry[] = [];
  const names = new Set<string>();
  const add = (entry: SlashEntry, allowHostBuiltin = false): void => {
    const name = entry.name.trim().replace(/^\/+/u, "");
    const key = name.toLowerCase();
    const valid = allowHostBuiltin
      ? SLASH_NAME.test(name)
      : usableSlashName(name);
    if (!valid || names.has(key)) {
      return;
    }
    names.add(key);
    listed.push({
      name,
      ...(entry.uncertain === true ? { uncertain: true } : {}),
      ...(entry.description === undefined
        ? {}
        : { description: entry.description }),
      ...(entry.argumentHint === undefined
        ? {}
        : { argumentHint: entry.argumentHint }),
    });
  };
  if (options?.canSwarm === true) {
    add(SWARM_SLASH_ENTRY, true);
  }
  for (const pluginCommand of pluginCommands) {
    add(pluginCommand);
  }
  for (const command of commands) {
    add(command);
  }
  for (const command of commands) {
    for (const alias of command.aliases ?? []) {
      add({ ...command, name: alias });
    }
  }
  for (const skill of skills) {
    if (skill.enabled === false || skill.userInvocable === false) {
      continue;
    }
    add({
      name: skill.name,
      ...(skill.userInvocable === undefined ? { uncertain: true } : {}),
      ...(skill.description === undefined
        ? {}
        : { description: skill.description }),
    });
  }
  return listed;
}
