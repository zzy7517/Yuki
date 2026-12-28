import type {
  BoardTaskView,
  ChannelView,
  ComputerUseStatus,
  HostPluginView,
  MachineView,
  McpServerView,
  PromptShortcutView,
  RelayStatusView,
  SkillView,
  UpgradeCheckView,
  UpgradeStatusView,
  WorkspaceSections,
  SshHostView,
} from "@yuki/client-contracts";
import type { IconName } from "../../ui/icons";
import { type Message, uiText, useText } from "../../i18n";
import { type Features, useFeatures } from "../../services/features";
import { computerUseStanding } from "../../services/computer-use";
import type { AppearanceProps } from "./appearance";
import { computed, effect, signal } from "nsh";
import { agentsOnMachine } from "../../services/agent-machine";

import { sshUp, useSshHosts } from "../../services/ssh-hosts";
import { standingOf, standingWord } from "./updates/view-model";
import { follow, useHost } from "../../services/host";
import { createRuntimeListing } from "./runtimes/listing";
import { type Given, inConflict } from "./skills/library";

interface SectionDescriptor {
  name: string;
  icon: IconName;
  title: Message;
  group: Parameters<typeof uiText>[0];
  hint?: Parameters<typeof uiText>[0];
  ownPhoneHeader?: boolean;
  scope?: "view" | "edit" | "legacyRoster" | "machineLibrary";
  feature?: keyof Features | "customAgents";
  /** Overview summaries need live state even when their detail panel is closed. */
  follow?:
    | "mcp"
    | "prompts"
    | "skills"
    | "plugins"
    | "computerUse"
    | "workspaces"
    | "relay";
}

export const sections = [
  {
    name: "Agents",
    icon: "robot",
    title: "agents",
    group: "settingsExecution",
    hint: "leaderSettingsHint",
    scope: "legacyRoster",
  },
  {
    name: "Custom agents",
    icon: "robot",
    title: "customAgents",
    group: "settingsExecution",
    hint: "customAgentsSettingsHint",
    feature: "customAgents",
  },
  {
    name: "Runtimes",
    icon: "cpu",
    title: "runtimes",
    group: "settingsExecution",
    hint: "runtimesHint",
    scope: "view",
  },
  {
    name: "MCP servers",
    icon: "plug",
    title: "mcpServers",
    group: "settingsExecution",
    ownPhoneHeader: true,
    scope: "machineLibrary",
    feature: "mcp",
    follow: "mcp",
  },
  {
    name: "Skills",
    icon: "book",
    title: "skills",
    group: "settingsExecution",
    ownPhoneHeader: true,
    scope: "machineLibrary",
    feature: "skills",
    follow: "skills",
  },
  {
    name: "Plugins",
    icon: "plugins",
    title: "plugins",
    group: "settingsExecution",
    hint: "hostPluginsHint",
    feature: "plugins",
    follow: "plugins",
  },
  // Host-level, with no `scope`: the helper is on the Mac the host runs on, so there is no
  // other machine to pick.
  {
    name: "Computer use",
    icon: "monitor",
    title: "computerUse",
    group: "settingsExecution",
    hint: "computerUseSettingsHint",
    feature: "computerUse",
    follow: "computerUse",
  },
  {
    name: "Chats",
    icon: "chat",
    title: "chats",
    group: "settingsWork",
    hint: "chatsSettingsHint",
  },
  {
    name: "Prompts",
    icon: "lines",
    title: "prompts",
    group: "settingsWork",
    hint: "promptsSettingsHint",
    feature: "prompts",
    follow: "prompts",
  },
  {
    name: "Memory",
    icon: "book",
    title: "memoryTitle",
    group: "settingsWork",
    hint: "memorySettingsHint",
    feature: "memory",
  },
  {
    name: "Tasks",
    icon: "tasks",
    title: "tasks",
    group: "settingsWork",
    hint: "tasksSettingsHint",
    feature: "tasks",
  },
  {
    name: "Workspaces",
    icon: "folder",
    title: "workspaces",
    group: "settingsWork",
    hint: "workspacesSettingsHint",
    scope: "view",
    feature: "workspaces",
    follow: "workspaces",
  },
  {
    name: "Archived",
    icon: "archive",
    title: "archived",
    group: "settingsWork",
    hint: "archivedSettingsHint",
  },
  {
    name: "Machines",
    icon: "monitor",
    title: "machines",
    group: "settingsConnections",
    ownPhoneHeader: true,
  },
  {
    name: "Messaging",
    icon: "chat",
    title: "channels",
    group: "settingsConnections",
    ownPhoneHeader: true,
    feature: "channels",
  },
  {
    name: "Remote access",
    icon: "globe",
    title: "remoteAccess",
    group: "settingsConnections",
    hint: "relayDescription",
    feature: "relay",
    follow: "relay",
  },
  {
    name: "Appearance",
    icon: "palette",
    title: "appearance",
    group: "settingsDevice",
    hint: "appearanceSettingsHint",
  },
  {
    name: "Keyboard shortcuts",
    icon: "key",
    title: "keyboardShortcuts",
    group: "settingsDevice",
    hint: "keyboardShortcutsHint",
  },
  {
    name: "Notifications",
    icon: "bell",
    title: "notifications",
    group: "settingsDevice",
    hint: "notificationsSettingsHint",
  },
  {
    name: "Usage",
    icon: "cpu",
    title: "usage",
    group: "settingsMaintenance",
    scope: "view",
  },
  {
    name: "Logs",
    icon: "scroll",
    title: "logs",
    group: "settingsMaintenance",
    ownPhoneHeader: true,
    feature: "logs",
  },
  {
    name: "Beta",
    icon: "flask",
    title: "beta",
    group: "settingsMaintenance",
    hint: "betaSettingsHint",
    scope: "edit",
    feature: "beta",
  },
  {
    name: "Update",
    icon: "arrowCircleUp",
    title: "update",
    group: "settingsMaintenance",
    hint: "updateSettingsHint",
    feature: "upgrade",
  },
] as const satisfies readonly SectionDescriptor[];

