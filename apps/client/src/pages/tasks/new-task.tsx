import { BugReviewPicker } from "./bug-review-picker";
import { BranchNameField, createBranchName, gitTarget } from "./branch-name";
import { RuntimeButton } from "../settings/agents/runtime";
import { DirectoryPicker } from "../projects/directories";
import { createDirectoryChoice } from "../projects/directory-choice";
import { GitCheckoutDialog } from "../projects/git-checkout-dialog";
import { useHostChoices } from "../hosts/host-choices";
import {
  Callout,
  createFieldValidation,
  FormField,
  ActionItem,
  ActionMenu,
  Button,
  colors,
  dialogWidth,
  Field,
  Label,
  Modal,
  row,
  SmoothScroll,
  textFaces,
  textStyle,
  control,
  space,
} from "../../ui";
import type {
  TaskResults,
  ProjectView,
  ConversationSummary,
  BoardTaskView,
  AgentView,
} from "@yuki/client-contracts";
import { type JSX, signal, View } from "nsh";

import { shortcuts } from "../../ui/behaviors";
import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import {
  agentAllowedOnMachine,
  preferredCheckoutMachine,
  compareByName,
} from "../../services/agent-machine";
import { leaderOf } from "../../services/conversation-kind";
import { useHost } from "../../services/host";
import { prepareTaskSubmission } from "../../services/upload-queue";
import { createDescription, DescriptionBox } from "./description-box";
import { taskFreeChats, taskGroups } from "./task-place";

/** A property menu's width: wide enough for a task's title. */
const propertyMenuWidth = 240;
/** The column a property's name takes, so the boxes line up under one another. */
const rowLabelWidth = 80;

