import type {
  BoardTaskDetail,
  BoardTaskStatus,
  CommentDelivery,
  ProjectView,
  ProjectWorkspace,
  TaskWorkspace,
} from "@eta/client-contracts";
import type { JSX, TextStyle } from "nsh";
import type { TaskDetailState } from "./task-detail-state";
import { MAX_ATTACHMENTS } from "@eta/client-contracts";
import { mentionLabel } from "@eta/client-contracts/composer-target";
import { cleanup, effect, signal, View } from "nsh";
import { MenuSeparator } from "nsh/base";
import {
  ActionMenu,
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  inCompact,
  Label,
  RailSection,
  row,
  SmoothScroll,
  textFaces,
} from "../../components";
import { CheckControl } from "../../components/check-control";
import {
  attachment,
  chatText,
  draft,
  limit,
  mention,
  openDocDraft,
  serialize,
  submitKeys,
} from "../../components/eta-editor";
import { MenuRow, touchScreen } from "../../components/menu";
import { Spinner } from "../../components/spinner";
import { StatusDot } from "../../components/status-dot";
import { densityDefaults } from "../../components/theme";
import { propertyHeight } from "../../components/rail-section";
import {
  avatar,
  control,
  icon,
  opacity,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { agentAllowedOnMachine } from "../../services/agent-machine";
import { workspacesOf } from "../../services/bindings";
import { useHost } from "../../services/host";
import { openCommentFiles } from "./comment-files";
import { ActorName } from "./creator";
import { taskMoment } from "./facts";
import { activeTaskRun, latestExecutorRun } from "./run-log";
import { statusName, TaskGlyph } from "./status";
import { StatusSelect } from "./status-select";
import { cardStyle } from "./page-bits";
import { TaskStepsBlock } from "./steps-block";
import { TaskQuestions } from "./task-questions";

/** The width of a rail row's label; what goes under its value starts there. */
const railLabelWidth = 88;

/** The comment box's foot, under the editor: `regular` is the chat composer's (composer.tsx). */
const footHeight = { compact: 28, regular: 32, phone: 40 } as const;

/** Where a task's comment draft is kept: its document, and beside it its finished uploads. */
const draftKey = (origin: string | undefined, taskId: string) =>
  `eta.task-comment.v1.${JSON.stringify([origin, taskId])}`;
const filesKey = (origin: string | undefined, taskId: string) =>
  `eta.task-comment-files.v1.${JSON.stringify([origin, taskId])}`;

/**
 * The comment box: the chat's text (`chatText`: Markdown as you type, code blocks, long pastes
 * folded) with `@` for the task's agents and a draft kept per task. Its keys are the chat's: ⏎ or
 * the Comment button posts, ⇧⏎ is a new line (in a list or a code block ⏎ is theirs, as in the
 * chat). No files: a task's comment carries text only.
 */
function useCommentEditor(
  state: TaskDetailState,
  origin: string | undefined,
  delivery: () => CommentDelivery,
  onSent: () => void,
) {
  const host = useHost();
  const { post, posting, task } = state;
  const store = openDocDraft(draftKey(origin, state.id));
  const files = openCommentFiles(filesKey(origin, state.id));
  const takesFiles = () => host.can("tasks.attach");
  const uploads = files.uploads(host, state.id);
  const files$ = attachment({ uploads, blocked: () => !takesFiles() });
  const limits = limit();
  const out = serialize(uploads);
  // Upload states change without the document changing: re-read them for the Comment button.
  effect(() => {
    files.queue.states();
    out.refresh();
  });
  // The task's own agents first (its executor, who ran in it, who spoke on it), then the others.
  const members = () => {
    const item = task();
    const projectId =
      item?.projectId ??
      (item?.conversationId
        ? host.conversation(item.conversationId)?.projectId
        : undefined);
    const project = projectId
      ? host.projects().find((entry) => entry.id === projectId)
      : undefined;
    const projectMachineId =
      project && project.kind !== "agent_home" ? project.machineId : undefined;
    const own = new Set<string>();
    if (item?.assigneeAgentId) own.add(item.assigneeAgentId);
    for (const run of item?.runs ?? []) if (run.agentId) own.add(run.agentId);
    for (const entry of state.activity())
      if (entry.actor.agentId) own.add(entry.actor.agentId);
    const agents = host
      .agents()
      .filter((agent) => agentAllowedOnMachine(agent, projectMachineId));
    const ordered = [
      ...agents.filter((agent) => own.has(agent.id)),
      ...agents.filter((agent) => !own.has(agent.id)),
    ].map((agent) => ({ id: agent.id, name: agent.name, busy: false }));
    return ordered.map((member) => ({
      ...member,
      name: mentionLabel(member, ordered),
    }));
  };
  const editor = chatText.createEditor({
    doc: store.doc(),
    plugins: [
      submitKeys({ onSubmit: () => void submit() }),
      mention({ members, describe: () => uiText("askForAReply") }),
      files$,
      draft({ save: store.save }),
      limits,
      out,
    ],
  });
  const disabled = () => {
    const now = out.state();
    return (
      posting() ||
      now.blank ||
      now.uploading > 0 ||
      now.failed > 0 ||
      now.files > MAX_ATTACHMENTS ||
      limits.tooLong()
    );
  };
  let alive = true;
  cleanup(() => {
    alive = false;
  });
  async function submit() {
    if (disabled()) return;
    const sent = out.read();
    const sentIds = sent.attachments.map((file) => file.id);
    const sentText = sent.text.trim();
    await post(
      sent.text,
      sent.mentions,
      sent.attachments,
      () => {
        onSent();
        if (!alive) return;
        const current = out.read();
        const currentIds = current.attachments.map((file) => file.id);
        if (
          current.text.trim() === sentText &&
          currentIds.length === sentIds.length &&
          currentIds.every((id, index) => id === sentIds[index])
        ) {
          files.sent(host, state.id, sentIds);
          editor.clear();
        }
      },
      delivery(),
    );
  }
  /** ＋: pick files from the device. */
  const pick = () => void host.action(() => files$.pick(editor));
  return { editor, submit, disabled, limits, pick, takesFiles };
}

export function TaskCommentBox(props: {
  state: TaskDetailState;
  /** The chat's task panel: the box `inset` in from its sides, the hint drawn by the panel. */
  panelInset?: number;
  /**
   * `false` where the box is already inside a card (the thread on a task's page): then it is the
   * card's last part, under a hairline, and draws no box of its own.
   */
  framed?: boolean;
}) {
  const host = useHost();
  const origin = host.address()?.origin;
  const store = openDocDraft(draftKey(origin, props.state.id));
  const files = openCommentFiles(filesKey(origin, props.state.id));
  const c = colors();
  const phone = () => props.state.phone();
  return (
    <If when={store.ready() && files.ready()}>
      {() => (
        <View
          style={
            phone()
              ? {
                  backgroundColor: c().surface,
                  borderTopWidth: 1,
                  borderColor: c().border,
                  paddingHorizontal: space[12],
                  paddingVertical: space[12],
                  gap: space[8],
                }
              : props.framed === false
                ? {
                    borderTopWidth: 1,
                    borderColor: c().border,
                    marginTop: space[12],
                    paddingTop: space[12],
                    gap: space[4],
                    flexShrink: 0,
                  }
                : {
                    gap: space[4],
                    marginHorizontal: props.panelInset,
                    flexShrink: 0,
                  }
          }
        >
          <TaskQuestions state={props.state} />
          <CommentBox
            state={props.state}
            origin={origin}
            phone={phone()}
            framed={props.framed}
            hint={props.panelInset === undefined || phone()}
          />
        </View>
      )}
    </If>
  );
}

/**
 * The box itself, per Paper's "Task comment": the editor, 1 to 6 lines then it scrolls inside;
 * under it what ⏎ and ⇧⏎ do (with a keyboard) and a plain Comment button. Inside a card
 * (`framed` false) the editor has no edge of its own: the card is the box.
 */
function CommentBox(props: {
  state: TaskDetailState;
  origin: string | undefined;
  phone: boolean;
  /** The parent's line over the box (the chat's panel draws its own). */
  hint: boolean;
  framed?: boolean;
}) {
  const c = colors();
  const type = textFaces();
  const chosen = signal<CommentDelivery>("steer");
  // Another task opens on steer. Reading `id` is what notices the switch.
  effect(() => {
    props.state.id;
    chosen.set("steer");
  });
  const running = () =>
    props.state
      .task()
      ?.runs.some((run) => run.agentId === null && activeTaskRun(run)) === true;
  const executorName = () => props.state.executor()?.name ?? uiText("agent");
  const { editor, submit, disabled, limits, pick, takesFiles } =
    useCommentEditor(
      props.state,
      props.origin,
      // "Leave it here" stays even if the run ends as the comment goes out.
      () => (chosen() === "record" || running() ? chosen() : "steer"),
      () => chosen.set("steer"),
    );
  // In the conversation panel (compact): small text and a 28px foot; on a task's page the regular
  // body text and a 32px foot, the chat composer's. The button is 24 in both, 32 on a phone.
  const density = densityDefaults();
  const compact = inCompact();
  const line = () => type(density().editor).prose;
  const pad = space[8];
  const framed = () => props.framed !== false;
  return (
    <>
      <If when={props.hint}>
        <TaskCommentHint state={props.state} />
      </If>
      <If when={limits.tooLong()}>
        <Label tone="warning" variant="caption">
          {uiText("composerTooLong")}
        </Label>
      </If>
      <View
        style={{
          borderWidth: framed() ? 1 : 0,
          borderColor: framed() && editor.focused() ? c().ink : c().strong,
          ...(framed() ? { borderRadius: radius.lg } : {}),
          backgroundColor: framed() ? c().canvas : undefined,
          flexShrink: 0,
        }}
      >
        <chatText.Editor
          editor={editor}
          label={uiText("comment")}
          placeholder={uiText("commentPlaceholder")}
          minHeight={line() + pad * 2}
          maxHeight={line() * 6 + pad * 2}
          clip
          padding={{ top: pad, bottom: pad, left: space[12], right: space[12] }}
        />
        <View
          style={{
            ...row,
            justifyContent: "flex-end",
            gap: space[8],
            height: props.phone
              ? footHeight.phone
              : compact()
                ? footHeight.compact
                : footHeight.regular,
            paddingLeft: space[12],
            paddingRight: space[4],
          }}
        >
          <If when={takesFiles()}>
            <View
              role="button"
              accessibilityLabel={uiText("attachFiles")}
              onPress={pick}
              hoverStyle={{ opacity: opacity.muted }}
              focusVisibleStyle={focusRing(c())}
              style={{
                ...row,
                justifyContent: "center",
                width: props.phone ? control.lg : icon.md,
                height: props.phone ? control.lg : icon.md,
                flexShrink: 0,
                cursor: "pointer",
              }}
            >
              <Icon name="plus" size={icon.md} tone="muted" />
            </View>
          </If>
          <If when={running()}>
            <DeliveryMenu
              value={chosen()}
              executor={executorName()}
              onChange={(next) => chosen.set(next)}
            />
          </If>
          <View style={{ flex: 1 }} />
          <If when={!props.phone && !touchScreen}>
            <Label variant="caption" tone="faint">
              {uiText("commentKeysHint")}
            </Label>
          </If>
          <Button
            label={uiText("comment")}
            accessibilityLabel={uiText("sendComment")}
            size={props.phone ? control.lg : control.sm}
            labelTone={disabled() ? "muted" : "ink"}
            dimDisabled={props.state.posting()}
            disabled={disabled()}
            style={{ paddingHorizontal: props.phone ? space[16] : space[12] }}
            onPress={() => void submit()}
          />
        </View>
      </View>
    </>
  );
}

/** Width of the running-comment delivery dropdown on desktop/tablet. */
const deliveryMenuWidth = 300;

function deliveryLabel(value: CommentDelivery): string {
  switch (value) {
    case "steer":
      return uiText("commentDeliverySteer");
    case "queue":
      return uiText("commentDeliveryQueue");
    case "restart":
      return uiText("commentDeliveryRestart");
    case "record":
      return uiText("commentDeliveryRecord");
  }
}

/** Dropdown in the comment footer choosing how a comment meets a run that is going. */
function DeliveryMenu(props: {
  value: CommentDelivery;
  executor: string;
  onChange: (next: CommentDelivery) => void;
}) {
  const c = colors();
  return (
    <ActionMenu
      label={uiText("commentDeliveryLabel")}
      value={() => deliveryLabel(props.value)}
      valueTone="muted"
      truncateValue
      sheetTitle={uiText("commentDeliveryLabel")}
      popupWidth={deliveryMenuWidth}
    >
      <View
        style={{
          ...row,
          gap: space[8],
          paddingHorizontal: space[12],
          paddingVertical: space[8],
        }}
      >
        <StatusDot color={c().green} running />
        <Label variant="caption" tone="muted" lines={1} style={grow}>
          {uiText("commentDeliveryRunning", { executor: props.executor })}
        </Label>
      </View>
      <DeliveryOption
        label={uiText("commentDeliverySteer")}
        hint={uiText("commentDeliverySteerHint", { executor: props.executor })}
        checked={props.value === "steer"}
        onSelect={() => props.onChange("steer")}
      />
      <DeliveryOption
        label={uiText("commentDeliveryQueue")}
        hint={uiText("commentDeliveryQueueHint")}
        checked={props.value === "queue"}
        onSelect={() => props.onChange("queue")}
      />
      <DeliveryOption
        label={uiText("commentDeliveryRestart")}
        hint={uiText("commentDeliveryRestartHint")}
        checked={props.value === "restart"}
        onSelect={() => props.onChange("restart")}
      />
      <MenuSeparator
        style={{
          height: 1,
          backgroundColor: c().border,
          marginVertical: space[4],
        }}
      />
      <DeliveryOption
        label={uiText("commentDeliveryRecord")}
        checked={props.value === "record"}
        onSelect={() => props.onChange("record")}
      />
    </ActionMenu>
  );
}

function DeliveryOption(props: {
  label: string;
  hint?: string;
  checked: boolean;
  onSelect: () => void;
}) {
  return (
    <MenuRow
      label={props.label}
      role="menuitemradio"
      checked={props.checked}
      style={{
        ...row,
        alignItems: "flex-start",
        gap: space[8],
        paddingHorizontal: space[12],
        paddingVertical: space[8],
      }}
      onSelect={props.onSelect}
    >
      <View style={{ flex: 1, gap: space[2] }}>
        <Label variant="small" weight={weight.medium}>
          {props.label}
        </Label>
        <If when={props.hint}>
          {(hint) => (
            <Label variant="caption" tone="muted">
              {hint()}
            </Label>
          )}
        </If>
      </View>
      <If when={props.checked}>
        <Icon name="check" size={icon.sm} />
      </If>
    </MenuRow>
  );
}

/** What a comment does where it is not obvious: over a parent's box, that it starts no run. */
export function TaskCommentHint(props: {
  state: TaskDetailState;
  style?: TextStyle;
}) {
  const { parentHint, task } = props.state;
  return (
    <If when={task() && parentHint(task()!)}>
      <Label variant="caption" tone="muted" style={props.style}>
        {uiText("parentCommentHint")}
      </Label>
    </If>
  );
}

export function TaskReviewActions(props: {
  state: TaskDetailState;
  /** Side by side across the width they are given (a phone, the desktop rail). */
  wide?: boolean;
}) {
  const { executor, phone, review, submitting } = props.state;
  const across = () => props.wide === true || phone();
  return (
    <View
      style={{
        ...row,
        gap: space[8],
      }}
    >
      <Button
        label={uiText("sendBack")}
        disabled={!executor() || submitting()}
        size={phone() ? control.touch : props.wide ? control.lg : control.md}
        style={{ flex: across() ? 1 : undefined }}
        onPress={() => review.set("todo")}
      />
      <Button
        label={uiText("acceptAsDone")}
        size={phone() ? control.touch : props.wide ? control.lg : control.md}
        tone="primary"
        style={{ flex: across() ? 1 : undefined }}
        onPress={() => review.set("done")}
      />
    </View>
  );
}

/**
 * A line of the page's fields: its label, what it says, and whether what it says is a directory
 * rather than a word about one.
 */
type FieldLine = [label: string, value: string, kind?: "path" | "branch"];

/**
 * Where a task's runs work, as the page's fields and its rail say it: one line for a task in one
 * project, as it always was, and a line a project when there are several, each with its name in
 * front and its own branch (or its own directory, in `local`). Under each, the directory it is:
 * the worktree a run has made, or the project's own until then.
 */
function workspaceLines(
  item: BoardTaskDetail,
  projectOf: (id: string) => ProjectView | undefined,
): FieldLine[] {
  const places = workspacesOf(item);
  /** The place in a word: a worktree's branch, or the project's directory in `local`. */
  const value = (one: TaskWorkspace) =>
    one.mode === "worktree"
      ? (one.branch ?? uiText("taskOwnWorktree"))
      : (one.path ?? uiText("taskProjectDirectory"));
  /**
   * Where that place is, when the page knows: the worktree a run has made (under the host's data
   * dir, not in the project), or the project's own directory until one is.
   */
  const where = (one: ProjectWorkspace): FieldLine[] => {
    const path = one.path ?? projectOf(one.projectId)?.path;
    return path === undefined ? [] : [["", path, "path"]];
  };
  const label = uiText("workspace");
  // A task with no project at all (a note) has no place of its own: what the host says of it is
  // the whole of it, as the page has always read it.
  if (places.length === 0) return [[label, value(item.workspace)]];
  /** A place's first line: a worktree's branch is a name machines give, and is monospace; a
   * project's own directory reads as every path of a project does. */
  const line = (name: string, text: string, one: TaskWorkspace): FieldLine =>
    one.mode === "worktree" ? [name, text, "branch"] : [name, text];
  if (places.length === 1) {
    const one = places[0]!;
    return [line(label, value(one), one), ...where(one)];
  }
  return places.flatMap((one, at): FieldLine[] => [
    line(
      at === 0 ? label : "",
      `${projectOf(one.projectId)?.name ?? ""} · ${value(one)}`,
      one,
    ),
    ...where(one),
  ]);
}

/**
 * A field's value, on its own line. What machines name, a directory or a branch, is drawn in the
 * monospace they are read in. A directory is the quieter of the two and held to two lines, so
 * that a deep one ends in an ellipsis instead of pushing the page down.
 */
function FieldValue(props: { line: FieldLine; style?: TextStyle }) {
  const kind = () => props.line[2];
  const path = () => kind() === "path";
  return (
    <Label
      variant={path() ? "caption" : "small"}
      tone={path() ? "muted" : undefined}
      mono={kind() !== undefined}
      lines={path() ? 2 : undefined}
      style={props.style}
      weight={weight.regular}
    >
      {props.line[1]}
    </Label>
  );
}

/** Where the task's latest run stands, in a word or two: its executor's, not a mentioned agent's answer. */
export function taskRunText(item: BoardTaskDetail) {
  const last = latestExecutorRun(item);
  if (!last) return uiText("taskNeverRun");
  if (activeTaskRun(last)) return uiText("running");
  if (last.status === "completed" && last.startedAt && last.finishedAt)
    return uiText("taskRunCompleted", {
      time: uiText("taskMinutes", {
        count: Math.max(
          1,
          Math.round((last.finishedAt - last.startedAt) / 60_000),
        ),
      }),
    });
  return uiText(
    last.status === "completed" ? "taskCompleted" : "taskRunStopped",
  );
}

/**
 * The desktop page's right rail: what the task is, in sections — what is to be decided about it,
 * its properties, the tasks it is tied to — one fact a row. The rail is looked at, not read: every
 * value is a few words, and what runs longer (the description, the thread) is on the page beside.
 */
export function TaskRail(detail: {
  item: BoardTaskDetail;
  state: TaskDetailState;
  onTask: (id: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const { replacing, search, submitting } = detail.state;
  const rerunning = signal(false);
  const item = () => detail.item;
  const executorId = () => item().assigneeAgentId ?? item().createdBy.agentId;
  const executor = () => host.agent(executorId());
  const parent = () => item().ancestors?.at(-1);
  const run = () => latestExecutorRun(item());
  const runText = () => taskRunText(item());
  /** A stopped or finished run starts over from the rail; a running one has Stop instead. */
  const canStartOver = () =>
    !item().children?.length && !!run() && !activeTaskRun(run()!);
  /** The sections folded shut, by name; all are open until one is folded. */
  const folded = signal<string[]>([]);
  const isFolded = (name: string) => folded().includes(name);
  const fold = (name: string) =>
    folded().includes(name)
      ? folded.set(folded().filter((one) => one !== name))
      : folded.set([...folded(), name]);
  function mutate(work: () => Promise<unknown>) {
    void detail.state.mutate(async () => {
      await work();
    });
  }
  /** One task this one is tied to: its mark, its number and title (opened by a press), and how it stands. */
  const TiedRow = (edge: {
    taskId: string;
    number: number;
    title: string;
    status: BoardTaskStatus;
    state: string;
    children?: JSX.Element;
  }) => (
    <View style={{ gap: space[4] }}>
      <View
        role="button"
        accessibilityLabel={edge.title}
        onPress={() => detail.onTask(edge.taskId)}
        hoverStyle={{ backgroundColor: c().selected }}
        focusVisibleStyle={focusRing(c(), "inset")}
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          minHeight: propertyHeight,
          cursor: "pointer",
        }}
      >
        <TaskGlyph status={edge.status} size={icon.sm} />
        <Label variant="small" lines={1} style={{ flex: 1, minWidth: 0 }}>
          {`#${edge.number} ${edge.title}`}
        </Label>
        <Label
          variant="caption"
          tone="muted"
          lines={1}
          style={{ flexShrink: 0 }}
        >
          {edge.state}
        </Label>
      </View>
      {edge.children}
    </View>
  );
  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <View
        style={{
          width: "100%",
          paddingHorizontal: space[16],
          paddingTop: space[12],
          paddingBottom: space[32],
          gap: space[4],
        }}
      >
        <If when={item().status === "in_review" && !item().children?.length}>
          <View
            style={{
              gap: space[8],
              marginTop: space[4],
              marginBottom: space[12],
              padding: space[12],
              ...cardStyle(),
            }}
          >
            <Label variant="small" weight={weight.strong}>
              {uiText("forYouToCheck2")}
            </Label>
            <Label variant="caption" tone="muted">
              {uiText("taskReviewLetsDependentsGo")}
            </Label>
            <TaskReviewActions state={detail.state} wide />
          </View>
        </If>
        <RailSection
          label={uiText("taskProperties")}
          folded={isFolded("properties")}
          onToggle={() => fold("properties")}
        >
          <View style={{ paddingTop: space[4] }}>
            <RailRow label={uiText("status")}>
              <StatusSelect item={item()} state={detail.state} quiet />
            </RailRow>
            <RailRow label={uiText("executor")}>
              <If
                when={executor()}
                else={
                  <Label variant="small" tone="muted">
                    {uiText("unassigned")}
                  </Label>
                }
              >
                {() => (
                  <ActorName
                    actor={{ kind: "agent", agentId: executorId() }}
                    size={avatar.sm}
                  />
                )}
              </If>
            </RailRow>
            <RailRow label={uiText("taskCreator")}>
              <ActorName actor={item().createdBy} size={avatar.sm} />
            </RailRow>
            <RailRow label={uiText("taskBelongsTo")}>
              <If
                when={parent()}
                else={
                  <Label variant="small" tone="muted">
                    {uiText("pickAPieceOfWork")}
                  </Label>
                }
              >
                {(entry) => (
                  <View
                    role="button"
                    accessibilityLabel={entry().title}
                    onPress={() => detail.onTask(entry().taskId)}
                    hoverStyle={{ backgroundColor: c().selected }}
                    focusVisibleStyle={focusRing(c(), "inset")}
                    style={{
                      ...row,
                      alignItems: "center",
                      minHeight: propertyHeight,
                      marginHorizontal: -space[4],
                      paddingHorizontal: space[4],
                      borderRadius: radius.sm,
                      cursor: "pointer",
                    }}
                  >
                    <Label variant="small" lines={1}>
                      {`#${entry().number} ${entry().title}`}
                    </Label>
                  </View>
                )}
              </If>
            </RailRow>
            <RailRow label={uiText("workspace")}>
              <View style={{ gap: space[2], paddingVertical: space[4] }}>
                <Each
                  of={workspaceLines(item(), (id) =>
                    host.projects().find((one) => one.id === id),
                  )}
                  key={(one) => one[0] + one[1]}
                >
                  {(one) => <FieldValue line={one()} />}
                </Each>
              </View>
            </RailRow>
            <RailRow label={uiText("taskRun")} top>
              <View style={{ gap: space[4], paddingVertical: space[4] }}>
                <View
                  style={{
                    ...row,
                    alignItems: "center",
                    gap: space[4],
                    minHeight: control.md,
                  }}
                >
                  <If when={run()}>
                    {(last) => (
                      <If
                        when={activeTaskRun(last())}
                        else={
                          <StatusDot
                            color={
                              last().status === "completed"
                                ? c().green
                                : c().muted
                            }
                          />
                        }
                      >
                        <Spinner size={icon.sm} tone="muted" />
                      </If>
                    )}
                  </If>
                  <Label variant="small">{runText()}</Label>
                </View>
                {/* Under it, on a line of its own: the rail is narrow, and the hint is a sentence. */}
                <If when={canStartOver()}>
                  <View style={{ gap: space[4] }}>
                    <Button
                      label={uiText("rerun")}
                      icon="refresh"
                      spinIcon
                      tone="ghost"
                      size={control.sm}
                      iconSize={icon.sm}
                      labelVariant="caption"
                      busy={rerunning()}
                      disabled={submitting() && !rerunning()}
                      style={{
                        alignSelf: "flex-start",
                        marginLeft: -space[4],
                        paddingHorizontal: space[4],
                        gap: space[4],
                      }}
                      onPress={() => {
                        if (rerunning()) return;
                        rerunning.set(true);
                        void detail.state
                          .mutate(async () => {
                            await host.call("tasks", "rerun", {
                              taskId: item().id,
                            });
                          })
                          .finally(() => rerunning.set(false));
                      }}
                    />
                    <Label variant="caption" tone="muted">
                      {uiText("startOverHint")}
                    </Label>
                  </View>
                </If>
              </View>
            </RailRow>
            <RailRow label={uiText("taskUpdated")}>
              <Label variant="small">{taskMoment(item().updatedAt)}</Label>
            </RailRow>
          </View>
        </RailSection>
        <If
          when={
            (item().dependsOn?.length ?? 0) + (item().dependents?.length ?? 0)
          }
        >
          <RailSection
            label={uiText("dependencies")}
            folded={isFolded("tied")}
            onToggle={() => fold("tied")}
          >
            <View style={{ gap: space[16], paddingTop: space[4] }}>
              <If when={item().dependsOn?.length}>
                <View style={{ gap: space[4] }}>
                  <Label variant="caption" tone="muted">
                    {uiText("taskWaitsForLabel")}
                  </Label>
                  <Each of={item().dependsOn ?? []} key={(edge) => edge.taskId}>
                    {(edge) => (
                      <TiedRow
                        taskId={edge().taskId}
                        number={edge().number}
                        title={edge().title}
                        status={edge().status}
                        state={
                          edge().state === "resolved"
                            ? uiText("taskReady")
                            : edge().state === "cancelled"
                              ? statusName("cancelled")
                              : uiText("taskWaitingState")
                        }
                        children={
                          <View
                            style={{
                              ...row,
                              alignItems: "center",
                              gap: space[8],
                              paddingLeft: space[20],
                              paddingBottom: space[4],
                            }}
                          >
                            <CheckControl
                              label={uiText("mustBeDone")}
                              checked={edge().requireDone}
                              size={icon.sm}
                              disabled={submitting()}
                              style={{ ...row, gap: space[8] }}
                              onChange={(checked) =>
                                mutate(() =>
                                  host.call("tasks", "addDependency", {
                                    taskId: item().id,
                                    dependsOn: edge().taskId,
                                    requireDone: checked,
                                  }),
                                )
                              }
                            >
                              <Label variant="caption" tone="muted">
                                {uiText("mustBeDone")}
                              </Label>
                            </CheckControl>
                            <View style={{ flex: 1 }} />
                            <View
                              role="button"
                              accessibilityLabel={uiText("removePrerequisite", {
                                number: edge().number,
                              })}
                              onPress={() =>
                                mutate(() =>
                                  host.call("tasks", "removeDependency", {
                                    taskId: item().id,
                                    dependsOn: edge().taskId,
                                  }),
                                )
                              }
                              hoverStyle={{ backgroundColor: c().selected }}
                              focusVisibleStyle={focusRing(c(), "inset")}
                              style={{
                                ...row,
                                width: control.md,
                                height: control.md,
                                justifyContent: "center",
                                borderRadius: radius.sm,
                                cursor: "pointer",
                              }}
                            >
                              <Icon name="close" size={icon.sm} tone="muted" />
                            </View>
                          </View>
                        }
                      />
                    )}
                  </Each>
                  <View
                    role="button"
                    accessibilityLabel={uiText("editPrerequisites")}
                    onPress={() => {
                      search.set("");
                      replacing.set(true);
                    }}
                    hoverStyle={{ backgroundColor: c().selected }}
                    focusVisibleStyle={focusRing(c(), "inset")}
                    style={{
                      ...row,
                      alignSelf: "flex-start",
                      alignItems: "center",
                      minHeight: control.md,
                      marginLeft: space[16],
                      paddingHorizontal: space[4],
                      borderRadius: radius.sm,
                      cursor: "pointer",
                    }}
                  >
                    <Label variant="caption" tone="muted">
                      {uiText("editPrerequisites")}
                    </Label>
                  </View>
                </View>
              </If>
              <If when={item().dependents?.length}>
                <View style={{ gap: space[4] }}>
                  <Label variant="caption" tone="muted">
                    {item().dependents!.length === 1
                      ? uiText("oneTaskWaitsForIt")
                      : uiText("taskDependentCount", {
                          count: item().dependents!.length,
                        })}
                  </Label>
                  <Each
                    of={item().dependents ?? []}
                    key={(edge) => edge.taskId}
                  >
                    {(edge) => (
                      <TiedRow
                        taskId={edge().taskId}
                        number={edge().number}
                        title={edge().title}
                        status={edge().status}
                        state={
                          edge().status === "todo"
                            ? uiText("taskWaitingState")
                            : statusName(edge().status)
                        }
                      />
                    )}
                  </Each>
                </View>
              </If>
            </View>
          </RailSection>
        </If>
        <TaskStepsBlock taskId={item().id} />
      </View>
    </SmoothScroll>
  );
}

/**
 * A row of the rail: what a fact is called, muted and at one width, then what it is. A row is as
 * tall as a control; one whose value runs longer than a line is told so with `top`.
 */
function RailRow(props: {
  label: string;
  top?: boolean;
  children: JSX.Element;
}) {
  return (
    <View
      style={{
        ...row,
        alignItems: props.top ? "flex-start" : "center",
        minHeight: propertyHeight,
      }}
    >
      <Label variant="caption" tone="muted" style={{ width: railLabelWidth }}>
        {props.label}
      </Label>
      <View style={{ flex: 1, minWidth: 0 }}>{props.children}</View>
    </View>
  );
}
