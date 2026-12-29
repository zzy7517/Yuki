import { BugReviewPicker } from "../tasks/bug-review-picker";
import {
  BranchNameField,
  createBranchName,
  gitTarget,
} from "../tasks/branch-name";
import { RuntimeButton } from "../settings/agents/runtime";
import {
  type BoardTaskView,
  type MessageView,
  type TaskDraftData,
  type TaskDraftStatus,
  type TaskResults,
  draftStatus,
  type AgentView,
} from "@yuki/client-contracts";
import {
  Banner,
  Descriptions,
  FormField,
  ActionItem,
  ActionMenu,
  Button,
  Caption,
  colors,
  dialogWidth,
  Field,
  grow,
  Label,
  Modal,
  row,
  SmoothScroll,
  textFaces,
  textStyle,
  border,
  control,
  space,
  Segmented,
} from "../../ui";

import { cleanup, signal, View, windowSize, type JSX } from "nsh";

import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { shortcuts } from "../../ui/behaviors";
import { agentAllowedOnMachine } from "../../services/agent-machine";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import { prepareTaskSubmission } from "../../services/upload-queue";
import { dispatchLabel } from "../tasks/dispatch";
import { createDescription, DescriptionBox } from "../tasks/description-box";

import { draftTitle } from "./draft-title";

/** The executor select's width, as the new-task form's is. */
const executorWidth = 116;

/** The confirm dialog's height off phones (a phone gives it the whole page). */
const dialogHeight = "85%";

/** A task's title as a toast's second line: long ones are cut. */
const TOAST_TITLE_MAX = 80;
function toastTitle(title: string): string {
  const line = title.replaceAll(/\s+/gu, " ").trim();
  return line.length > TOAST_TITLE_MAX
    ? `${line.slice(0, TOAST_TITLE_MAX - 1).trimEnd()}…`
    : line;
}

/**
 * The form behind a draft's "Edit and confirm": the agent's
 * title, description and status, editable, and where it will run. Closing it in
 * any way leaves the draft as it was; only its confirm button creates the task.
 * Once the task is made the form closes and a toast names it; a confirmation
 * that fails keeps the form, with what was typed, and says why.
 */
