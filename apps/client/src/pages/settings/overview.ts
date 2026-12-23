import type {
  BoardTaskView,
  ChannelView,
  HostPluginView,
  MachineView,
  McpServerView,
  QuickMessageView,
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
import { standingOf, standingWord } from "./updates/view-model";
import { follow, useHost } from "../../services/host";
import { createRuntimeListing } from "./runtimes/listing";
import { type Given, inConflict } from "./skills/library";

export const sections = [
  ["Agents", "robot", "agents"],
  ["Custom agents", "robot", "customAgents"],
  ["Machines", "monitor", "machines"],
  ["Logs", "scroll", "logs"],
  ["Messaging", "chat", "channels"],
  ["Remote access", "globe", "remoteAccess"],
  ["Chats", "chat", "chats"],
  ["Quick messages", "lightning", "quickMessages"],
  ["Memory", "book", "memoryTitle"],
  ["MCP servers", "plug", "mcpServers"],
  ["Skills", "book", "skills"],
  ["Plugins", "plugins", "plugins"],
  ["Tasks", "tasks", "tasks"],
  ["Usage", "cpu", "usage"],
  ["Workspaces", "folder", "workspaces"],
  ["Runtimes", "cpu", "runtimes"],
  ["Archived", "archive", "archived"],
  ["Notifications", "bell", "notifications"],
  ["Appearance", "palette", "appearance"],
  ["Update", "arrowCircleUp", "update"],
] as const satisfies readonly (readonly [string, IconName, Message])[];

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
    | "quickMessages"
    | "mcp"
    | "skills"
    | "plugins"
    | "tasks"
    | "workspaces"
    | "channels"
    | "relay"
    | "upgrade"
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
      case "Quick messages":
        return features.quickMessages();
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
  const machines = () => host.list<MachineView>("machines");
  follow(() => "machines");
  // Asked for only where the host has them: a target it lacks is answered missing.
  follow(() => (features.mcp() ? "mcp" : undefined));
  follow(() => (features.skills() ? "skills" : undefined));
  follow(() => (features.plugins() ? "plugins" : undefined));
  // Eager in hello, but pushes (a scan, a new worktree, a run) only reach subscribers.
  follow(() => (features.workspaces() ? "workspaces" : undefined));
  follow(() => (features.relay() ? "relay" : undefined));
  follow(() => (features.quickMessages() ? "quickMessages" : undefined));
  const runtimes = createRuntimeListing();
  const chosen = signal<string>();
  const choices = computed(() =>
    runtimes.machines().filter((machine) => machine.status !== "pending"),
  );
  const enabled = () => choices().length > 1 || features.sshHosts();
  const selected = computed(() =>
    enabled()
      ? choices().find((machine) => machine.id === chosen())
      : undefined,
  );
  effect(() => {
    if (chosen() && !selected()) chosen.set(undefined);
  });
  const scope = {
    choices,
    selected,
    includes: (name: SettingsSection) =>
      enabled() &&
      ((name === "Agents" && !host.can("agents.resolveRuntime")) ||
        (host.can("agents.library") &&
          (name === "MCP servers" || name === "Skills")) ||
        name === "Runtimes" ||
        name === "Usage" ||
        name === "Workspaces"),
    select: chosen.set,
    enabled,
  };
  const people = computed(() => {
    const machine = scope.includes("Agents") ? selected() : undefined;
    return machine
      ? agentsOnMachine(host.people(), machine.id, host.primaryId()).filter(
          (one) => !one.runtimeOnly,
        )
      : host.people().filter((one) => !one.runtimeOnly);
  });
  const summary = (
    name: SettingsSection,
  ): { text: string; tone?: "warning" | "red" } => {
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
        if (scope.includes(name) && selected()?.kind !== "primary")
          return { text: "" };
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
        if (scope.includes(name) && selected()?.kind !== "primary")
          return { text: "" };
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
      case "Quick messages": {
        const count = host.list<QuickMessageView>("quickMessages").length;
        return { text: count > 0 ? String(count) : "" };
      }
      case "Workspaces": {
        const id = selected()?.id;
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
            count: runtimes.available(selected()),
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
        return { text: "" };
      case "Appearance":
        return {
          text: text(theme()),
        };
      case "Update":
        return updateSummary(host.upgradeCheck(), host.upgrade());
    }
  };

  return { machines, runtimes, summary, people, scope };
}
