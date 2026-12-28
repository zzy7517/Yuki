import type {
  ComputerUseAsk,
  ConversationSummary,
  InteractionView,
} from "@yuki/client-contracts";
import { windowSize } from "nsh";
import type { Layout } from "../../src/ui";

/*
 * What the fixtures that draw one approval to operate an app share: the request as the host puts
 * it, and the chat it was asked in. `computer-use-ask.tsx` draws the card where a chat, a task's
 * page or nothing else does; `computer-use-ask-leader.tsx` draws it in the global Leader's places.
 */

export const start = Date.now() - 60_000;

/** The three answers as the host lists them: the contract's codes, in its order. */
export const answers: readonly string[] = [
  "allow_once",
  "allow_always",
  "refuse",
];

export const signed: ComputerUseAsk = {
  appName: "Notes",
  bundleId: "com.apple.Notes",
  signer: "Software Signing",
  tool: "computer_click",
  proofCode: "4821",
};

/** A request as the host puts it: `computerUse` on a question, `options` its three answers. */
export function question(
  replyId: string | null,
  ask: ComputerUseAsk,
  options: readonly string[],
): InteractionView {
  return {
    id: "q-cu",
    sessionId: replyId === null ? "s-task" : "s-ada",
    questionId: "c-cu",
    agentId: "Ada",
    conversationId: "group",
    replyId,
    computerUse: ask,
    prompt: `Allow the agent to operate "${ask.appName}" (${ask.bundleId}) with ${ask.tool}?`,
    context:
      ask.signer === undefined
        ? "The app is not signed or is ad-hoc signed."
        : `Signed by ${ask.signer}.`,
    options: [...options],
    multi: false,
    status: "pending",
    answer: null,
    revision: 1,
    createdAt: start,
    updatedAt: start,
  };
}

/** The app asked about: an unsigned one, one asked at with a tool this client has no words for
 * (as a later host may send), else the signed one. */
export function askOf(name: string): ComputerUseAsk {
  if (name.endsWith("-unsigned")) {
    return {
      appName: "Terminal",
      bundleId: "com.apple.Terminal",
      tool: "computer_type",
      proofCode: "4821",
    };
  }
  if (name.endsWith("-unknown-tool")) {
    return { ...signed, tool: "computer_drag" };
  }
  return signed;
}

/** The chat the request was asked in, as the host lists it. */
export const summary: ConversationSummary = {
  id: "group",
  projectId: "project",
  kind: "group",
  name: "Release",
  archived: false,
  stewardId: "Ada",
  participants: [
    { agentId: "Ada", sessionId: "s-ada", lastSeq: 0, status: "idle" },
  ],
  lastSeq: 40,
  readSeq: 40,
  unread: 0,
  preview: "",
  lastMessageAt: null,
  createdAt: 0,
  updatedAt: 0,
};

/** The layout a window of this width gets, as the client's rule has it. */
export function layoutOf(width: number): Layout {
  if (width < 600) {
    return "phone";
  }
  return width < 1200 ? "tablet" : "desktop";
}

/** The layout of the window as it is now, for the surfaces that follow it. */
export const windowLayout = (): Layout => layoutOf(windowSize().width);

export const noop = (): void => {};