export type SettingsSection = (typeof sections)[number]["name"];
type Section = SectionDescriptor & { name: SettingsSection };

export function sectionDescriptor(name: SettingsSection): Section {
  return sections.find((section) => section.name === name)!;
}

export function settingSectionsOf(
  features: Features,
  customAgents: boolean,
): Section[] {
  return sections.filter(({ feature }: Section) => {
    if (!feature) {
      return true;
    }
    return feature === "customAgents" ? customAgents : features[feature]();
  });
}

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
  if (standing === "failed" || standing === "blocked") {
    return { text, tone: "red" };
  }
  return { text };
}

/**
 * Resolve the active single-host choice from an ordered list:
 * keep the explicit selection if still present, otherwise prefer the
 * local (`primary`) host, otherwise the first available host.
 */
export function resolveDefaultHost<T extends { id: string; kind?: string }>(
  choices: readonly T[],
  selectedId?: string,
): T | undefined {
  if (selectedId !== undefined && selectedId !== "") {
    const existing = choices.find((item) => item.id === selectedId);
    if (existing !== undefined) {
      return existing;
    }
  }
  return choices.find((item) => item.kind === "primary") ?? choices[0];
}

/** What the directory says of the computer use switch, by how it stands. */
const computerUseStateWord = {
  off: "computerUseStateOff",
  paused: "computerUseStatePaused",
  on: "computerUseStateOn",
} as const;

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
  const machines = (): MachineView[] => host.list<MachineView>("machines");
  follow(() => "machines");
  for (const section of sections) {
    if (!("follow" in section)) {
      continue;
    }
    follow(() => (features[section.feature]() ? section.follow : undefined));
  }
  const runtimes = createRuntimeListing();
  const choices = computed(() =>
    runtimes.machines().filter((machine) => machine.status !== "pending"),
  );
  const viewId = signal<string>();
  const editId = signal<string>();
  const viewed = computed(() => choices().find((item) => item.id === viewId()));
  const target = computed(() => resolveDefaultHost(choices(), editId()));
  // When a selected edit target disappears, fall back via the same rule so
  // re-adding that host later never hijacks the active selection.
  effect(() => {
    const current = editId();
    if (
      current !== undefined &&
      current !== "" &&
      !choices().some((item) => item.id === current)
    ) {
      editId.set(target()?.id);
    }
  });
  // A live SSH transport can still have no running remote program. Use
  // the same decision for the picker and the controls that allow writes.
  const machineState = (
    machine: MachineView,
  ): { ssh: SshHostView | undefined; online: boolean } => {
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
  const filters = (name: SettingsSection): boolean => {
    const { scope } = sectionDescriptor(name);
    return (
      scope === "view" ||
      (scope === "legacyRoster" && !host.can("agents.resolveRuntime"))
    );
  };
  const edits = (name: SettingsSection): boolean => {
    const { scope } = sectionDescriptor(name);
    return (
      scope === "edit" ||
      (scope === "machineLibrary" && host.can("agents.library"))
    );
  };
  // An existing filter becomes redundant on the last remaining machine. A
  // missing filter, however, needs explicit recovery before showing totals.
  effect(() => {
    if (choices().length === 1 && viewed()) {
      viewId.set(undefined);
    }
  });
  const scope = {
    choices,
    filters,
    edits,
    viewId,
    viewed,
    editId,
    // Edit pages can remount the tabs along with the selected machine.
    editTabFocus: { restore: false },
    target,
    machineState,
    online,
    missingView: (): boolean => (viewId() ?? "") !== "" && !viewed(),
  };
  const showsLocalLibrary = (): boolean =>
    !host.can("agents.library") || target()?.kind === "primary";
  const people = computed(() => {
    const machine = filters("Agents") ? viewed() : undefined;
    return machine
      ? agentsOnMachine(host.people(), machine.id, host.primaryId()).filter(
          (one) => one.runtimeOnly !== true,
        )
      : host.people().filter((one) => one.runtimeOnly !== true);
  });
  const summary = (
    name: SettingsSection,
  ): { text: string; tone?: "warning" | "red" } => {
    if (filters(name) && scope.missingView()) {
      return { text: "" };
    }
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
        if (!showsLocalLibrary()) {
          return { text: "" };
        }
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
        if (!showsLocalLibrary()) {
          return { text: "" };
        }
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
        if (list.length === 0) {
          return { text: "" };
        }
        const enabled = list.filter((item) => item.enabled).length;
        return {
          text: uiText("pluginsActiveCount", { enabled, total: list.length }),
        };
      }
      case "Computer use": {
        const status = host.section<ComputerUseStatus>("computerUse", "status");
        // Nothing said until the host has published its status.
        if (status === undefined) {
          return { text: "" };
        }
        const standing = computerUseStanding(status);
        return standing === "paused"
          ? { text: uiText("computerUseStatePaused"), tone: "warning" }
          : { text: uiText(computerUseStateWord[standing]) };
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
            list.filter(
              (entry) =>
                id === undefined || id === "" || entry.machineId === id,
            ).length,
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
      case "Keyboard shortcuts":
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
