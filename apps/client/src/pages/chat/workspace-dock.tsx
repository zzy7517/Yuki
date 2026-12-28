import {
  cleanup,
  computed,
  type Signal,
  View,
  type JSX,
  type Accessor,
} from "nsh";
import { PaneHandle } from "../../components";
import { canHover } from "../../ui/pointer";

import { paneWidth } from "../../app/pane-width";
import { agentAllowedOnMachine } from "../../services/agent-machine";
import { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import { uiText } from "../../i18n";
import {
  LayoutSelect,
  colors,
  Compact,
  dialogWidth,
  Icon,
  Label,
  type Layout,
  Modal,
  row,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../ui";
import {
  chromeBackdrop,
  chromeSurface,
  noWindowChrome,
  WindowChrome,
} from "../../ui/desktop-frame";
import type { CenterOpenActions } from "./center-tabs-state";
import { ArtifactListPanel } from "../artifacts/artifact-list-panel";
import { WorkspacePanel } from "./workspace-panel";
import { inWorkspace, type WorkspaceNavigation } from "./workspace-links";
import { baseName } from "./workspace-tree";

/** Turn an absolute filesystem path into a concise repository basename while keeping human titles intact. */
function shortRepoName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("~/") ||
    /^[A-Za-z]:[/\\]/u.test(trimmed)
  ) {
    const normalized = trimmed.replaceAll("\\", "/").replace(/\/+$/u, "");
    return baseName(normalized) || trimmed;
  }
  return trimmed;
}

type DockProps = {
  owner: { taskId: string } | { conversationId: string };
  ids: string[];
  chosen: Signal<string>;
  byDirectory?: boolean;
  layout: Layout;
  navigation: WorkspaceNavigation;
  close?: () => void;
  center?: CenterOpenActions | undefined;
  hideArtifacts?: boolean | undefined;
};

/** Files of one chat, drawn inside the conversation panel rather than as a second column. */
export function ChatFiles(props: {
  owner: { conversationId: string };
  ids: string[];
  chosen: Signal<string>;
  byDirectory?: boolean;
  layout: Layout;
  navigation: WorkspaceNavigation;
  center?: CenterOpenActions | undefined;
}): JSX.Element {
  cleanup(() => {
    props.navigation.pending.set(undefined);
  });
  return (
    <Compact>
      <Projects
        chosen={props.chosen}
        owner={props.owner}
        ids={props.ids}
        byDirectory={props.byDirectory}
        layout={props.layout}
        navigation={props.navigation}
        center={props.center}
        hideArtifacts
      />
    </Compact>
  );
}

/** Only the right pane changes. The timeline, its history cursor and composer stay mounted. */
export function WorkspaceDock(props: DockProps): JSX.Element {
  cleanup(() => {
    props.navigation.pending.set(undefined);
  });
  const c = colors();
  const phone = (): boolean => props.layout === "phone";
  const content = (): JSX.Element => (
    <Compact>
      <Projects
        chosen={props.chosen}
        owner={props.owner}
        ids={props.ids}
        byDirectory={props.byDirectory}
        layout={props.layout}
        navigation={props.navigation}
        close={props.close}
        center={props.center}
      />
    </Compact>
  );
  return (
    <If
      when={props.layout === "desktop"}
      else={
        <Modal
          title={uiText("workspacePanel")}
          phone={phone()}
          phonePage={phone()}
          side={!phone()}
          overPhoneNavigation
          width={dialogWidth.lg}
          height="100%"
          onClose={() => props.close?.()}
        >
          {content()}
        </Modal>
      }
    >
      <View
        {...chromeBackdrop()}
        style={{
          width: paneWidth("panel"),
          borderLeftWidth: 1,
          borderColor: c().border,
          flexShrink: "taskId" in props.owner ? 1 : 0,
          backgroundColor: chromeSurface(c()),
        }}
      >
        <WindowChrome.Provider value={() => noWindowChrome}>
          {content()}
        </WindowChrome.Provider>
        <PaneHandle pane="panel" />
      </View>
    </If>
  );
}

