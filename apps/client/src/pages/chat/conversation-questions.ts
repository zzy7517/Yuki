import {
  type BoardTaskDetail,
  type CaptainOperationView,
  type InteractionView,
  isActiveRunStatus,
  type BoardTaskView,
} from "@yuki/client-contracts";
import { computed, signal } from "nsh";
import { waitingProposals } from "./conversation-panel";
import { flashQuestion } from "./question-card";
import type { CardRef } from "./card-keys";
import {
  conversationQuestions,
  questionRowIndex,
  questionSource,
  sourceQuestions,
} from "./question-row";
import type { ConversationSession } from "./conversation-session";
import type { ConversationNavigation } from "./conversation-navigation";
import type { ConversationWorkspace } from "./conversation-workspace";

type Reveal = (replyId: string | null) => void;

export interface ConversationQuestions {
  keysTaker: (card: CardRef) => boolean;
  questions: () => ReturnType<typeof conversationQuestions<InteractionView>>;
  asking: () => InteractionView[];
  firstAsk: () => InteractionView | undefined;
  firstProposal: () => CaptainOperationView | undefined;
  offScreen: () => InteractionView | undefined;
  stripTasks: () => BoardTaskView[];
  jumpTo: (item: InteractionView) => Promise<void>;
  question: () => InteractionView | undefined;
  askingTasks: (item: InteractionView) => BoardTaskView[];
  questionSourceOf: (
    item: InteractionView,
  ) => ReturnType<typeof questionSource>;
  close: () => void;
  bindReveal: (fn: Reveal) => void;
  setVisibleRows: (ids: ReadonlySet<string>) => void;
}

/** Coordinate the transcript, waiting panel, shortcuts and fallback question dialog. */
export function createConversationQuestions(
  session: ConversationSession,
  navigation: ConversationNavigation,
  tabs: ConversationWorkspace,
): ConversationQuestions {
  const {
    host,
    props,
    state: { indexed, history, hasOlder, detached },
  } = session;
  const { panelHandlesWaiting, openTask } = navigation;
  const { centerShowingOther } = tabs;
  let reveal: Reveal | null = null;
  const questions = computed(() =>
    conversationQuestions(
      props.taskSession ? host.pending() : sourceQuestions(host, props.id),
      props.id,
      props.taskSession?.questionRuns(),
      props.taskSession?.taskId(),
    ),
  );
  const asking = (): InteractionView[] => questions().strip;
  /** The question whose dialog is open, when the strip had nowhere else to go. */
  const questionId = signal("");
  /** The first question waiting; the first proposal waiting: a card of the first of them takes
   * the window's keys, one card at most. */
  const firstAsk = (): InteractionView | undefined => questions().first;
  const firstProposal = (): CaptainOperationView | undefined =>
    waitingProposals(host, props.id).at(0);
  // The transcript's card takes the keys, except where the open panel draws that card itself:
  // then the panel's does.
  const keysTaker = (card: CardRef): boolean =>
    !centerShowingOther() &&
    !panelHandlesWaiting() &&
    (card.kind === "question"
      ? card.id === firstAsk()?.id
      : !firstAsk() && card.id === firstProposal()?.id);
  const question = (): InteractionView | undefined =>
    asking().find((entry) => entry.id === questionId());
  // Only legacy questions need candidate subscriptions. ask_user may have ended its run.
  const askingTasks = (item: InteractionView): BoardTaskView[] =>
    (item.taskId ?? "") !== "" || item.sessionId === ""
      ? []
      : host
          .tasks()
          .filter(
            (task) =>
              (task.originConversationId === undefined
                ? task.conversationId
                : task.originConversationId) === item.conversationId &&
              (isActiveRunStatus(task.runStatus) || task.status === "blocked"),
          );
  const questionSourceOf = (
    item: InteractionView,
  ): ReturnType<typeof questionSource> =>
    questionSource(
      item,
      indexed().rows,
      askingTasks(item).flatMap((task) => {
        const detail = host.section<BoardTaskDetail>(
          `tasks.${task.id}`,
          "task",
        );
        return detail ? [{ id: task.id, runs: detail.runs }] : [];
      }),
    );
  // The rows on screen, once the transcript says; until then a loaded reply counts as on screen,
  // so the strip does not flash up while the transcript opens.
  const visibleRows = signal<ReadonlySet<string> | undefined>();
  const onScreen = (item: InteractionView): boolean => {
    if (item.replyId === null) {
      return false;
    }
    const seen = visibleRows();
    return seen
      ? seen.has(item.replyId)
      : questionRowIndex(indexed().rows, item.replyId) !== undefined;
  };
  // The strip shows one question: the oldest one waiting that is not on screen.
  const offScreen = (): InteractionView | undefined =>
    asking().find((item) => !onScreen(item));
  // A question no loaded row carries may come from a task: its tasks are followed to find out.
  const stripTasks = (): BoardTaskView[] => {
    const item = offScreen();
    return item && questionRowIndex(indexed().rows, item.replyId) === undefined
      ? askingTasks(item)
      : [];
  };
  /** Jump straight to a question, even when the reply is many pages back. */
  async function jumpTo(item: InteractionView): Promise<void> {
    const loaded = (): number | undefined =>
      questionRowIndex(indexed().rows, item.replyId);
    if (
      item.replyId !== null &&
      item.replyId !== "" &&
      loaded() === undefined &&
      (hasOlder() === true || detached())
    ) {
      await history("around", item.replyId);
    }
    if (loaded() !== undefined) {
      reveal?.(item.replyId);
      flashQuestion(item.id);
      return;
    }
    const source = questionSourceOf(item);
    if (source?.kind === "task") {
      // The task chat shows the question above its composer.
      openTask(source.taskId);
      flashQuestion(item.id);
      return;
    }
    // Nowhere to take the user (no loaded reply, no task matched yet): it is answered right here.
    questionId.set(item.id);
  }
  return {
    keysTaker,
    questions,
    asking,
    firstAsk,
    firstProposal,
    offScreen,
    stripTasks,
    jumpTo,
    question,
    askingTasks,
    questionSourceOf,
    close() {
      questionId.set("");
    },
    bindReveal(fn) {
      reveal = fn;
    },
    setVisibleRows(ids) {
      visibleRows.set(ids);
    },
  };
}
