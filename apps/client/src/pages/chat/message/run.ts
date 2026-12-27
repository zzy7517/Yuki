import { type Signal, signal, untracked, effect, computed } from "nsh";
import { createTaskProcess } from "../task-process";
import { replyContent } from "../conversation-policy";
import {
  type MessageView,
  type RunBlock,
  runFromOf,
  type TranscriptSection,
  runBlocks,
  type ViewCore,
} from "@yuki/client-contracts";
import { type RunFlowPiece, runFlowPieces } from "../process-segments";
import type { MessageState } from "./state";
import {
  chatViewScope,
  getProcessFolds,
  setProcessFold,
} from "../chat-view-memory";
import { hostIdentity } from "../../../services/host-storage-key";
import { follow } from "../../../services/host";
import { runInView } from "../run/run-timing";

export interface MessageRun {
  process: Signal<boolean>;
  detail: ReturnType<typeof createTaskProcess>;
  minAnswerHeight: Signal<number>;
  stopping: Signal<boolean>;
  isProcessOpen: (keys: number[]) => boolean;
  setProcessSegmentOpen: (keys: number[], next: boolean) => void;
  content: () => ReturnType<typeof replyContent>;
  answer: () => string | undefined;
  inserts: () => MessageView[];
  progressNotes: () => MessageView[];
  pieces: () => RunFlowPiece[];
  lastSegmentId: () => string | undefined;
  hasSteps: () => boolean;
  hasFlow: () => boolean;
}

/** Keep the same process, fold state and height reservation across the live-to-settled transition. */
export function createMessageRun(state: MessageState): MessageRun {
  const { item, props, active, host, memberSession } = state;

  /** The reply's whole run is open in the run panel. */
  const process = signal(false);
  const foldScope = (): string =>
    chatViewScope(hostIdentity(host.address()), item().conversationId);
  /** Open only the process segments the reader chose to inspect, keyed by segment ordinal so
   * expanded reading survives the live-to-settled transition and conversation switches. */
  const processOpen = signal<Record<number, boolean>>(
    untracked(() => getProcessFolds(foldScope(), item().id) ?? {}),
  );
  const isProcessOpen = (keys: number[]): boolean =>
    keys.some((key) => processOpen()[key]);
  function setProcessSegmentOpen(keys: number[], next: boolean): void {
    processOpen.set(setProcessFold(foldScope(), item().id, keys, next));
  }
  /** Downward-only minimum height reservation while the answer streams so height never jumps up. */
  const minAnswerHeight = signal(0);
  const detail = createTaskProcess(item);
  const stopping = signal(false);
  let previousId: string | undefined = untracked(() => item().id);
  effect(() => {
    const id = item().id;
    if (id !== previousId) {
      process.set(false);
      processOpen.set(getProcessFolds(foldScope(), id) ?? {});
      minAnswerHeight.set(0);
      stopping.set(false);
    }
    previousId = id;
  });
  effect(() => {
    if (!active()) {
      stopping.set(false);
    }
  });
  const target = (): string | undefined => {
    const id = memberSession();
    return active() && id !== null && id !== undefined && id !== ""
      ? `sessions.${id}`
      : undefined;
  };
  follow(target);
  const liveBlocks = (): RunBlock[] => {
    const id = target();
    if (id === undefined || id === "") {
      return [];
    }
    const from = runFromOf(item().data);
    // The row says it is working before the runtime has taken the briefing, and says where the
    // run starts in the session only then. Until it does, the newest rows in the session are the
    // last run's: none of them is this reply's, so nothing is taken for its steps.
    if (from === undefined) {
      return [];
    }
    const rows =
      host.section<TranscriptSection>(id, "transcript")?.messages ?? [];
    // The session's view is sent on a pace of its own, so it can still be the last run's, its
    // stream included, while the row already says where this run starts.
    if (!runInView(rows, from)) {
      return [];
    }
    return runBlocks(rows, host.section<ViewCore>(id, "core")?.streaming, from);
  };
  const content = computed(() => replyContent(detail.reply(), liveBlocks()));
  const answer = (): string | undefined => content().answer;
  /** Inserts that cut this reply, in the order the steers arrived. */
  const inserts = (): MessageView[] => props.inserts ?? [];
  /** Mid-run progress reports posted by this reply's executor, in the order they were posted. */
  const progressNotes = (): MessageView[] => props.progress ?? [];
  /** An insert or progress note ends the process underway. Its words sit between the two in seq order. */
  const pieces = computed(() =>
    runFlowPieces(content(), inserts(), progressNotes(), active()),
  );
  // Inserts can follow the active process until the session records their steers.
  const lastSegmentId = computed(
    () => pieces().findLast((piece) => piece.type === "segment")?.segment.id,
  );
  /** Steps across every thinking process; an insert is the boundary, not a step. */
  const hasSteps = computed(() =>
    content().steps.some((step) => step.type !== "steer"),
  );
  const hasFlow = (): boolean =>
    active() ||
    hasSteps() ||
    inserts().length > 0 ||
    progressNotes().length > 0;
  return {
    process,
    detail,
    minAnswerHeight,
    stopping,
    isProcessOpen,
    setProcessSegmentOpen,
    content,
    answer,
    inserts,
    progressNotes,
    pieces,
    lastSegmentId,
    hasSteps,
    hasFlow,
  };
}