function Projects(props: DockProps): JSX.Element {
  const host = useHost();
  const chosen = props.chosen;
  const id = (): string =>
    props.ids.includes(chosen()) ? chosen() : props.ids[0];
  const name = (key: string): string => {
    if (props.byDirectory === true) {
      const owner = host
        .projects()
        .find((p) => p.directories?.some((d) => d.id === key));
      if (owner?.kind === "agent_home") {
        return uiText("workspaceHome");
      }
      const directory = owner?.directories?.find((d) => d.id === key);
      if (
        directory &&
        props.ids.some((otherId) => {
          if (otherId === key) {
            return false;
          }
          const other = host
            .projects()
            .flatMap((p) => p.directories ?? [])
            .find((d) => d.id === otherId);
          return other?.display === directory.display;
        })
      ) {
        return directory.path || key;
      }
      return directory?.display ?? key;
    }
    const project = host.projects().find((p) => p.id === key);
    if (!project) {
      return key;
    }
    if (
      props.ids.some(
        (itemId) =>
          itemId !== key &&
          host.projects().find((p) => p.id === itemId)?.name === project.name,
      )
    ) {
      return project.path;
    }
    return project.kind === "agent_home"
      ? uiText("workspaceHome")
      : project.name || project.path;
  };
  return (
    <>
      <If when={!id()}>
        <If
          when={host.can("artifacts.list") && props.hideArtifacts !== true}
          else={
            <Label style={{ padding: space[12] }}>
              {uiText("workspaceBind")}
            </Label>
          }
        >
          <ArtifactListPanel
            taskId={"taskId" in props.owner ? props.owner.taskId : undefined}
            conversationId={
              "conversationId" in props.owner
                ? props.owner.conversationId
                : undefined
            }
            onOpen={props.center?.openArtifact}
          />
        </If>
      </If>
      <If when={id()}>
        <Each
          of={[
            {
              ...props.owner,
              ...(props.byDirectory === true
                ? { directoryId: id()! }
                : { projectId: id()! }),
            },
          ]}
          key={(target) =>
            JSON.stringify([hostIdentity(host.address()), target])
          }
        >
          {(target) => (
            <WorkspacePanel
              target={target()}
              navigation={props.navigation}
              select={chosen.set}
              onDraft={props.layout === "desktop" ? undefined : props.close}
              transparent={props.layout === "desktop"}
              center={props.center}
              hideArtifacts={props.hideArtifacts}
              repoTitle={shortRepoName(name(id() ?? ""))}
              repoPicker={
                props.ids.length > 1 ? (
                  <WorkspacePicker
                    ids={props.ids}
                    name={name}
                    id={id()}
                    byDirectory={props.byDirectory}
                    onSelect={(value) => {
                      props.navigation.pending.set(undefined);
                      chosen.set(value);
                    }}
                  />
                ) : undefined
              }
              repos={props.ids.map((key) => ({
                label: shortRepoName(name(key)),
                target: {
                  ...props.owner,
                  ...(props.byDirectory === true
                    ? { directoryId: key }
                    : { projectId: key }),
                },
              }))}
            />
          )}
        </Each>
      </If>
    </>
  );
}

function WorkspacePicker(props: {
  ids: string[];
  id?: string;
  name: (key: string) => string;
  byDirectory?: boolean;
  onSelect: (key: string) => void;
}): JSX.Element {
  const c = colors();
  const label = (): JSX.Element => (
    <View
      hoverStyle={canHover ? { backgroundColor: c().selectedSoft } : undefined}
      style={{
        ...row,
        alignItems: "center",
        gap: space[4],
        height: control.sm,
        paddingHorizontal: space[8],
        borderRadius: radius.md,
        cursor: "pointer",
        minWidth: 0,
      }}
    >
      <Label
        variant="caption"
        weight={weight.medium}
        tone="mutedInk"
        lines={1}
        style={{ flexShrink: 1, minWidth: 0 }}
      >
        {shortRepoName(props.name(props.id ?? ""))}
      </Label>
      <Icon name="down" size={icon.sm} tone="muted" />
    </View>
  );
  return (
    <LayoutSelect
      accessibilityLabel={uiText(
        props.byDirectory === true ? "workingDirectories" : "workspaceProject",
      )}
      items={props.ids.map((key) => ({ value: key, title: props.name(key) }))}
      value={props.id}
      trigger={label()}
      onChange={({ value }) => {
        props.onSelect(value ?? "");
      }}
    />
  );
}

/** Use only existing chat bindings. A project row by itself grants no file access. */
export function leaderDirectories(
  id: string,
  enabled: () => boolean,
): Accessor<
  Map<string, { conversationId: string; path: string; label: string }>
