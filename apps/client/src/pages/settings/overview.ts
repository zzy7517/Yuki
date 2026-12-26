import type {
  BoardTaskView,
  ChannelView,
  HostPluginView,
  MachineView,
  McpServerView,
  PromptShortcutView,
  RelayStatusView,
  SkillView,
  UpgradeCheckView,
  UpgradeStatusView,
  WorkspaceSections,
} from "@yuki/client-contracts";
import type { IconName } from "../../components/icons";
import type { Message } from "../../i18n";
import type { Features } from "../../services/features";
import type { AppearanceProps } from "./appearance";
import { computed, effect, signal } from "nsh";
import { agentsOnMachine } from "../../services/agent-machine";
import { uiText, useText } from "../../i18n";
import { useFeatures } from "../../services/features";
import { sshUp, useSshHosts } from "../../services/ssh-hosts";
import { standingOf, standingWord } from "./updates/view-model";
import { follow, useHost } from "../../services/host";
import { createRuntimeListing } from "./runtimes/listing";
import { type Given, inConflict } from "./skills/library";

export const sections = [
  ["Agents", "robot", "agents", "settingsExecution"],
  ["Custom agents", "robot", "customAgents", "settingsExecution"],
  ["Runtimes", "cpu", "runtimes", "settingsExecution"],
  ["MCP servers", "plug", "mcpServers", "settingsExecution"],
  ["Skills", "book", "skills", "settingsExecution"],
  ["Plugins", "plugins", "plugins", "settingsExecution"],
  ["Chats", "chat", "chats", "settingsWork"],
  ["Prompts", "lines", "prompts", "settingsWork"],
  ["Memory", "book", "memoryTitle", "settingsWork"],
  ["Tasks", "tasks", "tasks", "settingsWork"],
  ["Workspaces", "folder", "workspaces", "settingsWork"],
  ["Archived", "archive", "archived", "settingsWork"],
  ["Machines", "monitor", "machines", "settingsConnections"],
  ["Messaging", "chat", "channels", "settingsConnections"],
  ["Remote access", "globe", "remoteAccess", "settingsConnections"],
  ["Appearance", "palette", "appearance", "settingsDevice"],
  ["Notifications", "bell", "notifications", "settingsDevice"],
  ["Usage", "cpu", "usage", "settingsMaintenance"],
  ["Logs", "scroll", "logs", "settingsMaintenance"],
  ["Beta", "flask", "beta", "settingsMaintenance"],
  ["Update", "arrowCircleUp", "update", "settingsMaintenance"],
] as const satisfies readonly (readonly [
  string,
  IconName,
  Message,
  Parameters<typeof uiText>[0],
])[];

export type SettingsSection = (typeof sections)[number][0];

/**
 * The sections Settings lists. The ones that are the app's own are always there; the others where
 * the host has what they configure (`services/features`), as a host without model providers has no
 * model services to configure. Update is the host's too: listed where the checkout it runs
 * from can be asked of (`upgrade.check`).
 */
export const settingSectionsOf = (
  features: Pick<
    Features,
    | "logs"
    | "memory"
    | "prompts"
    | "mcp"
    | "skills"
    | "plugins"
    | "tasks"
    | "workspaces"
    | "channels"
    | "relay"
    | "upgrade"
    | "beta"
  >,
  customAgents: boolean,
): (typeof sections)[number][] =>
  sections.filter(([name]) => {
    switch (name) {
      case "Agents":
      case "Machines":
      case "Chats":
      case "Usage":
      case "Runtimes":
      case "Archived":
      case "Notifications":
      case "Appearance":
        return true;
      case "Custom agents":
        return customAgents;
      case "Logs":
        return features.logs();
      case "Memory":
        return features.memory();
      case "Prompts":
        return features.prompts();
      case "MCP servers":
        return features.mcp();
      case "Skills":
        return features.skills();
      case "Plugins":
        return features.plugins();
      case "Tasks":
        return features.tasks();
      // The worktrees' cleanup is tasks' own doing: a host without the board has none to tidy.
      case "Workspaces":
        return features.workspaces();
      case "Messaging":
        return features.channels();
      case "Remote access":
        return features.relay();
      case "Beta":
        return features.beta();
      case "Update":
        return features.upgrade();
      default: {
        const _exhaustive: never = name;
        return _exhaustive;
      }
    }
  });

