import { ProjectDirectories } from "./directories";
import { GitMachinesSection, GitReposSection } from "./git-project-sections";
import {
  type BoardTaskStatus,
  type ConversationSummary,
  type ProjectView,
  type RustAccelerationMode,
  type RustAccelerationResults,
  type RustHostStatusView,
  MAX_PROJECT_DESCRIPTION,
  TASK_STATUSES,
  type SshHostView,
  type BoardTaskView,
} from "@yuki/client-contracts";
import { RailSection } from "../../components";

import { cleanup, effect, signal, View, type JSX } from "nsh";

import {
  Callout,
  ConfirmDialog,
  FieldDialog,
  Selectable,
  Tabs,
  type Layout,
  ActionItem,
  ActionMenu,
  Button,
  colors,
  Field,
  focusRing,
  grow,
  Header,
  Icon,
  Label,
  row,
  SmoothScroll,
  border,
  control,
  icon,
  opacity,
  radius,
  space,
  weight,
  ToggleSwitch,
} from "../../ui";
import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { groupInProject, taskInProject } from "../../services/bindings";
import { useFeatures } from "../../services/features";
import { follow, relativeTime, useHost } from "../../services/host";
import { sshHostOf, useSshHosts } from "../../services/ssh-hosts";
import { MachineLinkNote, machineLinkOf } from "../../components/machine-link";
import { statusName, TaskGlyph } from "../tasks/status";
import { TaskWorkspace } from "../tasks/task-workspace";
import { projectFailure, type ProjectFailure } from "./project-failure";
import { ProjectSkills } from "./project-skills";
import { LayerPanel } from "../settings/layerfs-panel";

import { CollaborationList } from "../chat/agent-request";
import { ArtifactListPanel } from "../artifacts/artifact-list-panel";
import { ArtifactViewer } from "../chat/center-artifact-tab";
import {
  hasProjectChats,
  singleLeader,
  projectContacts,
  projectHistory,
  type ProjectContact,
} from "../../services/project-chats";
import { problemText } from "../../services/problem-text";

/** The statuses the board always shows a column for; the others are counted only when they have a task. */
const counted: readonly BoardTaskStatus[] = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
];
/** The overview's column: it does not run the whole width of a wide window. */
const overviewWidth = 760;
/** The rail beside the tasks, and the box the description is written in, at each width. */
const railWidth = 320;
const descriptionHeight = { page: 160, rail: 120 } as const;
/** A property's row: its name at the left, at one width, and its value beside it. */
const propertyWidth = 64;
const propertyHeight = 32;
/** The Leader picker's width in the rail. */

const activityOf = (project: ProjectView): number =>
  project.lastActivityAt ?? project.updatedAt;

function ShareReportsToggle(props: { project: ProjectView }): JSX.Element {
  const host = useHost();
  const saving = signal(false);
  async function save(checked: boolean): Promise<void> {
    if (saving() || props.project.archived) {
      return;
    }
    const projectId = props.project.id;
    const patch = { shareReports: checked };
    saving.set(true);
    try {
      await host.optimistic(projectId, patch, () =>
        host.call("projects", "update", { projectId, ...patch }),
      );
    } catch (problem) {
      showToast({
        title: uiText("saveFailed"),
        body: problemText(problem, host.names),
        tone: "red",
      });
    } finally {
      saving.set(false);
    }
  }
  return (
    <View style={{ paddingTop: space[4], gap: space[8] }}>
      <View
        testID="project-share-reports"
        style={{
          ...row,
          alignItems: "center",
          gap: space[12],
          minHeight: propertyHeight,
        }}
      >
        <Label variant="small" lines={1} style={{ flex: 1 }}>
          {uiText("shareReports")}
        </Label>
        <ToggleSwitch
          label={uiText("shareReports")}
          checked={props.project.shareReports === true}
          disabled={saving() || props.project.archived}
          onChange={save}
        />
      </View>
      <Label variant="caption" tone="muted">
        {uiText("shareReportsHint")}
      </Label>
    </View>
  );
}

/**
 * A project's page: its name (which can be changed) and where it is; what the user wrote about it
 * for the agents, and how its tasks stand; and, as a tab of its own, the task board with this
 * project's tasks alone (`TaskWorkspace`, as the Tasks page draws it).
 *
 * A task opened here is the page's: leaving the page (back, put away, another project opened,
 * the Overview tab) closes it, so it does not stand beside another project's list, or cover it
 * on a phone.
 */
