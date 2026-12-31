import { useHost } from "./host";

/**
 * What this host has, as it says itself.
 *
 * A host names what can be asked of it (`hello.ops`) and what can be watched (its targets). What
 * it names nothing of, it does not have. The app hides the corresponding navigation rows,
 * panel tabs and Settings sections once the host has said hello.
 */
export interface Features {
  memory: () => boolean;
  /** Projects as a page of their own: the host adds them (`projects.add`). */
  projects: () => boolean;
  /** SSH management in Settings › Machines requires `sshHosts.add`. */
  sshHosts: () => boolean;
  /** Host logs in Settings › Logs require `sshHosts.details`. */
  logs: () => boolean;
  /** Chat-platform accounts whose direct messages land in a group (`channels.add`). */
  channels: () => boolean;
  /** Mobile remote access over a Relay and device pairing (`relay.configure` / `relay.createPairingCode`). */
  relay: () => boolean;
  tasks: () => boolean;
  /** The worktrees' cleanup, as the host lists and judges them (`workspaces`). */
  workspaces: () => boolean;
  /** Questions and approvals waiting for the user (the inbox, Captain's proposals, tasks'). */
  pending: () => boolean;
  /** User-configured recurring schedules (`schedules` target). */
  schedules: () => boolean;
  /** User-configured reusable prompt shortcuts (`prompts` target). */
  prompts: () => boolean;
  /** The host's own library of skills, each a folder with a `SKILL.md` (the `skills` target). */
  skills: () => boolean;
  /** Host plugins managed by `HostPluginManager` (`plugins.setEnabled`). */
  plugins: () => boolean;
  mcp: () => boolean;
  /** Persistent multi-version artifacts (`artifacts.list`). */
  artifacts: () => boolean;
  /** The watchlist and its chart are provided together by the market plugin. */
  marketWatch: () => boolean;
  /** A message can carry files (`conversations.attach`). */
  attachments: () => boolean;
  /**
   * The host can be asked where its checkout stands beside its upstream (`upgrade.check`): the
   * Update section of Settings, and the dot on the way to it.
   */
  upgrade: () => boolean;
  /** Experimental per-host capabilities such as LayerFS (`layerfs.status`) and Rust build acceleration (`rustAcceleration.status`). */
  beta: () => boolean;
  /** On-demand machine and active-session resource monitoring (`machines.resources`). */
  machineResources: () => boolean;
  /** Per-machine isolated account profiles for built-in runtimes (`runtimeProfiles.create`). */
  runtimeProfiles: () => boolean;
  /** Per-machine runtime path overrides and custom ACP runtimes (`agents.configureRuntime`). */
  runtimeConfig: () => boolean;
  /** Task Swarm collaboration panels, status strips, and sidebar worker navigation (`swarms.get`). */
  swarms: () => boolean;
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
    // The list itself every host has (a conversation is made in a project); the page is for a
    // host that adds projects, and only that one offers it.
    memory: () =>
      host.can("conversations.setMemory") &&
      host.can("conversations.testMemory"),
    projects: () => !host.everConnected() || host.can("projects.add"),
    sshHosts: () => host.can("sshHosts.add"),
    logs: () => host.can("sshHosts.details"),
    channels: () => !host.everConnected() || host.can("channels.add"),
    relay: () =>
      host.can("relay.createPairingCode") || host.can("relay.configure"),
    tasks: served("tasks"),
    workspaces: served("workspaces"),
    // A board of tasks does not bring the inbox with it: each follows its own calls, and a host
    // whose tasks never ask has no such place.
    pending: served("inbox"),
    schedules: () => has("schedules"),
    prompts: () => has("prompts"),
    skills: served("skills"),
    plugins: () => host.can("plugins.setEnabled"),
    mcp: served("mcp"),
    artifacts: () => host.can("artifacts.list"),
    marketWatch: () =>
      host.can("marketWatch.quotes") && host.can("marketWatch.candles"),
    attachments: () =>
      !host.everConnected() || host.can("conversations.attach"),
    upgrade: () => !host.everConnected() || host.can("upgrade.check"),
    beta: () =>
      host.can("layerfs.status") || host.can("rustAcceleration.status"),
    machineResources: () => host.can("machines.resources"),
    runtimeProfiles: () =>
      has("runtimeProfiles") || host.can("runtimeProfiles.create"),
    runtimeConfig: () => host.can("agents.configureRuntime"),
    // Explicitly gated on hello.ops (never `!everConnected()`), so pre-hello and legacy hosts
    // never subscribe to `swarms` or render Swarm chrome.
    swarms: () => host.can("swarms.get"),
  };
}
