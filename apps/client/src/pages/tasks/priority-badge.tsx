import type { TaskNextAction } from "@yuki/client-contracts";
import { View } from "nsh";
import { row } from "../../components";
import { space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { Badge } from "../../ui/badge";

export { TaskPinMark } from "../../components/task-marks";

function nextActionLabel(action: TaskNextAction): string {
  switch (action) {
    case "answer_question":
      return uiText("taskNextActionAnswer");
    case "unblock":
      return uiText("taskNextActionUnblock");
    case "review":
      return uiText("taskNextActionReview");
    case "fix_failure":
      return uiText("taskNextActionFixFailure");
    case "in_progress":
      return uiText("taskNextActionInProgress");
    case "queued":
      return uiText("taskNextActionQueued");
    case "later":
      return uiText("taskNextActionLater");
    case "backlog":
      return uiText("taskNextActionBacklog");
    case "done":
      return uiText("taskNextActionDone");
  }
}

function nextActionTone(
  action: TaskNextAction,
): "warning" | "red" | "blue" | "green" | "neutral" {
  switch (action) {
    case "answer_question":
    case "review":
      return "warning";
    case "unblock":
    case "fix_failure":
      return "red";
    case "in_progress":
      return "blue";
    case "done":
      return "green";
    case "queued":
    case "later":
    case "backlog":
      return "neutral";
  }
}

/**
 * Decoupled Priority (pinned / downstream blocks) and Next Action pills shared across
 * Inbox and Task views. Renders nothing when none of the fields are present (older hosts).
 */
export function TaskTriageBadges(props: {
  pinned?: boolean | undefined;
  downstreamBlockCount?: number | undefined;
  nextAction?: TaskNextAction | undefined;
  showNextAction?: boolean;
}) {
  const hasPriority = () =>
    props.pinned === true || (props.downstreamBlockCount ?? 0) > 0;
  const hasAction = () =>
    props.showNextAction !== false && props.nextAction !== undefined;
  return (
    <If when={hasPriority() || hasAction()}>
      <View
        style={{
          ...row,
          alignItems: "center",
          gap: space[4],
          flexWrap: "wrap",
          flexShrink: 0,
        }}
      >
        <If when={props.pinned === true}>
          <Badge
            label={uiText("taskPriorityPinned")}
            icon="pin"
            tone="neutral"
          />
        </If>
        <If when={(props.downstreamBlockCount ?? 0) > 0}>
          <Badge
            label={uiText("taskPriorityBlocks", {
              count: props.downstreamBlockCount ?? 0,
            })}
            tone="red"
          />
        </If>
        <If when={hasAction() && props.nextAction !== undefined}>
          <Badge
            label={nextActionLabel(props.nextAction!)}
            tone={nextActionTone(props.nextAction!)}
          />
        </If>
      </View>
    </If>
  );
}
