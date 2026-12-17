/*
 * Agents asking other agents: a request one agent sends another, and the answer that comes back.
 *
 * A request is the host's record, not a message in a chat: the person can read what was asked,
 * of whom, and what came of it, and a chat's timeline only gets a folded line saying a request
 * arrived or was answered (`MessageView.data.event`, `agent_request` and `agent_request_result`).
 */

/**
 * What is asked. `consult`: a question, and the one asking keeps the work. `delegate`: work
 * handed over, which becomes the other side's once it takes it on.
 */
export type AgentRequestKind = "consult" | "delegate";

/**
 * `queued` from the moment it is written until the other side's turn starts (a busy agent is not
 * waited for: the request fails at once); `working` while that turn is; `answered` when it
 * answered; `failed` when nothing came of it (the other side was busy or gone, its turn failed or
 * was stopped, or the host restarted under it); `cancelled` by the one asking.
 */
export type AgentRequestStatus =
  | "queued"
  | "working"
  | "answered"
  | "failed"
  | "cancelled";

/** Where a request comes from or goes to: an agent, in a project, in a chat. */
export interface AgentRequestEnd {
  agentId: string;
  /** The project the request was made in, or put to. Null for the global Leader's door. */
  projectId: string | null;
  /**
   * The chat the asking turn spoke in (where the answer is delivered), or the chat the answering
   * turn speaks in; null when the answering turn speaks as no chat.
   */
  conversationId: string | null;
}

/** One request between agents, as the person reads it. */
export interface AgentRequestView {
  id: string;
  kind: AgentRequestKind;
  status: AgentRequestStatus;
  /** What was asked. */
  text: string;
  /** What came back: the other side's answer. Null until it answered. */
  result: string | null;
  /** Why nothing came of it, when it failed. */
  detail: string | null;
  from: AgentRequestEnd;
  to: AgentRequestEnd;
  /** The task a delegation made, once the other side took it on and made one; null otherwise. */
  task: { id: string; number: number; title: string } | null;
  createdAt: number;
  updatedAt: number;
}

export interface CollaborationArgs {
  /** The requests of one project, one chat or about one task; all of them, the newest first, with none of the three. */
  list: { projectId?: string; conversationId?: string; taskId?: string };
  /**
   * Take a request back while it is unanswered (`queued` or `working`; a turn under way is
   * stopped). The person's way, from the project's page; an agent takes its own back with
   * `cancel_request`. `request_finished` once it has ended.
   */
  cancel: { requestId: string };
}

export interface CollaborationResults {
  list: { requests: AgentRequestView[] };
  cancel: { request: AgentRequestView };
}
