import type {
  BoardTaskView,
  ChannelView,
  MachineView,
  McpServerView,
  ProvidersView,
  SshHostView,
  SkillView,
  WorkspaceSections,
} from "@eta/client-contracts";
import type { IconName } from "../../components/icons";
import type { Message } from "../../i18n";
import type { Features } from "../../services/features";
import type { AppearanceProps } from "./appearance";
import { effect } from "nsh";
import { uiText, useText } from "../../i18n";
import { clientUpdatable } from "../../services/client-update";
import { useFeatures } from "../../services/features";
import { follow, useHost } from "../../services/host";
import { createRuntimeListing } from "./runtimes/listing";
import { type Given, inConflict } from "./skills/library";

export const sections = [
  ["Agents", "robot", "agents"],
  ["Model services", "plugsConnected", "modelServices"],
  ["Machines", "monitor", "machines"],
  ["SSH hosts", "hardDrives", "sshHosts"],
  ["Messaging", "chat", "channels"],
  ["Chats", "chat", "chats"],
  ["MCP servers", "plug", "mcpServers"],
  ["Skills", "book", "skills"],
  ["Plugins", "plugins", "plugins"],
  ["Tasks", "tasks", "tasks"],
  ["Usage", "cpu", "usage"],
  ["Workspaces", "folder", "workspaces"],
  ["Runtimes", "cpu", "runtimes"],
  ["Network", "globe", "network"],
  ["Archived", "archive", "archived"],
  ["Notifications", "bell", "notifications"],
  ["Appearance", "palette", "appearance"],
  ["Update", "arrowCircleUp", "update"],
] as const satisfies readonly (readonly [string, IconName, Message])[];

export type SettingsSection = (typeof sections)[number][0];

/**
 * The sections Settings lists. The ones that are the app's own are always there; the others where
 * the host has what they configure (`services/features`), as a host without model providers has no
 * model services to configure. A client that can update itself lists Update whatever the host has.
 */
export const settingSectionsOf = (
  features: Pick<
    Features,
    | "models"
    | "mcp"
    | "skills"
    | "plugins"
    | "tasks"
    | "workspaces"
    | "upgrade"
    | "sshHosts"
    | "channels"
  >,
): (typeof sections)[number][] =>
  sections.filter(([name]) => {
    switch (name) {
      case "Model services":
      case "Network":
        return features.models();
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
      case "SSH hosts":
        return features.sshHosts();
      case "Messaging":
        return features.channels();
      case "Update":
        return features.upgrade() || clientUpdatable;
      default:
        return true;
    }
  });

export function useSettingsOverview(theme: () => AppearanceProps["theme"]) {
  const host = useHost();
  const text = useText();
  const features = useFeatures();
  const providers = () => host.section<ProvidersView>("providers", "config");
  const machines = () => host.list<MachineView>("machines");
  follow(() => "machines");
  // Asked for only where the host has them: a target it lacks is answered missing.
  follow(() => (features.mcp() ? "mcp" : undefined));
  follow(() => (features.skills() ? "skills" : undefined));
  // Eager in hello, but pushes (a scan, a new worktree, a run) only reach subscribers.
  follow(() => (features.workspaces() ? "workspaces" : undefined));
  const runtimes = createRuntimeListing();
  // The Update row says which build runs, so read it once the host allows
  // it rather than waiting for the Update pane to be opened.
  let checking = false;
  effect(() => {
    if (
      checking ||
      host.upgradeCheck() ||
      host.state().status !== "open" ||
      !host.can("upgrade.check")
    )
      return;
    checking = true;
    void host.checkUpgrade().catch(() => {
      checking = false;
    });
  });
  const summary = (
    name: SettingsSection,
  ): { text: string; tone?: "warning" | "red" } => {
    switch (name) {
      case "Agents":
        return { text: String(host.people().length) };
      case "Model services": {
        const sources = providers()?.providers ?? [];
        const count = sources.filter((source) => !source.models.length).length;
        return count
          ? {
              text: uiText("settingsNeedsAttentionCount", { count }),
              tone: "warning",
            }
          : { text: String(sources.length) };
      }
      case "Machines":
        return {
          text: uiText("machinesOnlineCount", {
            count: machines().filter((item) => item.status === "online").length,
          }),
        };
      case "Messaging":
        return {
          text: String(
            host.list<ChannelView>("channels").filter((item) => item.enabled)
              .length,
          ),
        };
      case "SSH hosts":
        // How many are up, on a host that keeps connections; else how many there are.
        return {
          text: String(
            host.can("sshHosts.connect")
              ? host
                  .list<SshHostView>("sshHosts")
                  .filter((item) => item.connection?.status === "connected")
                  .length
              : host.list<SshHostView>("sshHosts").length,
          ),
        };
      case "MCP servers": {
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
      case "Plugins":
        return { text: "" };
      case "Tasks":
      case "Chats":
      case "Usage":
        return { text: "" };
      case "Workspaces": {
        // How many worktrees there are, and how many the rules would take away now.
        const list =
          host.section<WorkspaceSections["list"]>("workspaces", "list") ?? [];
        return { text: String(list.length) };
      }
      case "Runtimes":
        return {
          text: uiText("runtimesAvailableCount", {
            count: runtimes.available(),
          }),
        };
      case "Network": {
        const open = providers()?.privateNetwork;
        const invalid = open?.invalid.length ?? 0;
        if (invalid)
          return {
            text: uiText("settingsNeedsAttentionCount", { count: invalid }),
            tone: "warning",
          };
        return {
          text: [
            String(open?.allow.length ?? 0),
            ...(open?.loopback ? ["localhost"] : []),
          ].join(" · "),
        };
      }
      case "Archived":
        return {
          text: String(
            host.conversations().filter((item) => item.archived).length +
              host.list<BoardTaskView>("tasks", "archived").length,
          ),
        };
      case "Notifications":
        return { text: "" };
      case "Appearance":
        return {
          text: text(theme()),
        };
      case "Update": {
        const check = host.upgradeCheck();
        if (!check) return { text: "" };
        return {
          text:
            check.available && check.latest
              ? uiText("settingsUpdateAvailable", {
                  version: check.version,
                  latest: check.latest,
                })
              : uiText("settingsUpdateUpToDate", { version: check.version }),
        };
      }
    }
  };

  return { providers, machines, runtimes, summary };
}
