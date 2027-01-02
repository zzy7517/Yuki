import { type MessageState, createMessageState } from "./state";
import { type MessageRun, createMessageRun } from "./run";
import { type MessageText, createMessageText } from "./content";
import { type MessageSender, createMessageSender } from "./sender";
import {
  type BoardTaskView,
  parseTaskResultText,
} from "@yuki/client-contracts";
import type { MessageProps } from "./props";
import { computed } from "nsh";
import { showToast } from "../../../components/toast";
import { uiText } from "../../../i18n";

export interface MessageModel extends MessageState, MessageRun, MessageText {
  sender: MessageSender;
  openReport: (number: number) => void;
  task: () => BoardTaskView | undefined;
  report: () => ReturnType<typeof parseTaskResultText> | undefined;
}

export interface MessagePart {
  model: MessageModel;
}

export function createMessageModel(props: MessageProps): MessageModel {
  const state = createMessageState(props);
  const { host, item, active } = state;

  const task = (): BoardTaskView | undefined => {
    const taskId = item().data.taskId;
    return typeof taskId === "string" && taskId !== ""
      ? host.task(taskId)
      : undefined;
  };
  // Link only the task report heading. Older reports may have a number but no task id.
  // Keep answer() intact for Copy and leave the rest to the selectable Markdown view.
  const report = computed(() => {
    const message = item();
    return message.kind === "message" &&
      message.author === "agent" &&
      message.data.event === "task_result" &&
      !active()
      ? parseTaskResultText(message.text)
      : undefined;
  });
  function openReport(number: number): void {
    // Older reports may lack an id. Never substitute a number for an unavailable id.
    const taskId = item().data.taskId;
    const destination =
      taskId === undefined || taskId === null
        ? (host.tasks().find((entry) => entry.number === number) ??
          host
            .list<BoardTaskView>("tasks", "archived")
            .find((entry) => entry.number === number))
        : task();
    if (destination) {
      props.onTask?.(destination.id);
    } else {
      showToast({ title: uiText("taskUnavailable"), tone: "red" });
    }
  }
  return {
    ...state,
    ...createMessageRun(state),
    ...createMessageText(state),
    sender: createMessageSender(item, () => props.taskContext),
    openReport,
    task,
    report,
  };
}
