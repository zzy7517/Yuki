import type { MessagePart } from "./model";
import { type JSX, type ViewRef, effect, cleanup, View } from "nsh";
import { cardOpen, setCardOpen } from "../card-folds";
import { MessageHeader, row, space, avatar, Label, weight } from "../../../ui";
import { AgentFace } from "../../../components/agent-face";
import { uiText } from "../../../i18n";
import { chatText } from "../../../components/editor";
import { EmptyState } from "../../../components/empty-state";
import { TaskSummary, subtasksOf } from "../../tasks/status";
import { MessageDraft } from "./draft";

export function MessageTaskCard(input: MessagePart): JSX.Element {
  const model = input.model;
  const { props, item, host, isTaskCard, task, mentionRefs, shown, card } =
    model;
  let action: ViewRef | undefined = undefined;
  effect(() => {
    if (card()) {
      cleanup(
        props.registerAction(item().id, () => {
          action?.focus();
        }),
      );
    }
  });
  const cardTask: typeof task = () => (isTaskCard() ? task() : undefined);
  const captainName = (): string =>
    host.agent(item().agentId)?.name ?? "Captain";
  const dispatchedAssigneeName = (): string | undefined => {
    const id = task()?.assigneeAgentId ?? item().mentions.at(0);
    return id !== undefined && id !== ""
      ? host.agentDisplay(id)?.name
      : undefined;
  };
  const captainNote = (): string => {
    const note = item().data.captainNote;
    return typeof note === "string" ? note.trim() : "";
  };
  // A draft and a task card are each one folded line until the reader opens
  // them. The task list is where a task is read; the card is a way there.
  // The reader's own choice stands, through a reload.
  const cardIsOpen = (): boolean => cardOpen(item().id, false);
  const toggleCard = (): void => {
    setCardOpen(item().id, !cardIsOpen());
  };

  return (
    <If when={isTaskCard() || item().kind === "task_draft"}>
      <If when={isTaskCard() && item().author === "captain"}>
        <MessageHeader
          testID="captain-task-header"
          style={{
            ...row,
            gap: props.phone ? space[4] : space[8],
          }}
        >
          <AgentFace
            id={item().agentId ?? host.captain()?.id ?? "Captain"}
            size={avatar.sm}
          />
          <Label variant="small" weight={weight.strong}>
            {captainName()}
          </Label>
          <If when={dispatchedAssigneeName()}>
            {(name) => (
              <Label
                variant="caption"
                tone="muted"
                lines={1}
                style={{ flexShrink: 1, minWidth: 0 }}
              >
                {uiText("captainDispatchedTo", { name: name() })}
              </Label>
            )}
          </If>
        </MessageHeader>
        <If when={captainNote()}>
          {(note) => (
            <View style={{ paddingHorizontal: space[2] }}>
              <chatText.View
                text={{ text: note(), mentions: mentionRefs() }}
                plugins={shown}
                label={uiText("replyOf", { name: captainName() })}
              />
            </View>
          )}
        </If>
      </If>
      <If when={isTaskCard() && !task() && host.hasTarget("tasks")}>
        <EmptyState
          size="row"
          status="empty"
          loading={null}
          error={null}
          empty={{ title: uiText("taskGone") }}
          style={{ paddingHorizontal: space[12] }}
        />
      </If>
      <If when={cardTask()}>
        {(value) => (
          <TaskSummary
            controlRef={(node) => {
              action = node;
            }}
            task={value()}
            open={cardIsOpen()}
            onToggle={toggleCard}
            subtasks={
              (value().subtasks?.total ?? 0) !== 0
                ? subtasksOf(host.tasks(), value())
                : undefined
            }
            phone={props.phone}
            onPress={() => props.onTask?.(value().id)}
          />
        )}
      </If>
      <MessageDraft
        model={model}
        onAction={(node) => {
          action = node;
        }}
        cardIsOpen={cardIsOpen}
        toggleCard={toggleCard}
      />{" "}
    </If>
  );
}
