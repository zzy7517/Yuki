/*
 * A slash command the person typed, as the runtime should see it.
 *
 * OAR discovers commands independently of execution. Native commands (Claude's
 * `/compact`, a skill invoked as `/name`) run when the prompt is that text and
 * nothing else. Wrapping it in a briefing would make the model read it as a
 * sentence. `/clear` and `/new` are this host's: the client starts a new
 * session with them (`conversations.resetContext`), and they are not handed to
 * the runtime.
 *
 * A bare `/compact` is the one command OAR also offers as `Session.compact`.
 * The engine calls that when the open session has it, and sends the text
 * otherwise. Anything after the name stays text: `compact` takes no instructions.
 */

const HOST_COMMANDS = new Set(["clear", "new"]);

/**
 * The prompt to give the runtime, when `text` is one slash command and nothing
 * else. Undefined when it is ordinary talk, more than one line, or `/clear` /
 * `/new`.
 */
export function runtimeSlash(text: string): string | undefined {
  const line = text.trim();
  if (line.includes("\n")) {
    return undefined;
  }
  const match = /^\/([\p{L}\p{N}_][\p{L}\p{N}_.:-]*)(?:\s+(\S.*))?$/u.exec(
    line,
  );
  if (match === null) {
    return undefined;
  }
  const name = match[1]!.toLowerCase();
  if (HOST_COMMANDS.has(name)) {
    return undefined;
  }
  return line;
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

/**
 * Slash names a person can type: the runtime's commands, then skills a person may invoke.
 * A skill the runtime marked `userInvocable: false` stays out. A name already offered as a
 * command is not listed twice. Names are stored without a leading slash.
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
): SlashEntry[] {
  const listed: SlashEntry[] = [];
  const names = new Set<string>();
  const add = (entry: SlashEntry): void => {
    const name = entry.name.trim().replace(/^\/+/, "");
    const key = name.toLowerCase();
    if (!runtimeSlash("/" + name) || /\s/.test(name) || names.has(key)) {
      return;
    }
    names.add(key);
    listed.push({
      name,
      ...(entry.uncertain ? { uncertain: true } : {}),
      ...(entry.description === undefined
        ? {}
        : { description: entry.description }),
      ...(entry.argumentHint === undefined
        ? {}
        : { argumentHint: entry.argumentHint }),
    });
  };
  for (const command of commands) {
    add(command);
  }
  for (const command of commands) {
    for (const alias of command.aliases ?? []) add({ ...command, name: alias });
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
