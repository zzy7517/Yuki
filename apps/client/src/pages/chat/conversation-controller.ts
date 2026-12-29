import {
  createConversationSwarm,
  type ConversationSwarmController,
} from "../../services/swarms";
import type { ConversationProps } from "./conversation-props";
import {
  createConversationSession,
  type ConversationSession,
} from "./conversation-session";
import {
  createConversationNavigation,
  type ConversationNavigation,
} from "./conversation-navigation";
import {
  createConversationWorkspace,
  type ConversationWorkspace,
} from "./conversation-workspace";
import {
  createConversationParticipants,
  type ConversationParticipants,
} from "./conversation-participants";
import {
  createConversationQuestions,
  type ConversationQuestions,
} from "./conversation-questions";
import {
  createConversationActions,
  type ConversationActions,
} from "./conversation-actions";

interface ConversationController {
  session: ConversationSession;
  navigation: ConversationNavigation;
  participants: ConversationParticipants;
  tabs: ConversationWorkspace;
  questions: ConversationQuestions;
  actions: ConversationActions;
  swarm: ConversationSwarmController;
}

export interface ConversationViewProps {
  chat: ConversationController;
}

/** Mount one subscription and one outbox, even while the main tab is hidden. */
export function createConversationController(
  props: ConversationProps,
): ConversationController {
  const session = createConversationSession(props);
  const navigation = createConversationNavigation(session);
  const tabs = createConversationWorkspace(session, navigation);
  const participants = createConversationParticipants(session);
  const questions = createConversationQuestions(session, navigation, tabs);
  const actions = createConversationActions(session);
  const swarm = createConversationSwarm({
    host: session.host,
    conversationId: () => props.id,
    allow: () =>
      props.access?.kind === "task" || props.access?.kind === "swarmWorker",
    active: () => props.covered !== true,
  });
  return {
    session,
    navigation,
    participants,
    tabs,
    questions,
    actions,
    swarm,
  };
}