export function relayStatusText(
  status: RelayStatusView["status"] | undefined,
): string {
  switch (status) {
    case "connected":
      return uiText("relayStatusConnected");
    case "connecting":
      return uiText("relayStatusConnecting");
    case "reconnecting":
      return uiText("relayStatusReconnecting");
    case "error":
      return uiText("relayStatusError");
    default:
      return uiText("relayStatusDisabled");
  }
}

export function relayStatusTone(
  status: RelayStatusView["status"] | undefined,
): "green" | "warning" | "red" | "faint" {
  switch (status) {
    case "connected":
      return "green";
    case "connecting":
    case "reconnecting":
      return "warning";
    case "error":
      return "red";
    default:
      return "faint";
  }
}

/**
 * What the phone's list says beside "Update": how many commits there are to bring, or why none
 * can be from here. Nothing before the first check.
 */
export function updateSummary(
  view: UpgradeCheckView | undefined,
  status?: UpgradeStatusView | undefined,
): { text: string; tone?: "warning" | "red" } {
  const standing = standingOf(view, false, status);
  const text = standingWord(standing, view, { compact: true });
  // A failure and a block are for the person to settle (§9), not only to look at.
  if (standing === "failed" || standing === "blocked")
    return { text, tone: "red" };
  return { text };
}