export function NewTask(props: {
  phone: boolean;
  conversation?: string;
  /**
   * The project the task is made for, from that project's page: it starts selected. The form
   * still offers a conversation, including free chats that supply only the source.
   */
  projectId?: string;
  onOpen: (id: string) => void;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const title = signal("");
  const agent = signal("");
  const review = signal<
    import("@yuki/client-contracts").TaskBugReviewSpec | undefined
  >();
  const conversation = signal(
    props.projectId !== undefined && props.projectId !== ""
      ? ""
      : (props.conversation ?? ""),
  );
  const pickedProject = signal(props.projectId ?? "");
  const pickedMachine = signal("");
  const preparingCheckout = signal(false);
  const hostChoices = useHostChoices();
  const parent = signal("");
  const waitsFor = signal<string[]>([]);
  const start = signal<"ready" | "backlog">("ready");
  const busy = signal(false);
  let retry: { payload: string; id: string } | undefined = undefined;
  const projects = (): ProjectView[] =>
    host
      .projects()
      .filter((item) => item.kind === "project" && !item.archived)
      .sort(compareByName);
  // A free chat may own a task without supplying its execution directory.
  const isFree = (id: string): boolean =>
    host.projects().some((p) => p.id === id && p.kind === "agent_home");
  const groups = (): ConversationSummary[] => [
    ...taskGroups(host.conversations(), pickedProject() || undefined),
    ...taskFreeChats(host.conversations(), isFree),
  ];
  const chosenConversation = (): string =>
    groups().some((entry) => entry.id === conversation()) ? conversation() : "";
  const selectedParent = (): BoardTaskView | undefined =>
    parent() ? host.tasks().find((task) => task.id === parent()) : undefined;
  const effectiveGroup = (): ConversationSummary | undefined => {
    const chosenId = chosenConversation() || selectedParent()?.conversationId;
    return chosenId !== undefined && chosenId !== null && chosenId !== ""
      ? host.conversations().find((entry) => entry.id === chosenId)
      : undefined;
  };
  const shownProjectId = (): string => {
    const conv = host
      .conversations()
      .find((entry) => entry.id === chosenConversation());
    if (conv) {
      const found = host
        .projects()
        .find((entry) => entry.id === conv.projectId);
      if (found && found.kind !== "agent_home") {
        return found.id;
      }
    }
    return pickedProject();
  };
  const free = (): boolean => isFree(effectiveGroup()?.projectId ?? "");
  const directories = createDirectoryChoice(
    () => host.projects().find((p) => p.id === shownProjectId()),
    () => (free() ? undefined : effectiveGroup()?.directoryIds),
  );
  const activeProject = (): ProjectView | undefined => {
    const projectId =
      selectedParent()?.projectId ??
      (free()
        ? shownProjectId()
        : (effectiveGroup()?.projectId ?? shownProjectId()));
    if (!projectId) {
      return undefined;
    }
    const found = host.projects().find((entry) => entry.id === projectId);
    return found && found.kind !== "agent_home" ? found : undefined;
  };
  const isGitProject = (): boolean => activeProject()?.mode === "git";
  const branch = createBranchName(
    () =>
      host.can("tasks.create") &&
      gitTarget(
        activeProject(),
        selectedParent()?.directoryIds ?? directories.ids(),
      ),
  );
  const boundMachinesOfActive = (): Set<string> =>
    new Set((activeProject()?.checkouts ?? []).map((one) => one.machineId));
  const projectMachineId = (): string | undefined => {
    const proj = activeProject();
    if (!proj) {
      return undefined;
    }
    if (proj.mode === "git") {
      const parentMachine = selectedParent()?.machineId ?? "";
      if (parentMachine !== "") {
        return parentMachine;
      }
      const online = hostChoices().flatMap((choice) =>
        choice.up && choice.machineId !== undefined && choice.machineId !== ""
          ? [choice.machineId]
          : [],
      );
      return (
        pickedMachine() ||
        preferredCheckoutMachine(proj, online) ||
        host.primaryId()
      );
    }
    return proj.machineId ?? undefined;
  };
  const gitMachineBound = (): boolean => {
    const proj = activeProject();
    const mid = projectMachineId();
    if (!proj || proj.mode !== "git" || mid === undefined || mid === "") {
      return true;
    }
    const primaryRepoId = proj.repos?.[0]?.id;
    if (primaryRepoId === undefined || primaryRepoId === "") {
      return false;
    }
    return (proj.checkouts ?? []).some(
      (one) => one.machineId === mid && one.repoId === primaryRepoId,
    );
  };
  const machineLabel = (machineId: string | undefined): string => {
    if (machineId === undefined || machineId === "") {
      return "";
    }
    return (
      hostChoices().find((one) => one.machineId === machineId)?.name ??
      host.names.machine?.(machineId) ??
      machineId
    );
  };
  const eligiblePeople = (): AgentView[] => {
    const machineId = projectMachineId();
    // The bot's own agent does not limit who does the task: anyone on that machine.
    return host
      .people()
      .filter((entry) =>
        agentAllowedOnMachine(entry, machineId, host.primaryId()),
      );
  };
  const executor = (): string => {
    const candidates = eligiblePeople();
    const picked = agent();
    if (picked && candidates.some((entry) => entry.id === picked)) {
      return picked;
    }
    if (picked && host.can("agents.resolveRuntime")) {
      return "";
    }
    if (host.can("agents.resolveRuntime")) {
      const proj = activeProject();
      const mid = projectMachineId();
      const preferred =
        proj?.mode === "git" && mid !== undefined && mid !== ""
          ? proj.machineConfigs?.find((c) => c.machineId === mid)
              ?.defaultAgentId
          : undefined;
      return preferred !== undefined && preferred !== null && preferred !== ""
        ? (candidates.find((entry) => entry.id === preferred)?.id ?? "")
        : "";
    }
    if (free()) {
      const bound = leaderOf(effectiveGroup() ?? { stewardId: null });
      return !picked &&
        bound !== null &&
        bound !== "" &&
        candidates.some((one) => one.id === bound)
        ? bound
        : "";
    }
    return candidates[0]?.id || "";
  };
  /** What a task can wait for or belong to: the project's own, when it is made for a project. */
  const tasks = (): BoardTaskView[] =>
    host
      .tasks()
      .filter(
        (task) =>
          task.status !== "cancelled" &&
          (!pickedProject() || task.projectId === pickedProject()),
      );
  /** Swarm tasks remain leaf tasks and cannot be chosen as a parent task. */
  const parentCandidates = (): BoardTaskView[] =>
    tasks().filter((task) => task.executionMode !== "swarm");
  const titleOf = (id: string): string =>
    host.tasks().find((task) => task.id === id)?.title ?? "";
  const titleField = createFieldValidation(() =>
    title().trim() ? undefined : uiText("newTaskTitlePlaceholder"),
  );
  const description = createDescription({
    text: "",
    onSubmit: () => void save(),
  });
  /**
   * A property's box: one line for its value, filling the row so every box lines up under the
   * last, as the title and the description do.
   */
  const box = (): {
    height: 32 | 44;
    flexGrow: number;
    flexShrink: number;
    minWidth: number;
  } => ({
    height: props.phone ? control.touch : control.lg,
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
  });
  const ready = (): boolean =>
    (!!parent() ||
      (isGitProject() ? gitMachineBound() : directories.valid())) &&
    (!free() || !!parent() || !!shownProjectId()) &&
    !!title().trim() &&
    !!executor() &&
    branch.valid() &&
    !busy() &&
    !description.tooLong();
  function selectConversation(id: string): void {
    conversation.set(id);
    if (free()) {
      agent.set("");
    }
    if (!id) {
      return;
    }
    const item = host.conversations().find((entry) => entry.id === id);
    if (!item) {
      return;
    }
    const found = host.projects().find((entry) => entry.id === item.projectId);
    if (found && found.kind !== "agent_home") {
      pickedProject.set(found.id);
    }
  }
  function selectProject(id: string): void {
    pickedProject.set(id);
    pickedMachine.set("");
    agent.set("");
    const current = chosenConversation();
    if (!current) {
      return;
    }
    const conv = host.conversations().find((entry) => entry.id === current);
    if (conv && !free() && conv.projectId !== id) {
      conversation.set("");
    }
  }
  function clearProject(): void {
    pickedProject.set("");
    pickedMachine.set("");
    if (!free()) {
      conversation.set("");
    }
  }
  async function save(): Promise<void> {
    titleField.reveal();
    branch.reveal();
    if (!ready()) {
      return;
    }
    busy.set(true);
    const text = description.read();
    const requested = start() === "backlog" ? "backlog" : "todo";
    const submission = prepareTaskSubmission(
      host,
      text,
      description.pendingFiles(),
      requested,
    );
    const convId = chosenConversation();
    const projId = convId && !free() ? "" : shownProjectId();
    const gitMachine = isGitProject() ? projectMachineId() : undefined;
    const args = {
      parent: parent() || undefined,
      tasks: [
        {
          title: title().trim(),
          ...branch.args(),
          description: text,
          assignee: executor(),
          ...(review() && host.can("tasks.skipBugReview")
            ? { bugReview: review() }
            : {}),
          dependsOn: waitsFor().map((task) => ({ task })),
        },
      ],
      status: submission.initialStatus,
      ...(projId ? { projectId: projId } : {}),
      ...(gitMachine !== undefined && gitMachine !== ""
        ? { machineId: gitMachine }
        : {}),
      ...(!parent() && !isGitProject() ? directories.args() : {}),
      conversationId: convId || undefined,
    };
    // Losing a reply must not turn the next press of Create into a new task.
    const payload = JSON.stringify(args);
    if (retry?.payload !== payload) {
      retry = { payload, id: crypto.randomUUID() };
    }
    const clientMutationId = retry.id;
    const result = await host.action(() =>
      host.call<TaskResults["create"]>("tasks", "create", {
        ...args,
        clientMutationId,
      }),
    );
    const made = result?.tasks[0];
    const missing = made ? await submission.finish(made.id) : 0;
    busy.set(false);
    if (made) {
      retry = undefined;
      props.onClose();
      props.onOpen(made.id);
      if (missing > 0) {
        showToast({
          title: uiText(
            missing === 1 ? "taskPictureNotSent" : "taskPicturesNotSent",
            { count: missing },
          ),
          tone: "warning",
        });
      }
    }
  }
  const projectName = (): string =>
    projects().find((entry) => entry.id === shownProjectId())?.name ?? "";
  const groupName = (): string =>
    groups().find((entry) => entry.id === chosenConversation())?.name ?? "";
  return (
    <Modal
      title={uiText("newTask")}
      width={dialogWidth.lg}
      phone={props.phone}
      compact={!props.phone}
      onClose={props.onClose}
    >
      <SmoothScroll
        style={{ flexShrink: 1 }}
        contentStyle={
          props.phone
            ? { padding: space[16], gap: space[12] }
            : { paddingTop: space[16], gap: space[12] }
        }
      >
        <View style={{ gap: space[12] }}>
          <FormField label={uiText("title")} error={titleField.error()}>
            <Field
              label={uiText("title")}
              placeholder={uiText("newTaskTitlePlaceholder")}
              value={title()}
              invalid={Boolean(titleField.error())}
              onBlur={titleField.reveal}
              onChange={title.set}
              style={{
                height: control.lg,
                paddingHorizontal: space[12],
                ...textStyle(type("small")),
                borderColor: c().strong,
              }}
            />
          </FormField>
          <FormField label={uiText("description")}>
            <DescriptionBox
              description={description}
              label={uiText("description")}
              placeholder={uiText("newTaskDescriptionPlaceholder")}
              phone={props.phone}
            />
          </FormField>
          <BranchNameField branch={branch} />
        </View>
        <View style={{ gap: space[8], flexShrink: 0 }}>
          <NewTaskRow label={uiText("newTaskStart")}>
            <ActionMenu
              label={uiText("newTaskStart")}
              value={uiText(
                start() === "backlog" ? "backlogFirst" : "whenReady",
              )}
              popupWidth={propertyMenuWidth}
              triggerStyle={box()}
            >
              <ActionItem
                label={uiText("whenReady")}
                checked={start() === "ready"}
                onSelect={() => {
                  start.set("ready");
                }}
              />
              <ActionItem
                label={uiText("backlogFirst")}
                checked={start() === "backlog"}
                onSelect={() => {
                  start.set("backlog");
                }}
              />
            </ActionMenu>
          </NewTaskRow>
          <NewTaskRow label={uiText("executor")}>
            <If
              when={host.can("agents.resolveRuntime")}
              else={
                <ActionMenu
                  label={uiText("executor")}
                  value={host.agent(executor())?.name ?? uiText("notSet")}
                  valueTone={executor() ? undefined : "muted"}
                  truncateValue
                  popupWidth={propertyMenuWidth}
                  triggerStyle={box()}
                  empty={
                    eligiblePeople().length
                      ? undefined
                      : uiText("noAgentsToPick")
                  }
                >
                  <Each of={eligiblePeople()} key={(entry) => entry.id}>
                    {(entry) => (
                      <ActionItem
                        label={entry().name}
                        checked={executor() === entry().id}
                        onSelect={() => {
                          agent.set(entry().id);
                        }}
                      />
                    )}
                  </Each>
                </ActionMenu>
              }
            >
              <RuntimeButton
                purpose="worker"
                current={executor()}
                machineId={projectMachineId()}
                disabled={(projectMachineId() ?? "") === "" || busy()}
                phone={props.phone}
                onSelect={agent.set}
              />
            </If>
          </NewTaskRow>
          <If
            when={free() && ((!parent() && !shownProjectId()) || !executor())}
          >
            <Label variant="small" tone="warning">
              {uiText("channelsProject")}
            </Label>
          </If>
          <If when={host.can("tasks.skipBugReview")}>
            <NewTaskRow label={uiText("bugReview")}>
              <BugReviewPicker
                phone={props.phone}
                machineId={projectMachineId()}
                value={review()}
                disabled={busy()}
                onChange={review.set}
              />
            </NewTaskRow>
          </If>
          <NewTaskRow label={uiText("newTaskProject")}>
            <ActionMenu
              label={uiText("newTaskProject")}
              value={projectName() || uiText("notSet")}
              valueTone={projectName() ? undefined : "muted"}
              truncateValue
              popupWidth={propertyMenuWidth}
              triggerStyle={box()}
              empty={projects().length ? undefined : uiText("noProjectsToPick")}
            >
              <ActionItem
                label={uiText("none")}
                checked={!shownProjectId()}
                onSelect={clearProject}
              />
              <Each of={projects()} key={(entry) => entry.id}>
                {(entry) => (
                  <ActionItem
                    label={entry().name}
                    checked={shownProjectId() === entry().id}
                    onSelect={() => {
                      selectProject(entry().id);
                    }}
                  />
                )}
              </Each>
            </ActionMenu>
          </NewTaskRow>
          <If when={isGitProject() && !parent()}>
            <NewTaskRow label={uiText("taskMachine")}>
              <ActionMenu
                label={uiText("taskMachine")}
                value={
                  machineLabel(projectMachineId()) || uiText("taskMachinePick")
                }
                valueTone={
                  (projectMachineId() ?? "") !== "" ? undefined : "muted"
                }
                truncateValue
                popupWidth={propertyMenuWidth}
                triggerStyle={box()}
              >
                <Each
                  of={hostChoices().filter(
                    (one) => one.machineId !== undefined,
                  )}
                  key={(entry) => entry.machineId!}
                >
                  {(entry) => {
                    const bound = (): boolean =>
                      (entry().machineId ?? "") !== ""
                        ? boundMachinesOfActive().has(entry().machineId!)
                        : false;
                    return (
                      <ActionItem
                        label={entry().name}
                        detail={
                          !entry().up
                            ? uiText("gitMachineOffline")
                            : bound()
                              ? ""
                              : uiText("gitMachineUnbound")
                        }
                        checked={projectMachineId() === entry().machineId}
                        onSelect={() => {
                          if ((entry().machineId ?? "") === "") {
                            return;
                          }
                          pickedMachine.set(entry().machineId!);
                          agent.set("");
                        }}
                      />
                    );
                  }}
                </Each>
              </ActionMenu>
            </NewTaskRow>
          </If>
          <If
            when={
              isGitProject() &&
              !parent() &&
              !gitMachineBound() &&
              projectMachineId()
            }
          >
            <Callout
              tone="warning"
              title={uiText("taskMachineUnboundNote", {
                name: machineLabel(projectMachineId()),
              })}
              actions={
                <Button
                  label={uiText("taskMachineSetupAction", {
                    name: machineLabel(projectMachineId()),
                  })}
                  tone="primary"
                  size={props.phone ? control.touch : control.sm}
                  onPress={() => {
                    preparingCheckout.set(true);
                  }}
                />
              }
            />
          </If>
          <If when={!parent() && !isGitProject() && directories.visible()}>
            <NewTaskRow label={uiText("workingDirectories")}>
              <DirectoryPicker choice={directories} phone={props.phone} />
            </NewTaskRow>
          </If>
          <If
            when={
              preparingCheckout() &&
              activeProject() &&
              activeProject()!.repos?.[0] &&
              projectMachineId()
            }
          >
            <GitCheckoutDialog
              project={activeProject()!}
              repo={activeProject()!.repos![0]!}
              machineId={projectMachineId()!}
              phone={props.phone}
              onBound={() => {
                preparingCheckout.set(false);
              }}
              onClose={() => {
                preparingCheckout.set(false);
              }}
            />
          </If>
          <NewTaskRow label={uiText("newTaskIn")}>
            <ActionMenu
              label={uiText("newTaskIn")}
              value={groupName() || uiText("notSet")}
              valueTone={chosenConversation() ? undefined : "muted"}
              truncateValue
              popupWidth={propertyMenuWidth}
              triggerStyle={box()}
            >
              <ActionItem
                label={uiText("none")}
                checked={!chosenConversation()}
                onSelect={() => {
                  conversation.set("");
                }}
              />
              <Each of={groups()} key={(entry) => entry.id}>
                {(entry) => (
                  <ActionItem
                    label={entry().name}
                    checked={chosenConversation() === entry().id}
                    onSelect={() => {
                      selectConversation(entry().id);
                    }}
                  />
                )}
              </Each>
            </ActionMenu>
          </NewTaskRow>
          <NewTaskRow label={uiText("taskWaitsForLabel")}>
            <ActionMenu
              label={uiText("taskWaitsForLabel")}
              value={
                waitsFor().length
                  ? waitsFor().map(titleOf).join(", ")
                  : uiText("notSet")
              }
              valueTone={waitsFor().length ? undefined : "muted"}
              truncateValue
              popupWidth={propertyMenuWidth}
              triggerStyle={box()}
              empty={tasks().length ? undefined : uiText("noTasksToWaitFor")}
            >
              <Each of={tasks()} key={(task) => task.id}>
                {(task) => (
                  <ActionItem
                    label={`#${task().number} ${task().title}`}
                    checked={waitsFor().includes(task().id)}
                    onSelect={() => {
                      waitsFor.update((ids) =>
                        ids.includes(task().id)
                          ? ids.filter((id) => id !== task().id)
                          : [...ids, task().id],
                      );
                    }}
                  />
                )}
              </Each>
            </ActionMenu>
          </NewTaskRow>
          <NewTaskRow label={uiText("taskBelongsTo")}>
            <ActionMenu
              label={uiText("taskBelongsTo")}
              value={parent() ? titleOf(parent()) : uiText("notSet")}
              valueTone={parent() ? undefined : "muted"}
              truncateValue
              popupWidth={propertyMenuWidth}
              triggerStyle={box()}
            >
              <ActionItem
                label={uiText("none")}
                checked={!parent()}
                onSelect={() => {
                  parent.set("");
                }}
              />
              <Each of={parentCandidates()} key={(task) => task.id}>
                {(task) => (
                  <ActionItem
                    label={`#${task().number} ${task().title}`}
                    checked={parent() === task().id}
                    onSelect={() => {
                      parent.set(task().id);
                    }}
                  />
                )}
              </Each>
            </ActionMenu>
          </NewTaskRow>
        </View>
        <View
          style={{
            ...row,
            gap: space[8],
            justifyContent: "flex-end",
            flexShrink: 0,
          }}
        >
          <Button label={uiText("cancel")} onPress={props.onClose} />
          <Button
            label={uiText("newTaskCreate")}
            tone="primary"
            shortcut={props.phone ? undefined : shortcuts.modEnter}
            disabled={!ready() && !busy()}
            busy={busy()}
            onPress={() => void save()}
          />
        </View>
      </SmoothScroll>
    </Modal>
  );
}

/** A property: its name, then the box that opens its menu on the value. */
function NewTaskRow(props: {
  label: string;
  children: JSX.Element;
}): JSX.Element {
  return (
    <View
      style={{ ...row, alignItems: "center", gap: space[12], width: "100%" }}
    >
      <Label
        variant="small"
        tone="mutedInk"
        lines={1}
        style={{ width: rowLabelWidth, flexShrink: 0 }}
      >
        {props.label}
      </Label>
      {props.children}
    </View>
  );
}