> {
  const host = useHost();
  return computed(() => {
    const options = new Map<
      string,
      { conversationId: string; path: string; label: string }
    >();
    if (!enabled()) {
      return options;
    }
    const projects = new Map(host.projects().map((p) => [p.id, p]));
    const chats = host
      .conversations()
      .filter(
        (chat) =>
          !chat.archived && chat.kind === "group" && chat.participants.length,
      );
    // Keep a directory attached to the same draft owner across unread and activity updates.
    chats.sort(
      (a, b) =>
        Number(b.isMain === true) - Number(a.isMain === true) ||
        a.id.localeCompare(b.id),
    );
    const agents = new Map(host.agents().map((a) => [a.id, a]));
    const primary = host.primaryId();
    for (const chat of chats) {
      const project = projects.get(chat.projectId);
      if (
        !project ||
        project.archived ||
        (project.kind === "agent_home" && chat.id !== id)
      ) {
        continue;
      }
      const dirs = project.directories ?? [];
      for (const dir of dirs) {
        if (
          !dir.path ||
          chat.directoryIds?.includes(dir.id) !== true ||
          options.has(dir.id)
        ) {
          continue;
        }
        if (
          chat.participants.some((member) => {
            const agent = agents.get(member.agentId);
            return (
              !agent || !agentAllowedOnMachine(agent, dir.machineId, primary)
            );
          })
        ) {
          continue;
        }
        const label =
          project.kind === "agent_home"
            ? uiText("workspaceHome")
            : project.name;
        options.set(dir.id, {
          conversationId: chat.id,
          path: dir.path,
          label: `${label} · ${dir.display}`,
        });
      }
    }
    return options;
  });
}
export function LeaderFiles(props: {
  choices: ReturnType<typeof leaderDirectories>;
  id: string;
  layout: Layout;
  navigation: WorkspaceNavigation;
  chosen: Signal<string>;
  available: boolean;
  center?: CenterOpenActions | undefined;
}): JSX.Element {
  const host = useHost();
  cleanup(() => {
    props.navigation.pending.set(undefined);
  });
  const choices = props.choices;
  const ids = (): string[] => [...choices().keys()];
  const current = (): string => {
    const selected = props.chosen();
    const keys = ids();
    const file = props.navigation.pending();
    if (file && !("tab" in file) && /^(?:\/|[a-z]:\/)/iu.test(file.path)) {
      // For equal roots on different machines, prefer the user's selection.
      if (keys.includes(selected)) {
        keys.unshift(selected);
      }
      const match = inWorkspace(
        file,
        keys.map((key) => choices().get(key)?.path),
      );
      if (match) {
        return keys[match.index];
      }
    }
    return keys.includes(selected)
      ? selected
      : (keys.find((key) => choices().get(key)?.conversationId === props.id) ??
          keys[0]);
  };
  const target = (): { conversationId: string; directoryId: string }[] => {
    const directoryId = current();
    const entry = directoryId && choices().get(directoryId);
    return entry ? [{ conversationId: entry.conversationId, directoryId }] : [];
  };
  return (
    <If
      when={
        props.available &&
        host.can("taskWorkspace.status") &&
        host.can("taskWorkspace.file")
      }
      else={
        <Label tone="muted" style={{ padding: space[12] }}>
          {uiText("workspaceUnavailable")}
        </Label>
      }
    >
      <If when={!current()}>
        <Label variant="small" tone="muted" style={{ padding: space[12] }}>
          {uiText("leaderFilesEmpty")}
        </Label>
      </If>
      <If when={current()}>
        <Each
          of={target()}
          key={(one) => JSON.stringify([hostIdentity(host.address()), one])}
        >
          {(one) => {
            props.chosen.set(one().directoryId);
            return (
              <WorkspacePanel
                target={one()}
                navigation={props.navigation}
                transparent={props.layout === "desktop"}
                select={props.chosen.set}
                center={props.center}
                repoTitle={shortRepoName(
                  choices().get(one().directoryId)?.label ?? one().directoryId,
                )}
                repoPicker={
                  ids().length > 1 ? (
                    <WorkspacePicker
                      byDirectory
                      ids={ids()}
                      id={current()}
                      name={(key) => choices().get(key)?.label ?? key}
                      onSelect={(key) => {
                        props.navigation.pending.set(undefined);
                        props.chosen.set(key);
                      }}
                    />
                  ) : undefined
                }
              />
            );
          }}
        </Each>
      </If>
    </If>
  );
}