export function useSettingsOverview(theme: () => AppearanceProps["theme"]) {
  const host = useHost();
  const text = useText();
  const features = useFeatures();
  const available = computed(() =>
    settingSectionsOf(
      features,
      host.can("agents.resolveRuntime") && host.can("agents.update"),
    ),
  );
  const sshHosts = useSshHosts();
  const sshByMachine = computed(
    () => new Map(sshHosts().map((ssh) => [ssh.machineId, ssh])),
  );
  const machines = () => host.list<MachineView>("machines");
  follow(() => "machines");
  // Asked for only where the host has them: a target it lacks is answered missing.
  follow(() => (features.mcp() ? "mcp" : undefined));
  follow(() => (features.prompts() ? "prompts" : undefined));
  follow(() => (features.skills() ? "skills" : undefined));
  follow(() => (features.plugins() ? "plugins" : undefined));
  // Eager in hello, but pushes (a scan, a new worktree, a run) only reach subscribers.
  follow(() => (features.workspaces() ? "workspaces" : undefined));
  follow(() => (features.relay() ? "relay" : undefined));
  const runtimes = createRuntimeListing();
  const choices = computed(() =>
    runtimes.machines().filter((machine) => machine.status !== "pending"),
  );
  const viewId = signal<string>();
  const editId = signal<string>();
  const viewed = computed(() => choices().find((item) => item.id === viewId()));
  const target = computed(() => choices().find((item) => item.id === editId()));
  // A live SSH transport can still have no running remote program. Use
  // the same decision for the picker and the controls that allow writes.
  const machineState = (machine: MachineView) => {
    const ssh = sshByMachine().get(machine.id);
    const online =
      machine.status === "online" &&
      (!ssh || (sshUp(ssh) && ssh.connection?.program?.status !== "failed"));
    return { ssh, online };
  };
  const online = computed(() => {
    const machine = target();
    return !!machine && machineState(machine).online;
  });
  const filters = (name: SettingsSection) =>
    (name === "Agents" && !host.can("agents.resolveRuntime")) ||
    name === "Usage" ||
    name === "Runtimes" ||
    name === "Workspaces";
  const edits = (name: SettingsSection) =>
    name === "Beta" ||
    (host.can("agents.library") &&
      (name === "MCP servers" || name === "Skills"));
  // An existing filter becomes redundant on the last remaining machine. A
  // missing filter, however, needs explicit recovery before showing totals.
  effect(() => {
    if (choices().length === 1 && viewed()) viewId.set(undefined);
  });
  const scope = {
    choices,
    filters,
    edits,
    viewId,
    viewed,
    editId,
    target,
    machineState,
    online,
    missingView: () => !!viewId() && !viewed(),
    missingTarget: () => !!editId() && !target(),
  };
  // The phone directory can show the only local library before an editor
  // opens. Do not pin an implicit edit target or substitute a removed one.
  const showsLocalLibrary = () => {
    if (!host.can("agents.library")) return true;
    if (editId()) return target()?.kind === "primary";
    return choices().length === 1 && choices()[0]?.kind === "primary";
  };
  const people = computed(() => {
    const machine = filters("Agents") ? viewed() : undefined;
    return machine
      ? agentsOnMachine(host.people(), machine.id, host.primaryId()).filter(
          (one) => !one.runtimeOnly,
        )
      : host.people().filter((one) => !one.runtimeOnly);
  });
  const summary = (
    name: SettingsSection,
  ): { text: string; tone?: "warning" | "red" } => {
    if (filters(name) && scope.missingView()) return { text: "" };
    switch (name) {
      case "Custom agents":
        return { text: String(people().length) };
      case "Agents":
        return {
          text: host.can("agents.resolveRuntime")
            ? ""
            : String(people().length),
        };
      case "Machines":
        return {
          text: uiText("machinesOnlineCount", {
            count: machines().filter(
              (item) =>
                item.status === "online" &&
                (item.kind !== "ssh" || features.sshHosts()),
            ).length,
          }),
        };
      case "Messaging":
        return {
          text: String(
            host.list<ChannelView>("channels").filter((item) => item.enabled)
              .length,
          ),
        };
      case "Remote access": {
        const status = host.section<RelayStatusView>("relay", "status")?.status;
        const tone = relayStatusTone(status);
        return tone === "warning" || tone === "red"
          ? { text: relayStatusText(status), tone }
          : { text: relayStatusText(status) };
      }
      case "MCP servers": {
        if (!showsLocalLibrary()) return { text: "" };
        const servers = host.list<McpServerView>("mcp");
        const needsLogin = servers.filter(
          (item) => item.auth === "needs_login",
        ).length;
        return needsLogin
          ? {
              text: uiText("settingsNeedsSignInCount", { count: needsLogin }),
              tone: "warning",
            }
          : { text: String(servers.length) };
      }
      case "Skills": {
        if (!showsLocalLibrary()) return { text: "" };
        // How many there are, or how many stand somewhere they were not put, in an agent's
        // folder or a project's.
        const skills = host.list<SkillView>("skills");
        const given = host.section<Given>("skills", "projects");
        const conflicts = skills.filter((skill) =>
          inConflict(skill, given),
        ).length;
        return conflicts
          ? {
              text: uiText("settingsNeedsAttentionCount", { count: conflicts }),
              tone: "warning",
            }
          : { text: String(skills.length) };
      }
      case "Plugins": {
        const list = host.list<HostPluginView>("plugins");
        if (list.length === 0) return { text: "" };
        const enabled = list.filter((item) => item.enabled).length;
        return {
          text: uiText("pluginsActiveCount", { enabled, total: list.length }),
        };
      }
      case "Logs":
      case "Tasks":
      case "Memory":
      case "Chats":
      case "Usage":
        return { text: "" };
      case "Prompts":
        return {
          text: String(host.list<PromptShortcutView>("prompts").length),
        };
      case "Workspaces": {
        const id = viewId();
        const list =
          host.section<WorkspaceSections["list"]>("workspaces", "list") ?? [];
        return {
          text: String(
            list.filter((entry) => !id || entry.machineId === id).length,
          ),
        };
      }
      case "Runtimes":
        return {
          text: uiText("runtimesAvailableCount", {
            count: runtimes.available(viewed()),
          }),
        };
      case "Archived": {
        const counts = host.archiveCounts();
        return {
          text: String(
            (counts
              ? counts.chat + counts.group
              : host.conversations().filter((item) => item.archived).length) +
              host.list<BoardTaskView>("tasks", "archived").length,
          ),
        };
      }
      case "Notifications":
      case "Beta":
        return { text: "" };
      case "Appearance":
        return {
          text: text(theme()),
        };
      case "Update":
        return updateSummary(host.upgradeCheck(), host.upgrade());
    }
  };

  return { available, machines, runtimes, summary, people, scope };
}