export function TaskDraftDetail(props: {
  message: MessageView;
  /**
   * Every project the group is bound to, the first first, by name: the task is made in each of
   * them, so each is named. Absent when the host has not said what projects there are.
   */
  projectNames?: string[];
  phone: boolean;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const color = colors();
  const type = textFaces();
  const data = (): Partial<TaskDraftData> => props.message.data;
  const initialTitle =
    typeof props.message.data.title === "string"
      ? props.message.data.title
      : props.message.text;
  const title = signal(initialTitle.trim());
  const branch = createBranchName(() => {
    if (!host.can("tasks.confirmDraft")) {
      return false;
    }
    const parent = host.tasks().find((one) => one.id === data().parentId);
    const chat = host.conversation(props.message.conversationId);
    const projectId = data().projectId;
    const id = projectId ?? parent?.projectId ?? chat?.projectId;
    const target = host.projects().find((project) => project.id === id);
    const ids =
      projectId !== undefined && projectId !== ""
        ? undefined
        : (parent?.directoryIds ?? chat?.directoryIds);
    return gitTarget(target, ids);
  }, data().branchSlug);
  const status = signal<TaskDraftStatus>(draftStatus(data()));
  // Who does the work, as the draft proposed it: what a reader of a draft may still want to change
  // before it is a task (the executor is not fixed until then).
  const assignee = signal<string>(
    data().assignee ?? props.message.agentId ?? "",
  );
  const review = signal<
    import("@yuki/client-contracts").TaskBugReviewSpec | undefined
  >(data().bugReview);
  const override = signal<string | null>(data().modelOverride ?? null);
  /** The machines the draft's projects are on: who can run the task has to run on every one of them. */
  const projectMachineIds = (): string[] => {
    const machine = data().dispatch && host.agent(data().assignee)?.machineId;
    if (typeof machine === "string") {
      return [machine];
    }
    const projects = host.projects();
    const parent = host.tasks().find((one) => one.id === data().parentId);
    if (
      (data().projectId ?? "") === "" &&
      parent?.machineId !== undefined &&
      parent.machineId !== null &&
      parent.machineId !== ""
    ) {
      return [parent.machineId];
    }
    const explicit = data().projectId ?? parent?.projectId;
    if (typeof explicit === "string" && explicit !== "") {
      const target = projects.find(
        (entry) => entry.id === explicit && entry.kind !== "agent_home",
      );
      return target?.machineId !== undefined &&
        target.machineId !== null &&
        target.machineId !== ""
        ? [target.machineId]
        : [];
    }
    const conversation = host.conversation(props.message.conversationId);
    if (conversation === undefined) {
      return [];
    }
    const ids = conversation.projectIds ?? [conversation.projectId];
    const machines = new Set<string>();
    for (const id of ids) {
      const project = projects.find(
        (entry) => entry.id === id && entry.kind !== "agent_home",
      );
      if (
        project?.machineId !== undefined &&
        project.machineId !== null &&
        project.machineId !== ""
      ) {
        machines.add(project.machineId);
      }
    }
    return [...machines];
  };
  /**
   * Who may be given the work: any agent that runs on the machine of every project in this chat,
   * in this chat or not. The one the draft names stays in the list even when the page cannot vouch
   * for it, so a choice is never silently swapped for another.
   */
  const candidates = (): AgentView[] => {
    const machines = projectMachineIds();
    const people = host
      .people()
      .filter((entry) =>
        machines.length === 0
          ? true
          : machines.every((machineId) =>
              agentAllowedOnMachine(entry, machineId, host.primaryId()),
            ),
      );
    const chosen = assignee();
    if (chosen === "" || people.some((entry) => entry.id === chosen)) {
      return people;
    }
    const named = host.agent(chosen);
    return named === undefined ? people : [named, ...people];
  };
  const assigneeName = (): string => {
    const id = assignee();
    if (id === "") {
      return uiText("unassigned");
    }
    return host.state().missing.agents
      ? id
      : (host.agentDisplay(id)?.name ?? id);
  };
  const busy = signal(false);
  /** Why the last confirmation failed, in the host's words. */
  const failure = signal("");
  // The row can become the task's card before the reply comes; the
  // conversation closes the form then, and the reply only adds the toast.
  let open = true;
  cleanup(() => {
    open = false;
  });
  const discarded = (): boolean => data().discarded === true;
  const pending = (): boolean => !discarded();
  const description = createDescription({
    text: data().description ?? "",
    agents: () =>
      [data().assignee, props.message.agentId].filter(
        (id): id is string => id !== undefined && id !== null && id !== "",
      ),
    onSubmit: () => void confirm(),
  });
  const canConfirm = (): boolean =>
    pending() &&
    Boolean(title().trim()) &&
    branch.valid() &&
    !description.tooLong() &&
    !busy() &&
    // A host that cannot decide a draft has nothing to confirm it with.
    host.can("tasks.confirmDraft") &&
    host.state().status === "open";
  async function confirm(): Promise<void> {
    branch.reveal();
    if (!canConfirm()) {
      return;
    }
    busy.set(true);
    failure.set("");
    const text = description.read();
    const requested = status();
    const submission = prepareTaskSubmission(
      host,
      text,
      description.pendingFiles(),
      requested,
    );
    let result: TaskResults["confirmDraft"];
    try {
      result = await host.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        {
          conversationId: props.message.conversationId,
          messageId: props.message.id,
          edits: {
            title: title().trim(),
            ...branch.args(),
            description: text,
            status: submission.initialStatus,
            ...(host.can("tasks.skipBugReview") &&
            (review() || data().bugReview)
              ? { bugReview: review() ?? null }
              : {}),
            // Who does it, as the form now shows it: the draft's own is kept when untouched.
            ...(assignee() === "" ? {} : { assignee: assignee() }),
            ...((override() ?? "") !== "" || (data().modelOverride ?? "") !== ""
              ? { modelOverride: override() }
              : {}),
            ...((data().projectId ?? "") !== ""
              ? { projectId: data().projectId }
              : {}),
          },
        },
      );
    } catch (problem) {
      busy.set(false);
      failure.set(problemText(problem));
      return;
    }
    const { task } = result;
    const missing = await submission.finish(task.id);
    busy.set(false);
    showToast({
      title: uiText(
        missing === 0 && requested === "backlog" && task.status === "backlog"
          ? "draftBackloggedToast"
          : "draftCreatedToast",
        { number: task.number },
      ),
      body: toastTitle(task.title),
    });
    if (missing > 0) {
      showToast({
        title: uiText(
          missing === 1 ? "taskPictureNotSent" : "taskPicturesNotSent",
          { count: missing },
        ),
        tone: "warning",
      });
    }
    if (open) {
      props.onClose();
    }
  }
  /** A row of a project the task targets: explicit cross-project target when set, else the group's. */
  const execution = (): { label: string; value: string }[] => {
    const explicit = data().projectId;
    const names =
      typeof explicit === "string" && explicit !== ""
        ? [host.projectDisplay(explicit)?.name ?? explicit]
        : (props.projectNames ?? []);
    const items = names.map((name, at) => ({
      label:
        at === 0 ? uiText(names.length > 1 ? "draftProjects" : "project2") : "",
      value: name,
    }));
    if (data().executionMode === "swarm") {
      items.push({
        label: uiText("taskExecutionMode"),
        value: uiText("swarmModeBadge"),
      });
    }
    const dispatch = data().dispatch;
    if (dispatch) {
      items.push({ label: uiText("executor"), value: dispatchLabel(dispatch) });
    }
    const reviewer = data().bugReviewDispatch;
    if (reviewer && review()?.tier === reviewer.tier) {
      items.push({
        label: uiText("bugReview"),
        value: dispatchLabel(reviewer),
      });
    }
    const base = data().base;
    if (base !== undefined && base !== "") {
      items.push({ label: uiText("draftBase"), value: base });
    }
    return items;
  };
  const taskName = (id: string): string => {
    if (host.missing("tasks")) {
      return id;
    }
    const task =
      host.tasks().find((task) => task.id === id) ??
      host
        .list<BoardTaskView>("tasks", "archived")
        .find((task) => task.id === id);
    return task ? `#${task.number} ${task.title}` : id;
  };
  const input = {
    paddingHorizontal: space[12],
    ...textStyle(type("small")),
    borderColor: color().strong,
  };
  return (
    <Modal
      title={uiText("draftConfirmTitle")}
      width={Math.min(dialogWidth.lg, windowSize().width - 32)}
      height={props.phone ? "100%" : dialogHeight}
      phone={props.phone}
      phonePage={props.phone}
      overPhoneNavigation
      modalFocus
      onClose={props.onClose}
    >
      <If when={host.state().status !== "open"}>
        <Banner tone="warning" text={uiText("connectionLostReconnecting")} />
      </If>
      <SmoothScroll
        ref={(node) => {
          queueMicrotask(() => {
            node.focus();
          });
        }}
        role="region"
        focusable
        accessibilityLabel={draftTitle(props.message)}
        style={grow}
      >
        <View
          style={{
            padding: props.phone ? space[16] : space[20],
            gap: space[16],
          }}
        >
          <If
            when={pending()}
            else={
              <View role="alert">
                <Label>
                  {uiText(
                    data().autoHandled === "timeout"
                      ? "draftDiscardedAuto"
                      : "draftDiscarded",
                  )}
                </Label>
              </View>
            }
          >
            <Label variant="small" tone="muted">
              {uiText("draftConfirmHint")}
            </Label>
            <FormField label={uiText("title")}>
              <Field
                label={uiText("title")}
                placeholder={uiText("draftNoTitle")}
                value={title()}
                maxLength={200}
                onChange={title.set}
                style={{ ...input, height: control.lg }}
              />
            </FormField>
            <FormField label={uiText("description")}>
              <DescriptionBox
                description={description}
                label={uiText("description")}
                placeholder={uiText("draftNoDescription")}
                phone={props.phone}
              />
            </FormField>
            <BranchNameField branch={branch} />
            <FormField label={uiText("status")}>
              <View style={{ ...row }}>
                <Segmented
                  options={[
                    { value: "todo", label: uiText("draftStartNow") },
                    { value: "backlog", label: uiText("backlog") },
                  ]}
                  value={status()}
                  onChange={status.set}
                />
              </View>
              <Label variant="small" tone="muted">
                {uiText(
                  status() === "backlog" ? "draftToBacklog" : "draftToDo",
                )}
              </Label>
            </FormField>
            <FormField label={uiText("executor")}>
              <View style={{ ...row }}>
                <If
                  when={host.can("agents.resolveRuntime")}
                  else={
                    <ActionMenu
                      label={uiText("executor")}
                      value={assigneeName()}
                      truncateValue
                      triggerStyle={{
                        minWidth: executorWidth,
                        maxWidth: "100%",
                        height: props.phone ? control.touch : control.md,
                        paddingHorizontal: space[8],
                      }}
                      empty={
                        candidates().length
                          ? undefined
                          : uiText("noAgentsToPick")
                      }
                    >
                      <Each of={candidates()} key={(entry) => entry.id}>
                        {(entry) => (
                          <ActionItem
                            label={entry().name}
                            checked={assignee() === entry().id}
                            onSelect={() => {
                              assignee.set(entry().id);
                            }}
                          />
                        )}
                      </Each>
                    </ActionMenu>
                  }
                >
                  <RuntimeButton
                    purpose="worker"
                    modelOverride={override() ?? undefined}
                    disabled={busy() || projectMachineIds().length !== 1}
                    current={assignee()}
                    machineId={projectMachineIds()[0]}
                    phone={props.phone}
                    onSelect={(id) => {
                      assignee.set(id);
                      override.set(null);
                    }}
                  />
                </If>
              </View>
            </FormField>
            <If when={host.can("tasks.skipBugReview")}>
              <FormField label={uiText("bugReview")}>
                <BugReviewPicker
                  phone={props.phone}
                  machineId={
                    projectMachineIds()[0] ??
                    host.agent(assignee())?.machineId ??
                    host.primaryId()
                  }
                  value={review()}
                  disabled={busy()}
                  onChange={review.set}
                />
              </FormField>
            </If>
            <If when={execution().length}>
              <View style={{ gap: space[4] }}>
                <Caption text={uiText("draftExecution")} />
                <Descriptions items={execution()} />
              </View>
            </If>
            <If when={data().dependsOn?.length}>
              <View style={{ gap: space[4] }}>
                <Caption text={uiText("dependencies")} />
                <Each of={data().dependsOn ?? []} key={(edge) => edge.taskId}>
                  {(edge) => (
                    <Label variant="small">
                      {taskName(edge().taskId)} ·{" "}
                      {uiText(
                        edge().requireDone
                          ? "draftRequireDone"
                          : "draftAllowReview",
                      )}
                    </Label>
                  )}
                </Each>
              </View>
            </If>
            <If when={data().parentId}>
              {(id) => (
                <Descriptions
                  items={[
                    { label: uiText("draftParent"), value: taskName(id()) },
                  ]}
                />
              )}
            </If>
          </If>
        </View>
      </SmoothScroll>
      <If when={failure()}>
        {(reason) => (
          <Banner
            tone="danger"
            text={uiText("draftConfirmFailed", { reason: reason() })}
            style={{
              paddingHorizontal: props.phone ? space[16] : space[20],
              borderTopWidth: border.hair,
              borderBottomWidth: 0,
            }}
          />
        )}
      </If>
      <View
        style={{
          ...row,
          gap: space[8],
          justifyContent: "flex-end",
          paddingVertical: space[12],
          paddingHorizontal: props.phone ? space[16] : space[20],
          borderTopWidth: 1,
          borderColor: color().border,
          flexShrink: 0,
        }}
      >
        <Button
          label={uiText("cancel")}
          tone="ghost"
          exit
          onPress={props.onClose}
        />
        <If when={pending()}>
          <Button
            label={
              status() === "backlog"
                ? uiText("newTaskCreate")
                : uiText("confirmAndStart")
            }
            tone="primary"
            shortcut={props.phone ? undefined : shortcuts.modEnter}
            disabled={!canConfirm() && !busy()}
            busy={busy()}
            onPress={() => void confirm()}
          />
        </If>
      </View>
    </Modal>
  );
}
