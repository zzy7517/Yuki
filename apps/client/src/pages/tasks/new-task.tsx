import { RuntimeButton } from "../settings/agents/runtime";
import { DirectoryPicker } from "../projects/directories";
import { createDirectoryChoice } from "../projects/directory-choice";
import type { TaskResults } from "@eta/client-contracts";
import type { JSX } from "nsh";
import { signal, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  dialogWidth,
  Field,
  Label,
  Modal,
  row,
  textFaces,
  textStyle,
} from "../../components";
import { sendShortcut } from "../../components/eta-editor";
import { control, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { agentAllowedOnMachine } from "../../services/agent-machine";
import { leaderOf } from "../../services/conversation-kind";
import { useHost } from "../../services/host";
import { uploadTaskFiles } from "../../services/upload-queue";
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
}) {
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const title = signal("");
  const agent = signal("");
  const override = signal<string | null>(null);
  const conversation = signal(
    props.projectId ? "" : (props.conversation ?? ""),
  );
  const pickedProject = signal(props.projectId ?? "");
  const parent = signal("");
  const waitsFor = signal<string[]>([]);
  const start = signal<"ready" | "backlog">("ready");
  const busy = signal(false);
  const projects = () =>
    host
      .projects()
      .filter((item) => item.kind === "project" && !item.archived)
      .sort((a, b) => a.name.localeCompare(b.name));
  // A free chat may own a task without supplying its execution directory.
  const isFree = (id: string) =>
    host.projects().some((p) => p.id === id && p.kind === "agent_home");
  const groups = () => [
    ...taskGroups(host.conversations(), pickedProject() || undefined),
    ...taskFreeChats(host.conversations(), isFree),
  ];
  const chosenConversation = () =>
    groups().some((entry) => entry.id === conversation()) ? conversation() : "";
  const selectedParent = () =>
    parent() ? host.tasks().find((task) => task.id === parent()) : undefined;
  const effectiveGroup = () => {
    const chosenId = chosenConversation() || selectedParent()?.conversationId;
    return chosenId
      ? host.conversations().find((entry) => entry.id === chosenId)
      : undefined;
  };
  const shownProjectId = () => {
    const conv = host
      .conversations()
      .find((entry) => entry.id === chosenConversation());
    if (conv) {
      const found = host
        .projects()
        .find((entry) => entry.id === conv.projectId);
      if (found && found.kind !== "agent_home") return found.id;
    }
    return pickedProject();
  };
  const free = () => isFree(effectiveGroup()?.projectId ?? "");
  const directories = createDirectoryChoice(
    () => host.projects().find((p) => p.id === shownProjectId()),
    () => (free() ? undefined : effectiveGroup()?.directoryIds),
  );
  const projectMachineId = () => {
    const projectId =
      selectedParent()?.projectId ??
      (free()
        ? shownProjectId()
        : (effectiveGroup()?.projectId ?? shownProjectId()));
    if (!projectId) return undefined;
    const found = host.projects().find((entry) => entry.id === projectId);
    return found && found.kind !== "agent_home" ? found.machineId : undefined;
  };
  const eligiblePeople = () => {
    const machineId = projectMachineId();
    // The bot's own agent does not limit who does the task: anyone on that machine.
    return host
      .people()
      .filter((entry) =>
        agentAllowedOnMachine(entry, machineId, host.primaryId()),
      );
  };
  const executor = () => {
    const candidates = eligiblePeople();
    const picked = agent();
    if (picked && candidates.some((entry) => entry.id === picked))
      return picked;
    if (picked && host.can("agents.resolveRuntime")) return "";
    if (host.can("agents.resolveRuntime")) {
      const id = selectedParent()?.projectId ?? shownProjectId();
      const leader = host
        .projects()
        .find((project) => project.id === id)?.leaderAgentId;
      return candidates.find((entry) => entry.id === leader)?.id ?? "";
    }
    if (free()) {
      const bound = leaderOf(effectiveGroup() ?? { stewardId: null });
      return !picked && bound && candidates.some((one) => one.id === bound)
        ? bound
        : "";
    }
    return candidates[0]?.id || "";
  };
  /** What a task can wait for or belong to: the project's own, when it is made for a project. */
  const tasks = () =>
    host
      .tasks()
      .filter(
        (task) =>
          task.status !== "cancelled" &&
          (!pickedProject() || task.projectId === pickedProject()),
      );
  const titleOf = (id: string) =>
    host.tasks().find((task) => task.id === id)?.title ?? "";
  const description = createDescription({
    text: "",
    onSubmit: () => void save(),
  });
  /**
   * A property's box: one line for its value, filling the row so every box lines up under the
   * last, as the title and the description do.
   */
  const box = () => ({
    height: props.phone ? control.touch : control.lg,
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
  });
  const ready = () =>
    (!!parent() || directories.valid()) &&
    (!free() || !!parent() || !!shownProjectId()) &&
    !!title().trim() &&
    !!executor() &&
    !busy() &&
    !description.tooLong();
  function selectConversation(id: string) {
    conversation.set(id);
    if (free()) {
      agent.set("");
      override.set(null);
    }
    if (!id) return;
    const item = host.conversations().find((entry) => entry.id === id);
    if (!item) return;
    const found = host.projects().find((entry) => entry.id === item.projectId);
    if (found && found.kind !== "agent_home") pickedProject.set(found.id);
  }
  function selectProject(id: string) {
    pickedProject.set(id);
    const current = chosenConversation();
    if (!current) return;
    const conv = host.conversations().find((entry) => entry.id === current);
    if (conv && !free() && conv.projectId !== id) conversation.set("");
  }
  function clearProject() {
    pickedProject.set("");
    if (!free()) conversation.set("");
  }
  async function save() {
    if (!ready()) return;
    busy.set(true);
    const text = description.read();
    const pending = description.pendingFiles();
    const convId = chosenConversation();
    const projId = convId && !free() ? "" : shownProjectId();
    const result = await host.action(() =>
      host.call<TaskResults["create"]>("tasks", "create", {
        parent: parent() || undefined,
        tasks: [
          {
            title: title().trim(),
            description: text,
            assignee: executor(),
            ...(override() ? { modelOverride: override() } : {}),
            dependsOn: waitsFor().map((task) => ({ task })),
          },
        ],
        status: start() === "backlog" ? "backlog" : "todo",
        ...(projId ? { projectId: projId } : {}),
        ...(!parent() ? directories.args() : {}),
        conversationId: convId || undefined,
      }),
    );
    const made = result?.tasks[0];
    if (made && pending.length > 0) {
      try {
        const uploaded = await uploadTaskFiles(host, made.id, pending);
        await host.call("tasks", "update", {
          taskId: made.id,
          description: text,
          attachments: uploaded.map((file) => file.id),
        });
      } catch {
        // The task is made; its pictures can be added again from the page.
      }
    }
    busy.set(false);
    if (made) {
      props.onClose();
      props.onOpen(made.id);
    }
  }
  const projectName = () =>
    projects().find((entry) => entry.id === shownProjectId())?.name ?? "";
  const groupName = () =>
    groups().find((entry) => entry.id === chosenConversation())?.name ?? "";
  return (
    <Modal
      title={uiText("newTask")}
      width={dialogWidth.lg}
      phone={props.phone}
      compact={!props.phone}
      onClose={props.onClose}
    >
      <View
        style={
          props.phone
            ? { padding: space[16], gap: space[12] }
            : { paddingTop: space[16], gap: space[12] }
        }
      >
        <View style={{ gap: space[12] }}>
          <View style={{ gap: space[4] }}>
            <Label variant="caption">{uiText("title")}</Label>
            <Field
              label={uiText("title")}
              placeholder={uiText("newTaskTitlePlaceholder")}
              value={title()}
              onChange={title.set}
              style={{
                height: control.lg,
                paddingHorizontal: space[12],
                ...textStyle(type("small")),
                borderColor: c().strong,
              }}
            />
          </View>
          <View style={{ gap: space[4] }}>
            <Label variant="caption">{uiText("description")}</Label>
            <DescriptionBox
              description={description}
              label={uiText("description")}
              placeholder={uiText("newTaskDescriptionPlaceholder")}
              phone={props.phone}
            />
          </View>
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
                onSelect={() => start.set("ready")}
              />
              <ActionItem
                label={uiText("backlogFirst")}
                checked={start() === "backlog"}
                onSelect={() => start.set("backlog")}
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
                        onSelect={() => agent.set(entry().id)}
                      />
                    )}
                  </Each>
                </ActionMenu>
              }
            >
              <RuntimeButton
                purpose="worker"
                modelOverride={override() ?? undefined}
                onModel={(model) => {
                  agent.set(executor());
                  override.set(model);
                }}
                current={executor()}
                machineId={projectMachineId()}
                disabled={!projectMachineId() || busy()}
                phone={props.phone}
                onSelect={(id) => {
                  agent.set(id);
                  override.set(null);
                }}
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
                    onSelect={() => selectProject(entry().id)}
                  />
                )}
              </Each>
            </ActionMenu>
          </NewTaskRow>
          <If when={!parent() && directories.visible()}>
            <NewTaskRow label={uiText("workingDirectories")}>
              <DirectoryPicker choice={directories} phone={props.phone} />
            </NewTaskRow>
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
                onSelect={() => conversation.set("")}
              />
              <Each of={groups()} key={(entry) => entry.id}>
                {(entry) => (
                  <ActionItem
                    label={entry().name}
                    checked={chosenConversation() === entry().id}
                    onSelect={() => selectConversation(entry().id)}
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
                    onSelect={() =>
                      waitsFor.update((ids) =>
                        ids.includes(task().id)
                          ? ids.filter((id) => id !== task().id)
                          : [...ids, task().id],
                      )
                    }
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
                onSelect={() => parent.set("")}
              />
              <Each of={tasks()} key={(task) => task.id}>
                {(task) => (
                  <ActionItem
                    label={`#${task().number} ${task().title}`}
                    checked={parent() === task().id}
                    onSelect={() => parent.set(task().id)}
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
            shortcut={props.phone ? undefined : sendShortcut}
            disabled={!ready() && !busy()}
            busy={busy()}
            onPress={() => void save()}
          />
        </View>
      </View>
    </Modal>
  );
}

/** A property: its name, then the box that opens its menu on the value. */
function NewTaskRow(props: { label: string; children: JSX.Element }) {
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