export function ProjectDetail(props: {
  layout: Layout;
  project: ProjectView;
  taskId: string;
  onBack: () => void;
  onOpenTask: (id: string) => void;
  onRelatedTask: (id: string) => void;
  onCloseTask: () => void;
  /** The open task closed, and the related ones under it: the page is left. */
  onLeaveTasks: () => void;
  onCreateTask: () => void;
  /** One of the project's groups opened, as the sidebar opens one. */
  onOpenConversation: (id: string) => void;
  /** A topic made in this project, from its page. */
  onNewTopic: (projectId: string) => void;
  onOpenContact?: (projectId: string, agentId: string) => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const features = useFeatures();
  const phone = (): boolean => props.layout === "phone";
  const isGitProject = (): boolean => project().mode === "git";
  const converting = signal(false);
  const convertOpen = signal(false);
  const convertError = signal<string | undefined>();
  async function convertToGit(): Promise<void> {
    if (converting()) {
      return;
    }
    converting.set(true);
    convertError.set(undefined);
    try {
      await host.call("projects", "convertToGit", {
        projectId: project().id,
      });
      convertOpen.set(false);
      showToast({ title: uiText("gitConverted"), tone: "green" });
    } catch (problem) {
      convertError.set(projectFailure(problem).text);
    } finally {
      converting.set(false);
    }
  }
  /** Optional Rust cross-worktree build acceleration override for this project. */
  const savingRust = signal(false);
  const rustHostLocal = signal<RustHostStatusView | undefined>();
  const rustSupported = (): boolean =>
    !isGitProject() && host.can("rustAcceleration.status");
  follow(() => (rustSupported() ? "rustAcceleration" : undefined));
  const rustHost = (): RustHostStatusView | undefined => {
    const machineId = project().machineId;
    if (machineId === null || machineId === "") {
      return undefined;
    }
    const hosts = host.section<Record<string, RustHostStatusView>>(
      "rustAcceleration",
      "hosts",
    );
    return hosts?.[machineId] ?? rustHostLocal();
  };
  let projectAlive = true;
  cleanup(() => {
    projectAlive = false;
  });
  effect(() => {
    const machineId = project().machineId;
    if (!rustSupported() || machineId === null || machineId === "") {
      return;
    }
    let current = true;
    cleanup(() => {
      current = false;
    });
    void host
      .call<RustAccelerationResults["status"]>("rustAcceleration", "status", {
        machineId,
        checkLatest: false,
      })
      .then(
        (result) => {
          if (current && projectAlive) {
            rustHostLocal.set(result.host);
          }
        },
        () => undefined,
      );
  });
  const rustMode = (): RustAccelerationMode =>
    project().rustAcceleration ?? "inherit";
  const rustModeLabel = (mode: RustAccelerationMode): string => {
    switch (mode) {
      case "enabled":
        return uiText("projectRustAccelEnabled");
      case "disabled":
        return uiText("projectRustAccelDisabled");
      default:
        return uiText("projectRustAccelInherit");
    }
  };
  const rustEffectiveText = (): {
    text: string;
    tone: "muted" | "warning" | "green";
  } => {
    const mode = rustMode();
    if (mode === "disabled") {
      return {
        text: uiText("projectRustAccelEffectiveDisabledByProject"),
        tone: "muted",
      };
    }
    const status = rustHost();
    if (!status) {
      return {
        text: uiText("projectRustAccelEffectiveLoading"),
        tone: "muted",
      };
    }
    if (!status.online) {
      return {
        text: uiText("projectRustAccelEffectiveOffline"),
        tone: "muted",
      };
    }
    if (status.probe?.supported !== true) {
      return {
        text: uiText("projectRustAccelEffectiveUnsupported"),
        tone: "warning",
      };
    }
    if (mode === "inherit" && !status.enabled) {
      return {
        text: uiText("projectRustAccelEffectiveDisabledByHost"),
        tone: "muted",
      };
    }
    if (
      !status.probe.installed ||
      status.probe.activeVersion === null ||
      status.probe.activeVersion === ""
    ) {
      return {
        text: uiText("projectRustAccelEffectiveNotInstalled"),
        tone: "warning",
      };
    }
    return {
      text: uiText("projectRustAccelEffectiveActive", {
        version: status.probe.activeVersion,
      }),
      tone: "green",
    };
  };
  async function setRustAcceleration(
    rustAcceleration: RustAccelerationMode,
  ): Promise<void> {
    const id = project().id;
    if (savingRust() || rustAcceleration === rustMode()) {
      return;
    }
    savingRust.set(true);
    try {
      await host.optimistic(id, { rustAcceleration }, async () => {
        await host.call("projects", "update", {
          projectId: id,
          rustAcceleration,
        });
      });
    } catch (error) {
      showToast({
        title: uiText("saveFailed"),
        body: problemText(error, host.names),
        tone: "red",
      });
    } finally {
      savingRust.set(false);
    }
  }
  /** The SSH host the project is on, when it is not on this machine. */
  const sshHosts = useSshHosts();
  const remote = (): SshHostView | undefined =>
    props.project.machineId !== null && props.project.machineId !== ""
      ? sshHostOf(sshHosts(), props.project.machineId)
      : undefined;
  const link = () =>
    props.project.machineId !== null && props.project.machineId !== ""
      ? machineLinkOf(sshHosts(), props.project.machineId)
      : undefined;
  /**
   * A host that keeps connections puts its program on the SSH host: groups and tasks run there
   * too, and what the project's description says is read by the agents that take its tasks.
   */
  const runsThere = (): boolean => !remote() || host.can("sshHosts.connect");
  /** An SSH host this host cannot run anything on: said as it is, not as if one did. */
  const remoteIdle = (): boolean => Boolean(remote()) && !runsThere();
  /** Whether groups can be made at all: the host has the op, and the machine can run them. */
  const hasDirectory = (): boolean =>
    isGitProject()
      ? (props.project.checkouts?.length ?? 0) > 0
      : props.project.directories?.length !== 0;
  const withGroups = (): boolean =>
    hasDirectory() && host.can("conversations.create") && runsThere();
  const hasArtifacts = (): boolean => host.can("artifacts.list");
  const tab = signal<"overview" | "tasks" | "groups" | "artifacts">(
    props.layout === "phone" ? "overview" : "tasks",
  );
  const openedArtifactId = signal<string | undefined>();
  /** The rail stands beside the tasks instead of a tab of its own, so a wide page has no
   * Overview tab; a phone, which has no room for the rail, keeps it as one. */
  const railBeside = (): boolean => props.layout !== "phone";
  const dialog = signal<"" | "rename" | "remove" | "delete">("");
  /** The rail's sections that are folded away; one not named here is open. */
  const folded = signal<string[]>([]);
  const fold = (key: string): void => {
    folded.set(
      folded().includes(key)
        ? folded().filter((one) => one !== key)
        : [...folded(), key],
    );
  };
  const isFolded = (key: string): boolean => folded().includes(key);
  follow(() => "projects");
  follow(() => (host.can("collaboration.list") ? "collaboration" : undefined));
  // The overview counts the board, and the other tab is it; the groups tab counts the groups.
  follow(() => (features.tasks() ? "tasks" : undefined));
  follow(() => (withGroups() ? "conversations" : undefined));
  // The project page includes its archived groups in the tab count.
  follow(() =>
    withGroups() && host.archiveCounts() ? "archivedConversations" : undefined,
  );
  /** The groups that work in this project, in any position, the one that changed last first. */
  const groups = (): ConversationSummary[] =>
    host
      .conversations()
      .filter((one) => groupInProject(one, props.project.id))
      .sort(
        (a, b) =>
          Number(a.archived) - Number(b.archived) ||
          (b.lastMessageAt ?? b.updatedAt) - (a.lastMessageAt ?? a.updatedAt),
      );
  const project = (): ProjectView => props.project;
  /** Count a task once under the project that owns it, regardless of its directories. */
  const tasks = (): BoardTaskView[] =>
    features.tasks()
      ? host
          .tasks()
          .filter(
            (task) =>
              taskInProject(task, project().id) &&
              (task.archivedAt === undefined ||
                task.archivedAt === null ||
                (task.archivedAt ?? 0) === 0),
          )
      : [];
  /**
   * How many of its tasks are on the board, counted as the host counts them (neither archived
   * nor cancelled): the host's count, else the list's. The tiles count the same tasks.
   */
  const onTheBoard = (): BoardTaskView[] =>
    tasks().filter((task) => task.status !== "cancelled");
  const onBoard = (): number => project().tasks?.total ?? onTheBoard().length;
  const counts = () =>
    TASK_STATUSES.map((status) => ({
      status,
      count: onTheBoard().filter((task) => task.status === status).length,
    })).filter((entry) => entry.count > 0 || counted.includes(entry.status));
  /** The tabs: back to the Overview, the task open in the other one goes with it. */
  const changeTab = (
    value: "overview" | "tasks" | "groups" | "artifacts",
  ): void => {
    if (value !== "tasks") {
      props.onLeaveTasks();
    }
    if (value !== "artifacts") {
      openedArtifactId.set(undefined);
    }
    tab.set(value);
  };
  /** Off the page, to the list: the task open in it closes, and the related ones under it. */
  const leave = (): void => {
    props.onLeaveTasks();
    props.onBack();
  };

  /* ---------------------------------------------------------------- what can be changed */
  const saved = (): string => project().description ?? "";
  const draft = signal(saved());
  const saving = signal(false);
  /** Why the description was refused: said under it, where it was written. */
  const draftFailure = signal<ProjectFailure | undefined>();
  /** Why anything else on the page was refused: in the dialog that asked, or else under the header. */
  const failure = signal<ProjectFailure | undefined>();
  const dirty = (): boolean => draft() !== saved();
  // What is not being written follows what is saved, as another change of it comes in.
  effect(() => {
    if (!dirty()) {
      draft.set(saved());
    }
  });
  async function saveDescription(): Promise<void> {
    if (!dirty() || saving()) {
      return;
    }
    saving.set(true);
    draftFailure.set(undefined);
    try {
      await host.optimistic(project().id, { description: draft() }, () =>
        host.call("projects", "update", {
          projectId: project().id,
          description: draft(),
        }),
      );
      showToast({ title: uiText("projectDescriptionSaved") });
    } catch (problem) {
      draftFailure.set(projectFailure(problem));
    } finally {
      saving.set(false);
    }
  }
  /** The name as the dialog has it, until it is saved. */
  const renamed = signal("");
  const renaming = signal(false);
  const nameValid = (): boolean =>
    renamed().trim() !== "" && renamed().trim() !== project().name;
  async function rename(): Promise<void> {
    if (!nameValid() || renaming()) {
      return;
    }
    renaming.set(true);
    failure.set(undefined);
    try {
      await host.call("projects", "update", {
        projectId: project().id,
        name: renamed().trim(),
      });
      dialog.set("");
    } catch (problem) {
      failure.set(projectFailure(problem));
    } finally {
      renaming.set(false);
    }
  }
  const askRename = (): void => {
    renamed.set(project().name);
    failure.set(undefined);
    dialog.set("rename");
  };
  const removing = signal(false);
  async function archive(archived: boolean): Promise<void> {
    removing.set(true);
    failure.set(undefined);
    try {
      await host.call("projects", "update", {
        projectId: project().id,
        archived,
      });
      dialog.set("");
      // Taken out of the list: back to it, where it is under what was put away.
      if (archived) {
        leave();
      }
    } catch (problem) {
      failure.set(projectFailure(problem));
    } finally {
      removing.set(false);
    }
  }
  async function deleteProject(): Promise<void> {
    removing.set(true);
    failure.set(undefined);
    try {
      await host.call("projects", "delete", { projectId: project().id });
      dialog.set("");
      showToast({ title: uiText("projectDeleted") });
      leave();
    } catch (problem) {
      failure.set(projectFailure(problem));
    } finally {
      removing.set(false);
    }
  }
  /** A failure no dialog asks about (a restoration): said under the header, until it is put away. */
  const notice = (): ProjectFailure | undefined =>
    dialog() === "" ? failure() : undefined;

  /** Which of the page's parts is shown: the tab, when that tab is one this page has. */
  const shown = (): "artifacts" | "tasks" | "overview" | "groups" =>
    props.taskId && features.tasks()
      ? "tasks"
      : tab() === "tasks" && !features.tasks()
        ? withGroups()
          ? "groups"
          : "overview"
        : tab() === "groups" && !withGroups()
          ? "overview"
          : tab() === "artifacts" && !hasArtifacts()
            ? "overview"
            : tab();
  const tabs = () => [
    ...(railBeside()
      ? []
      : [{ value: "overview" as const, label: uiText("projectOverview") }]),
    ...(features.tasks()
      ? [
          {
            value: "tasks" as const,
            label: uiText("projectTasks"),
            count: onBoard(),
          },
        ]
      : []),
    ...(withGroups()
      ? [
          {
            value: "groups" as const,
            label: uiText("projectTabGroups"),
            count: groups().length,
          },
        ]
      : []),
    ...(hasArtifacts()
      ? [
          {
            value: "artifacts" as const,
            label: uiText("artifacts"),
          },
        ]
      : []),
  ];
  /** Its tasks' progress, as the rail draws it: a thin bar and the count. */
  const progressBar = (height: number): JSX.Element => {
    const total = onBoard();
    const done = project().tasks?.done ?? 0;
    const percent = total === 0 ? 0 : Math.round((100 * done) / total);
    return (
      <View
        accessibilityElementsHidden
        style={{
          height,
          borderRadius: radius.pill,
          backgroundColor: c().border,
          overflow: "hidden",
        }}
      >
        <View
          style={{
            width: `${percent}%`,
            height: "100%",
            borderRadius: radius.pill,
            backgroundColor: c().green,
          }}
        />
      </View>
    );
  };

  /**
   * What the project is: what the agents are told of it, how its tasks stand, where it is and
   * what it is — the sections of the rail beside the tasks, and a phone's Overview tab.
   */
  const overview = (rail: boolean): JSX.Element => (
    <SmoothScroll style={grow} scrollbar={false}>
      <View
        style={{
          width: "100%",
          maxWidth: rail ? undefined : overviewWidth,
          gap: rail ? space[4] : space[24],
          paddingHorizontal: rail ? space[16] : phone() ? space[16] : space[24],
          paddingTop: space[16],
          paddingBottom: space[32],
        }}
      >
        {/* Cross-machine Git project sections */}
        <If when={isGitProject()}>
          <GitReposSection
            project={project()}
            phone={phone()}
            folded={isFolded("repos")}
            onToggle={() => {
              fold("repos");
            }}
          />
          <GitMachinesSection
            project={project()}
            phone={phone()}
            folded={isFolded("machines")}
            onToggle={() => {
              fold("machines");
            }}
            onConversation={props.onOpenConversation}
          />
        </If>
        <If when={host.can("projects.update")}>
          <RailSection
            label={uiText("projectReportsSection")}
            folded={isFolded("reports")}
            onToggle={() => {
              fold("reports");
            }}
          >
            <ShareReportsToggle project={project()} />
          </RailSection>
        </If>
        <If
          when={
            !isGitProject() &&
            host.can("layerfs.status") &&
            project().kind === "project" &&
            !project().archived &&
            hasDirectory() &&
            (project().machineId ?? "") !== "" &&
            (project().git === true ||
              project().directories?.some((d) => d.git === true))
          }
        >
          <RailSection
            label={uiText("layerTitle")}
            folded={isFolded("layerfs")}
            onToggle={() => {
              fold("layerfs");
            }}
          >
            <LayerPanel
              projectId={project().id}
              phone={phone()}
              onConversation={props.onOpenConversation}
              machineId={project().machineId!}
              machineName={remote()?.name ?? uiText("projectThisMachine")}
              online={!link()}
            />
          </RailSection>
        </If>
        <If when={rustSupported() && project().kind === "project"}>
          <RailSection
            label={uiText("projectRustAccelSection")}
            folded={isFolded("rustAcceleration")}
            onToggle={() => {
              fold("rustAcceleration");
            }}
          >
            <View style={{ paddingTop: space[4], gap: space[8] }}>
              <View
                testID="project-rust-acceleration"
                style={{
                  ...row,
                  alignItems: "center",
                  gap: space[12],
                  minHeight: propertyHeight,
                }}
              >
                <Label variant="small" lines={1} style={{ flex: 1 }}>
                  {uiText("projectRustAccelMode")}
                </Label>
                <ActionMenu
                  label={uiText("projectRustAccelSection")}
                  value={rustModeLabel(rustMode())}
                  disabled={savingRust() || project().archived}
                >
                  <ActionItem
                    label={uiText("projectRustAccelInherit")}
                    checked={rustMode() === "inherit"}
                    onSelect={() => {
                      void setRustAcceleration("inherit");
                    }}
                  />
                  <ActionItem
                    label={uiText("projectRustAccelEnabled")}
                    checked={rustMode() === "enabled"}
                    onSelect={() => {
                      void setRustAcceleration("enabled");
                    }}
                  />
                  <ActionItem
                    label={uiText("projectRustAccelDisabled")}
                    checked={rustMode() === "disabled"}
                    onSelect={() => {
                      void setRustAcceleration("disabled");
                    }}
                  />
                </ActionMenu>
              </View>
              <Label variant="caption" tone={rustEffectiveText().tone}>
                {rustEffectiveText().text}
              </Label>
              <If
                when={
                  rustEffectiveText().tone === "green" &&
                  rustHost()?.probe?.pathShadowed
                }
              >
                <Callout
                  tone="warning"
                  inline
                  title={uiText("rustAccelPathShadowTitle")}
                  description={uiText("rustAccelPathShadowDesc", {
                    path: rustHost()?.probe?.loginShellCargoPath ?? "cargo",
                  })}
                />
              </If>
            </View>
          </RailSection>
        </If>
        <If when={!isGitProject()}>
          <RailSection
            label={uiText(
              host.can("projects.addDirectory")
                ? "workingDirectories"
                : "projectResources",
            )}
            folded={isFolded("resources")}
            onToggle={() => {
              fold("resources");
            }}
          >
            <If
              when={host.can("projects.addDirectory")}
              else={
                <View style={{ paddingVertical: space[8], gap: space[4] }}>
                  <View style={{ ...row, alignItems: "center", gap: space[8] }}>
                    <Icon
                      name={project().git === true ? "gitBranch" : "folder"}
                      size={icon.md}
                      tone="muted"
                    />
                    <Label variant="small" lines={1} style={{ flexShrink: 1 }}>
                      {project().display}
                    </Label>
                  </View>
                  <Selectable>
                    <Label variant="caption" tone="muted" mono lines={1}>
                      {project().path}
                    </Label>
                  </Selectable>
                </View>
              }
            >
              <ProjectDirectories project={project()} phone={phone()} />
            </If>
          </RailSection>
        </If>

        <If when={host.can("collaboration.list")}>
          <RailSection
            label={uiText("collaboration")}
            folded={isFolded("collaboration")}
            onToggle={() => {
              fold("collaboration");
            }}
          >
            <CollaborationList projectId={project().id} layout={props.layout} />
          </RailSection>
        </If>
        {/* How its tasks stand: on a host that has a board */}
        <If when={features.tasks()}>
          <RailSection
            label={uiText("projectProgressSection")}
            folded={isFolded("progress")}
            onToggle={() => {
              fold("progress");
            }}
          >
            <View style={{ gap: space[8], paddingTop: space[4] }}>
              {progressBar(space[8])}
              <View
                style={{
                  ...row,
                  alignItems: "baseline",
                  gap: space[8],
                }}
              >
                <Label variant="caption" tone="muted">
                  {uiText("projectProgress", {
                    done: project().tasks?.done ?? 0,
                    total: onBoard(),
                  })}
                </Label>
                <View style={{ flex: 1 }} />
                <Button
                  label={uiText("projectSeeTasks")}
                  tone="ghost"
                  size={control.sm}
                  labelTone="muted"
                  hoverTone="ink"
                  onPress={() => {
                    changeTab("tasks");
                  }}
                />
              </View>
              <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
                <Each of={counts()} key={(entry) => entry.status}>
                  {(entry) => (
                    <StatusTile
                      status={entry().status}
                      count={entry().count}
                      onPress={() => {
                        changeTab("tasks");
                      }}
                    />
                  )}
                </Each>
              </View>
              <If when={onBoard() === 0}>
                <Label variant="caption" tone="muted">
                  {uiText(
                    remoteIdle() ? "projectRemoteNoTasks" : "projectNoTasksYet",
                  )}
                </Label>
              </If>
            </View>
          </RailSection>
        </If>

        {/* What the agents are told; on an SSH host none is told yet, and the box says so */}
        <RailSection
          label={uiText("projectDescriptionLabel")}
          folded={isFolded("description")}
          onToggle={() => {
            fold("description");
          }}
        >
          <View style={{ gap: space[8], paddingTop: space[4] }}>
            <Label variant="caption" tone="muted">
              {uiText(
                remoteIdle()
                  ? "projectDescriptionHintRemote"
                  : "projectDescriptionHint",
              )}
            </Label>
            <If when={!saved() && !dirty()}>
              <Label variant="caption" tone="muted">
                {uiText(
                  remoteIdle()
                    ? "projectDescriptionEmptyRemote"
                    : "projectDescriptionEmpty",
                )}
              </Label>
            </If>
            <Field
              label={uiText("projectDescriptionLabel")}
              placeholder={uiText(
                remoteIdle()
                  ? "projectDescriptionPlaceholderRemote"
                  : "projectDescriptionPlaceholder",
              )}
              multiline
              maxLength={MAX_PROJECT_DESCRIPTION}
              value={draft()}
              onChange={draft.set}
              style={{
                height: rail ? descriptionHeight.rail : descriptionHeight.page,
                paddingVertical: space[12],
              }}
            />
            <If when={draftFailure()}>
              {(why) => <CalloutLine failure={why()} />}
            </If>
            <If when={dirty()}>
              <View
                style={{
                  ...row,
                  gap: space[8],
                  justifyContent: "flex-end",
                  alignItems: "center",
                }}
              >
                <Button
                  label={uiText("cancel")}
                  exit
                  tone="ghost"
                  size={control.md}
                  disabled={saving()}
                  onPress={() => {
                    draft.set(saved());
                    draftFailure.set(undefined);
                  }}
                />
                <Button
                  label={uiText("save")}
                  tone="primary"
                  size={control.md}
                  busy={saving()}
                  onPress={() => void saveDescription()}
                />
              </View>
            </If>
          </View>
        </RailSection>

        {/* The skills it is given, from the host's library; on another machine, none from here */}
        <If when={hasDirectory()}>
          <ProjectSkills
            project={project()}
            phone={phone()}
            folded={isFolded("skills")}
            onToggle={() => {
              fold("skills");
            }}
          />
        </If>

        {/* What it is, and where */}
        <RailSection
          label={uiText("projectProperties")}
          folded={isFolded("properties")}
          onToggle={() => {
            fold("properties");
          }}
        >
          <If when={isGitProject() || hasDirectory()}>
            <PropertyRow
              label={uiText(
                !isGitProject() && (project().directories?.length ?? 0) > 1
                  ? "primaryDirectory"
                  : "projectType",
              )}
              value={
                isGitProject()
                  ? uiText("projectKindGitProject")
                  : project().git === true
                    ? uiText("projectKindGit")
                    : uiText("projectKindFolder")
              }
            />
          </If>
          <If when={!isGitProject()}>
            <PropertyRow
              label={uiText("projectHostFact")}
              value={remote()?.name ?? uiText("projectThisMachine")}
            />
          </If>
          <PropertyRow
            label={uiText("projectActivity")}
            value={relativeTime(activityOf(project()))}
          />
          <If
            when={
              !isGitProject() &&
              !project().archived &&
              project().git === true &&
              host.can("projects.convertToGit")
            }
          >
            <View style={{ ...row, paddingTop: space[8] }}>
              <Button
                label={uiText("gitConvertToGit")}
                icon="gitBranch"
                tone="plain"
                size={phone() ? control.touch : control.sm}
                onPress={() => {
                  convertError.set(undefined);
                  convertOpen.set(true);
                }}
              />
            </View>
          </If>
        </RailSection>
        <If when={convertOpen()}>
          <ConfirmDialog
            title={uiText("gitConvertTitle")}
            description={uiText("gitConvertNote")}
            confirmLabel={uiText("gitConvertConfirm")}
            tone="plain"
            phone={phone()}
            busy={converting()}
            error={convertError()}
            onConfirm={() => void convertToGit()}
            onClose={() => {
              convertOpen.set(false);
            }}
          />
        </If>
      </View>
    </SmoothScroll>
  );

  return (
    <View style={{ ...grow, backgroundColor: c().canvas }}>
      <Header
        title={project().name}
        titleSlot={
          <ActionMenu
            label={uiText("projectActions")}
            value={project().name}
            valueTone="ink"
            truncateValue
            triggerStyle={{
              borderWidth: 0,
              height: space[32],
              paddingHorizontal: space[8],
              marginLeft: -space[8],
              gap: space[4],
            }}
            triggerHoverStyle={{ backgroundColor: c().selected }}
          >
            <ActionItem label={uiText("projectRename")} onSelect={askRename} />
            {/* Red is the confirmation's, not the way to it (docs/DESIGN.md §12). */}
            <If
              when={project().archived}
              else={
                <ActionItem
                  label={uiText("projectRemove")}
                  onSelect={() => {
                    dialog.set("remove");
                  }}
                />
              }
            >
              <ActionItem
                label={uiText("projectRestore")}
                onSelect={() => void archive(false)}
              />
              <If when={host.can("projects.delete")}>
                <ActionItem
                  label={uiText("projectDelete")}
                  onSelect={() => {
                    failure.set(undefined);
                    dialog.set("delete");
                  }}
                />
              </If>
            </If>
          </ActionMenu>
        }
        layout={props.layout}
        inset={phone() ? undefined : space[16]}
        end={phone() ? space[8] : space[12]}
        background="canvas"
        onBack={leave}
      ></Header>
      <If when={notice()}>
        {(why) => (
          <View
            style={{
              paddingHorizontal: space[8],
              paddingVertical: space[4],
              borderBottomWidth: 1,
              borderColor: c().border,
              backgroundColor: c().surface,
            }}
          >
            <Callout
              tone="danger"
              title={why().text}
              description={why().detail}
              actions={
                <Button
                  label={uiText("dismissError")}
                  tone="ghost"
                  size={control.sm}
                  labelTone="muted"
                  hoverTone="ink"
                  onPress={() => {
                    failure.set(undefined);
                  }}
                />
              }
            />
          </View>
        )}
      </If>
      <If when={project().archived}>
        <View
          style={{
            paddingHorizontal: space[16],
            paddingVertical: space[8],
            borderBottomWidth: 1,
            borderColor: c().border,
            backgroundColor: c().surface,
          }}
        >
          <Label variant="small" tone="muted">
            {uiText("projectArchivedNote")}
          </Label>
        </View>
      </If>
      {/* On an SSH host nothing runs yet: said here, and New is closed on the board. */}
      <If when={remote()}>
        {(where) => (
          <View
            style={{
              paddingHorizontal: space[16],
              paddingVertical: space[8],
              borderBottomWidth: 1,
              borderColor: c().border,
              backgroundColor: c().surface,
            }}
          >
            <Label variant="small" tone="muted">
              {uiText(
                runsThere() ? "projectRemoteNoteRunning" : "projectRemoteNote",
                { name: where().name },
              )}
            </Label>
          </View>
        )}
      </If>
      {/* The link to that host is down: what is there goes on all the same, and the way to connect it is here. */}
      <If when={link()}>
        {(one) => <MachineLinkNote link={one()} what="work" />}
      </If>
      <View style={{ ...row, ...grow, alignItems: "stretch" }}>
        <View style={{ flex: 1, minWidth: 0, ...grow }}>
          <If when={tabs().length > 1}>
            <Tabs
              options={tabs()}
              value={shown()}
              stretch={phone()}
              onChange={changeTab}
            />
          </If>
          <If
            when={shown() === "tasks" && features.tasks()}
            else={
              <If
                when={shown() === "groups" && withGroups()}
                else={
                  <If
                    when={shown() === "artifacts" && hasArtifacts()}
                    else={
                      /* The rail is the overview's place beside the tasks; a page that has no
                         column of its own draws it as its one tab. */
                      <If when={!railBeside()}>{overview(false)}</If>
                    }
                  >
                    <If
                      when={openedArtifactId()}
                      else={
                        <ArtifactListPanel
                          projectId={project().id}
                          onOpen={(input) => {
                            openedArtifactId.set(input.artifactId);
                          }}
                        />
                      }
                    >
                      {(artId) => (
                        <ArtifactViewer
                          artifactId={artId()}
                          onBack={() => {
                            openedArtifactId.set(undefined);
                          }}
                          onDeleted={() => {
                            openedArtifactId.set(undefined);
                          }}
                        />
                      )}
                    </If>
                  </If>
                }
              >
                <ProjectGroups
                  phone={phone()}
                  groups={groups()}
                  project={project()}
                  onOpenContact={props.onOpenContact}
                  onOpen={props.onOpenConversation}
                  onNewGroup={() => {
                    props.onNewTopic(project().id);
                  }}
                />
              </If>
            }
          >
            <TaskWorkspace
              layout={props.layout}
              projectId={project().id}
              taskId={props.taskId}
              onOpen={props.onOpenTask}
              onRelatedTask={props.onRelatedTask}
              onClose={props.onCloseTask}
              canCreate={hasDirectory() && runsThere()}
              onCreate={props.onCreateTask}
            />
          </If>
        </View>
        <If when={railBeside()}>
          <View
            style={{
              width: railWidth,
              flexShrink: 0,
              borderLeftWidth: border.hair,
              borderColor: c().border,
            }}
          >
            {overview(true)}
          </View>
        </If>
      </View>
      <If when={dialog() === "rename"}>
        <FieldDialog
          title={uiText("renameProjectTitle")}
          label={uiText("projectName")}
          value={renamed()}
          phone={phone()}
          busy={renaming()}
          valid={nameValid()}
          selectAll
          error={failure()?.text}
          onChange={renamed.set}
          onSave={() => void rename()}
          onClose={() => {
            dialog.set("");
            failure.set(undefined);
          }}
        />
      </If>
      <If when={dialog() === "remove"}>
        <ConfirmDialog
          title={uiText("projectRemoveTitle")}
          description={uiText("projectRemoveDescription")}
          confirmLabel={uiText("projectRemove")}
          tone="plain"
          phone={phone()}
          busy={removing()}
          error={failure()?.text}
          onConfirm={() => void archive(true)}
          onClose={() => {
            dialog.set("");
            failure.set(undefined);
          }}
        />
      </If>
      <If when={dialog() === "delete"}>
        <ConfirmDialog
          title={uiText("projectDeleteTitle")}
          description={uiText("projectDeleteDescription")}
          confirmLabel={uiText("projectDelete")}
          tone="danger"
          phone={phone()}
          busy={removing()}
          error={failure()?.text}
          onConfirm={() => void deleteProject()}
          onClose={() => {
            dialog.set("");
            failure.set(undefined);
          }}
        />
      </If>
    </View>
  );
}

/** A refusal as a line, with what the machine said under it. */
function CalloutLine(props: { failure: ProjectFailure }): JSX.Element {
  return (
    <Callout
      tone="danger"
      inline
      title={props.failure.text}
      description={props.failure.detail}
    />
  );
}

/** What a section says it is: its name at one width, muted, then its value. */
function PropertyRow(props: { label: string; value: string }): JSX.Element {
  return (
    <View
      style={{
        ...row,
        alignItems: "center",
        gap: space[8],
        height: propertyHeight,
      }}
    >
      <View style={{ width: propertyWidth, flexShrink: 0 }}>
        <Label variant="caption" tone="muted" lines={1}>
          {props.label}
        </Label>
      </View>
      <Selectable style={{ flexShrink: 1, minWidth: 0 }}>
        <Label variant="small" tone="mutedInk" lines={1}>
          {props.value}
        </Label>
      </Selectable>
    </View>
  );
}

/**
 * The groups made in a project (its Groups tab): each with what was said last in it and who is
 * in it, opened by a press; a group is made from here too, in this project.
 */
function ProjectGroups(props: {
  phone: boolean;
  project: ProjectView;
  onOpenContact?: (projectId: string, agentId: string) => void;
  groups: ConversationSummary[];
  onOpen: (id: string) => void;
  onNewGroup: () => void;
}): JSX.Element {
  const c = colors();
  const host = useHost();
  const direct = (): boolean => hasProjectChats(host);
  const available = (): ProjectContact[] =>
    projectContacts(host, props.project, props.groups).filter(
      (person) => !person.chat,
    );
  return (
    <View
      style={{
        width: "100%",
        maxWidth: overviewWidth,
        gap: space[16],
        paddingHorizontal: props.phone ? space[16] : space[24],
        paddingTop: space[24],
        paddingBottom: space[32],
      }}
    >
      <If when={!direct()}>
        <View style={{ ...row, alignItems: "center", gap: space[8] }}>
          <Button
            label={uiText("newTopic")}
            tone="primary"
            icon="plus"
            size={props.phone ? control.touch : control.md}
            onPress={props.onNewGroup}
          />
        </View>
      </If>
      <Each of={available()} key={(person) => person.agentId}>
        {(person) => (
          <Button
            label={uiText("chatWithAgent", { name: person().name })}
            icon="chat"
            size={props.phone ? control.touch : control.md}
            onPress={() =>
              props.onOpenContact?.(props.project.id, person().agentId)
            }
          />
        )}
      </Each>
      <If when={props.groups.length === 0 && !available().length}>
        <Label variant="small" tone="muted">
          {uiText(direct() ? "projectNoChats" : "projectGroupsEmpty")}
        </Label>
      </If>
      <View style={{ borderWidth: 1, borderColor: c().border }}>
        <Each of={props.groups} key={(one) => one.id}>
          {(one, index) => (
            <View
              role="button"
              accessibilityLabel={one().name}
              accessibilityDescription={one().preview}
              accessibilityState={{ disabled: one().archived }}
              onPress={() => {
                props.onOpen(one().id);
              }}
              hoverStyle={{ backgroundColor: c().selected }}
              focusVisibleStyle={focusRing(c(), "inset")}
              style={{
                ...row,
                alignItems: "center",
                minHeight: space[48],
                paddingHorizontal: space[12],
                paddingVertical: space[8],
                gap: space[12],
                borderTopWidth: index() === 0 ? 0 : 1,
                borderColor: c().border,
                cursor: "pointer",
                opacity: one().archived ? opacity.disabled : 1,
              }}
            >
              <Icon name="folder" size={icon.md} tone="muted" />
              <View style={{ ...grow, minWidth: 0, gap: space[2] }}>
                <Label weight={weight.strong} lines={1}>
                  {one().name}
                </Label>
                <Label variant="small" tone="muted" lines={1}>
                  {one().preview || uiText("projectGroupsNoMessages")}
                </Label>
              </View>
              <Label variant="caption" tone="muted" lines={1}>
                {projectHistory(host, one())
                  ? uiText("projectHistory")
                  : one().isMain === true
                    ? uiText("mainChat")
                    : // Who took part in a topic is history, not a count of
                      // members; an older host's chats have members.
                      direct() || one().type === "project"
                      ? ""
                      : uiText(
                          one().participants.length === 1
                            ? "projectGroupsMembersOne"
                            : "projectGroupsMembers",
                          { count: one().participants.length },
                        )}
              </Label>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

/** How many of the project's tasks are in a status: a box that opens the tasks on its tab. */
function StatusTile(props: {
  status: BoardTaskStatus;
  count: number;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  const empty = (): boolean => props.count === 0;
  return (
    <View
      role="button"
      accessibilityLabel={`${statusName(props.status)} ${props.count}`}
      onPress={props.onPress}
      hoverStyle={{ backgroundColor: c().selected }}
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        // Six in a row where there is room, three where there is not.
        flex: "1 1 104px",
        minWidth: 0,
        gap: space[4],
        paddingHorizontal: space[12],
        paddingVertical: space[12],
        borderWidth: 1,
        borderColor: c().border,
        backgroundColor: c().surface,
        cursor: "pointer",
        opacity: empty() ? opacity.muted : 1,
      }}
    >
      <View style={{ ...row, gap: space[4], alignItems: "center" }}>
        <TaskGlyph status={props.status} size={icon.sm} />
        <Label variant="caption" tone="muted" lines={1}>
          {statusName(props.status)}
        </Label>
      </View>
      <Label variant="title" weight={weight.strong}>
        {props.count}
      </Label>
    </View>
  );
}
