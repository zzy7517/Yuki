import type { AttachmentView, BoardTaskDetail } from "@eta/client-contracts";
import type { TextVariant } from "../../components";
import type { TaskDetailState } from "./task-detail-state";
import { untracked, View } from "nsh";
import {
  Button,
  colors,
  Field,
  Icon,
  Label,
  row,
  textFaces,
  textStyle,
} from "../../components";
import { sendShortcut } from "../../components/eta-editor";
import { StatusDot } from "../../components/status-dot";
import { icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { MachineLinkNote } from "../hosts/machine-link";
import { TaskActivity } from "./activity";
import { createDescription, DescriptionBox } from "./description-box";
import { PartTitle } from "./page-bits";
import {
  activeTaskRun,
  liveRuns,
  runClock,
  runDoingText,
  runElapsed,
  useRunLink,
  useRunName,
} from "./run-log";

/**
 * What a task's page draws above its own content, in every layout: the title it renames in place,
 * the description and the link that opens it, the line of the runs under way, and the thread of
 * what has happened. They are here, and not in one layout's module, so the desktop page, the
 * tablet's, the phone's and the docked one ask for them from below rather than from each other.
 */

/** A title that turns into a field when pressed, saved on Enter or when it loses focus. */
export function TitleInPlace(props: {
  title: string;
  state: TaskDetailState;
  variant: TextVariant;
  weight: number;
}) {
  const c = colors();
  const type = textFaces();
  const { editTitle, renaming, saveTitle } = props.state;
  return (
    <If
      when={renaming()}
      else={
        <View
          role="button"
          accessibilityLabel={uiText("changeTitle")}
          onPress={() => {
            editTitle.set(props.title);
            renaming.set(true);
          }}
          style={{ flex: 1, minWidth: 0, cursor: "text" }}
        >
          <Label variant={props.variant} weight={props.weight}>
            {props.title}
          </Label>
        </View>
      }
    >
      <Field
        label={uiText("changeTitle")}
        value={editTitle()}
        onChange={editTitle.set}
        onSubmit={saveTitle}
        onBlur={saveTitle}
        inputRef={(ref) => queueMicrotask(() => ref.focus())}
        style={{
          flex: 1,
          minWidth: 0,
          height: type(props.variant).line + 8,
          paddingHorizontal: space[8],
          borderColor: c().ink,
          ...textStyle(type(props.variant)),
          fontWeight: weight.strong,
        }}
      />
    </If>
  );
}

/**
 * The description edited in place: the WYSIWYG editor (`DescriptionBox`, 240 high, 200 on a
 * phone, scrolling inside), Cancel and Save under it. ⏎ is a new line; ⌘⏎ saves.
 */
export function DescriptionEditor(props: {
  /** The description as kept (Markdown). */
  value: string;
  /** Files the description already carries. */
  attachments?: readonly AttachmentView[];
  /** The task being edited: uploads go with `tasks.attach`. */
  taskId: string;
  disabled: boolean;
  /** The task's own agents, offered first by `@`. */
  agents?: () => readonly string[];
  /** Tablet's 24px buttons. */
  tablet?: boolean;
  phone?: boolean;
  onCancel: () => void;
  onSave: (text: string, attachments: AttachmentView[]) => void;
}) {
  const description = createDescription({
    text: untracked(() => props.value),
    attachments: untracked(() => props.attachments ?? []),
    taskId: props.taskId,
    agents: props.agents,
    onSubmit: () => save(),
  });
  function save() {
    if (props.disabled || description.tooLong()) return;
    props.onSave(description.read(), description.attachments());
  }
  const button = () =>
    props.phone
      ? { size: 32, padding: space[16] }
      : props.tablet
        ? { size: 24, padding: space[12] }
        : { size: undefined, padding: space[12] };
  return (
    <View style={{ gap: props.phone ? space[16] : space[8] }}>
      <DescriptionBox
        description={description}
        label={uiText("editDescription")}
        phone={!!props.phone}
        autoFocus
      />
      <View style={{ ...row, justifyContent: "flex-end", gap: space[8] }}>
        <Button
          label={uiText("cancel")}
          exit
          tone="ghost"
          size={button().size}
          style={{ paddingHorizontal: button().padding }}
          onPress={props.onCancel}
        />
        <Button
          label={uiText("save")}
          tone="primary"
          shortcut={props.phone ? undefined : sendShortcut}
          disabled={props.disabled || description.tooLong()}
          size={button().size}
          style={{ paddingHorizontal: button().padding }}
          onPress={save}
        />
      </View>
    </View>
  );
}

/** The muted pencil link under a description that opens it in place. */
export function EditDescriptionLink(props: {
  iconSize?: number;
  onPress: () => void;
}) {
  return (
    <View
      role="button"
      accessibilityLabel={uiText("editDescription")}
      onPress={props.onPress}
      style={{
        ...row,
        alignSelf: "flex-start",
        gap: space[4],
        cursor: "pointer",
      }}
    >
      <Icon name="pencil" size={props.iconSize ?? icon.sm} tone="muted" />
      <Label variant="caption" tone="muted">
        {uiText("editDescription")}
      </Label>
    </View>
  );
}

/**
 * What has happened on the task, under its own title: the part of the page a reader comes back to.
 * Every arrangement with room for it draws it the same way.
 */
export function ActivityPart(props: {
  item: BoardTaskDetail;
  state: TaskDetailState;
  onTask: (id: string) => void;
}) {
  return (
    <View style={{ gap: space[8] }}>
      <PartTitle title={uiText("activity")} />
      <TaskActivity
        heading="bare"
        entries={props.state.activity()}
        runs={props.item.runs}
        createdBy={props.item.createdBy}
        taskId={props.item.id}
        executorId={props.item.assigneeAgentId ?? props.item.createdBy.agentId}
        onLog={(run) => props.state.log.set(run)}
        onTask={props.onTask}
      />
    </View>
  );
}

/**
 * What is going on the task, above the reply box on desktop and tablet: one line per run, as on the
 * web (the executor working, an agent mentioned on the task answering), each with its own clock,
 * log and stop.
 */
export function RunLine(props: {
  item: BoardTaskDetail;
  state: TaskDetailState;
  tablet?: boolean;
}) {
  const c = colors();
  const { log, stop, submitting } = props.state;
  const name = useRunName(props.state.executor);
  const lines = () => liveRuns(props.item);
  const now = runClock(() => lines().some((line) => activeTaskRun(line.run)));
  const link = useRunLink(() => props.item);
  return (
    <If when={lines().length ? lines() : undefined}>
      {(list) => (
        <View
          style={{ gap: space[4], paddingBottom: props.tablet ? 0 : space[8] }}
        >
          <If when={link()}>
            {(one) => <MachineLinkNote link={one().link} what={one().what} />}
          </If>
          <Each of={list()} key={(line) => line.run.id}>
            {(line) => (
              <View
                style={{
                  ...row,
                  justifyContent: "space-between",
                  gap: space[8],
                }}
              >
                <View
                  style={{
                    ...row,
                    gap: props.tablet ? space[8] : space[4],
                    flex: 1,
                    minWidth: 0,
                  }}
                >
                  <If when={line().doing !== "delivered"}>
                    <Icon
                      name="spinner"
                      size={props.tablet ? icon.md : icon.sm}
                      tone="muted"
                    />
                  </If>
                  <If when={!props.tablet && line().doing === "delivered"}>
                    <StatusDot color={c().warning} />
                  </If>
                  <Label variant="caption" weight={weight.strong} lines={1}>
                    {runDoingText(line().doing, name(line().run))}
                  </Label>
                  <If when={activeTaskRun(line().run)}>
                    <View style={{ ...row, gap: space[4] }}>
                      <Label variant="caption" tone="faint">
                        ·
                      </Label>
                      <Label variant="caption" tone="muted">
                        {runElapsed(line().run, now())}
                      </Label>
                    </View>
                  </If>
                </View>
                <View
                  style={{ ...row, gap: props.tablet ? space[8] : space[12] }}
                >
                  <View
                    role="button"
                    accessibilityLabel={`${uiText("executionLog")} · ${name(line().run)}`}
                    onPress={() => log.set(line().run)}
                    style={{ cursor: "pointer" }}
                  >
                    <Label variant="caption" tone="muted">
                      {uiText("executionLog")}
                    </Label>
                  </View>
                  <If when={activeTaskRun(line().run)}>
                    <View
                      role="button"
                      accessibilityLabel={`${uiText("stop")} · ${name(line().run)}`}
                      accessibilityState={{ disabled: submitting() }}
                      onPress={() => {
                        if (!submitting()) stop(line().run);
                      }}
                      style={{ ...row, gap: space[4], cursor: "pointer" }}
                    >
                      <Icon name="stop" size={icon.sm} />
                      <Label variant="caption" weight={weight.strong}>
                        {uiText("stop")}
                      </Label>
                    </View>
                  </If>
                </View>
              </View>
            )}
          </Each>
        </View>
      )}
    </If>
  );
}
