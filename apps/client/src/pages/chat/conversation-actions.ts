import { retryAction } from "./conversation-policy";
import type { MessageView } from "@yuki/client-contracts";
import { computed, signal, type Signal } from "nsh";
import type { PendingTaskRun } from "../tasks/task-detail-state";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import { resetRefusalText } from "../../components/reset-project-dialog";
import { leaderRefusal } from "../../services/leader-refusal";
import type { ConversationSession } from "./conversation-session";
import type { DocNode } from "@yuki/client-contracts/composer-doc";

interface DraftPrompt {
  conversationId: string;
  text: string;
}

export interface ConversationActions {
  widgetDraft: Signal<DraftPrompt | undefined>;
  quote: Signal<DraftPrompt | undefined>;
  visiblePendingRun: () => PendingTaskRun | undefined;
  rewindFrom: (message: MessageView, text?: string) => Promise<boolean>;
  retryFor: (reply: MessageView) => (() => void) | undefined;
  canResetContext: () => boolean;
  clearingContext: Signal<boolean>;
  resetAsk: Signal<string[] | undefined>;
  resetFailure: Signal<string>;
  resetAgents: () => string[];
  resetContextNow: (scope?: "project") => Promise<boolean>;
}

/** Only clear a slash command once the host has accepted the project-wide reset. */
function isResetCommand(doc: DocNode | null): boolean {
  const words: string[] = [];
  function walk(node: DocNode): void {
    if (node.type === "text") {
      words.push(node.text ?? "");
    }
    node.content?.forEach(walk);
  }
  if (doc) {
    walk(doc);
  }
  return /^\/(clear|new)$/iu.test(words.join("").trim());
}

export function createConversationActions(
  session: ConversationSession,
): ConversationActions {
  const {
    props,
    host,
    directAgent,
    state: {
      capabilities,
      indexed,
      archived,
      messages,
      members,
      leaderId,
      outbox,
      runningReplies,
      forgetOlder,
    },
  } = session;
  const widgetDraft = signal<DraftPrompt | undefined>();
  const quote = signal<DraftPrompt | undefined>();
  const clearingContext = signal(false);
  /**
   * Re-run from a user message: truncate what came after it and start the model again (optionally
   * with new wording once the composer has it).
   */
  async function rewindFrom(
    message: MessageView,
    text?: string,
  ): Promise<boolean> {
    if (
      !capabilities().edit ||
      message.conversationId !== props.id ||
      message.author !== "user" ||
      message.kind !== "message"
    ) {
      return false;
    }
    const ok = await host.action(async () => {
      await host.call("conversations", "rewind", {
        conversationId: message.conversationId,
        messageId: message.id,
        ...(text !== undefined ? { text } : {}),
      });
      return true;
    });
    if (ok === true) {
      forgetOlder();
    }
    return ok === true;
  }
  const visiblePendingRun = computed((): PendingTaskRun | undefined => {
    const run = props.taskSession?.pendingRun();
    if (
      !run ||
      messages().some((message) => message.data.taskRunId === run.runId)
    ) {
      return undefined;
    }
    return run;
  });
  /** Retry the last failed turn in place. Editing and older hosts use rewind only in ordinary chats. */
  function retryFor(reply: MessageView): (() => void) | undefined {
    if (reply.status !== "failed") {
      return undefined;
    }
    const action = retryAction(reply, {
      conversationId: props.id,
      byId: indexed().byId,
      latestId: indexed().rows.at(-1)?.id,
      running: runningReplies() || Boolean(visiblePendingRun()),
      capabilities: capabilities(),
    });
    if (!action) {
      return undefined;
    }
    if (action.kind === "rewind") {
      return () => void rewindFrom(action.source);
    }
    return () =>
      void host.action(async () => {
        await host.call("conversations", "retry", {
          conversationId: props.id,
          messageId: action.messageId,
        });
      });
  }
  const canResetContext = (): boolean => capabilities().reset;
  /**
   * The topics a clearing would reach besides this one, when the host asks for that to be
   * agreed to first (`shared_context_confirm`): the dialog is open while this has them.
   */
  const resetAsk = signal<string[] | undefined>();
  /** Why the host refused the clearing for the project: said in the dialog that asked. */
  const resetFailure = signal("");
  /** Every agent whose context a clearing reaches: those that took part here (the host clears each of theirs across the project). */
  const resetAgents = (): string[] => {
    const agent = directAgent();
    if (agent !== undefined && agent !== "") {
      return [agent];
    }
    const tookPart = members().map((member) => member.agentId);
    if (tookPart.length > 0) {
      return tookPart;
    }
    const currentLeader = leaderId();
    return currentLeader !== null && currentLeader !== ""
      ? [currentLeader]
      : [];
  };
  async function resetContextNow(scope?: "project"): Promise<boolean> {
    if (clearingContext() || archived()) {
      return false;
    }
    if (runningReplies()) {
      showToast({
        title: uiText("resetContextBusyToast"),
        tone: "warning",
      });
      return false;
    }
    clearingContext.set(true);
    try {
      await host.call("conversations", "resetContext", {
        conversationId: props.id,
        ...(scope ? { scope } : {}),
      });
      showToast({ title: uiText("contextClearedToast") });
      // The box held just the `/clear` or `/new` that asked, and all of the project was agreed to: it goes.
      if (scope === "project" && isResetCommand(outbox.doc())) {
        outbox.clear();
      }
      resetAsk.set(undefined);
      return true;
    } catch (error) {
      // The context is shared with the project's other topics: the host names them, and the
      // person says yes to all of them before it is done.
      const refused = leaderRefusal(error);
      if (refused?.code === "shared_context_confirm") {
        resetFailure.set("");
        resetAsk.set(refused.conversations);
        return false;
      }
      // A clearing for the project, refused while its question is open: said there, where the
      // person can read it and try again.
      if (scope === "project" && resetAsk()) {
        resetFailure.set(resetRefusalText(error, host.names));
        return false;
      }
      showToast({
        title: uiText("resetContextFailed"),
        body: resetRefusalText(error, host.names),
        tone: "red",
      });
      return false;
    } finally {
      clearingContext.set(false);
    }
  }
  return {
    widgetDraft,
    quote,
    visiblePendingRun,
    rewindFrom,
    retryFor,
    canResetContext,
    clearingContext,
    resetAsk,
    resetFailure,
    resetAgents,
    resetContextNow,
  };
}
