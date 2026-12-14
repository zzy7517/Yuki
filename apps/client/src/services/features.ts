import { useHost } from "./host";

/**
 * What this host has, as it says itself.
 *
 * A host names what can be asked of it (`hello.ops`) and what can be watched (its targets). What
 * it names nothing of, it does not have: a host without Captain, a task board, routines or plugins
 * leaves the places these fill out of the app (the sidebar's rows, a panel's tabs, Settings'
 * sections, and the open-PR page), as it already leaves out what has no call. Until a host has said
 * hello nothing is known, so nothing is left out: the workspace is drawn once it has.
 */
export interface Features {
  captain: () => boolean;
  /** Projects as a page of their own: the host adds them (`projects.add`). */
  projects: () => boolean;
  /** SSH hosts, as a page of Settings' own: the host adds them (`sshHosts.add`). */
  sshHosts: () => boolean;
  /** Chat-platform accounts whose direct messages land in a group (`channels.add`). */
  channels: () => boolean;
  tasks: () => boolean;
  /** The worktrees' cleanup, as the host lists and judges them (`workspaces`). */
  workspaces: () => boolean;
  /** Open pull requests found in task worktrees (`pullRequests`). */
  pullRequests: () => boolean;
  /** Questions and approvals waiting for the user (the inbox, Captain's proposals, tasks'). */
  pending: () => boolean;
  routines: () => boolean;
  plugins: () => boolean;
  /** The host's own library of skills, each a folder with a `SKILL.md` (the `skillLibrary` target). */
  skills: () => boolean;
  /** Model providers of the host's own (`providers`, `llm`): eta's built-in runtime has them; a host of external runtimes has none. */
  models: () => boolean;
  mcp: () => boolean;
  externalAgents: () => boolean;
  /** The host can be upgraded from the app (`upgrade.*`). */
  upgrade: () => boolean;
  /** A message can carry files (`conversations.attach`). */
  attachments: () => boolean;
}

export function useFeatures(): Features {
  const host = useHost();
  const has = (...targets: string[]): boolean => {
    const state = host.state();
    return targets.some(
      (target) =>
        state.targets[target] !== undefined ||
        state.ops.some((op) => op.startsWith(`${target}.`)),
    );
  };
  const served =
    (...targets: string[]) =>
    (): boolean =>
      !host.everConnected() || has(...targets);
  return {
    captain: served("captain"),
    // The list itself every host has (a conversation is made in a project); the page is for a
    // host that adds projects, and only that one offers it.
    projects: () => !host.everConnected() || host.can("projects.add"),
    sshHosts: () => !host.everConnected() || host.can("sshHosts.add"),
    channels: () => !host.everConnected() || host.can("channels.add"),
    tasks: served("tasks"),
    workspaces: served("workspaces"),
    pullRequests: served("pullRequests"),
    // A board of tasks does not bring the inbox with it: each follows its own calls, and a host
    // whose tasks never ask has no such place.
    pending: served("inbox", "captain"),
    routines: served("routines"),
    plugins: served("plugins", "skills"),
    // Not `skills`: that target, with its `skills.*` ops, is what turns eta's plugin pages and
    // their market on, and this host's library is no market.
    skills: served("skillLibrary"),
    models: served("providers", "llm"),
    mcp: served("mcp"),
    externalAgents: served("acp"),
    upgrade: served("upgrade"),
    attachments: () =>
      !host.everConnected() || host.can("conversations.attach"),
  };
}
