import type { AgentRequestEnd, AgentRequestView } from "@yuki/client-contracts";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { op, publish, Refusal } from "@yuki/host-core/wire";
import type { AgentCollaboration, AgentRequest } from "./index";

const end = (
  agentId: string,
  projectId: string | null,
  conversationId: string | null,
): AgentRequestEnd => ({ agentId, projectId, conversationId });

export function registerCollaborationWire(
  wire: Wire,
  collaboration: AgentCollaboration,
  taskTitle: (id: string) => string | undefined,
): (() => void)[] {
  /** A request as the person reads it (`collaboration` target). */
  const requestView = (one: AgentRequest): AgentRequestView => {
    const task =
      one.taskId === null || one.taskNumber === null
        ? null
        : {
            id: one.taskId,
            number: one.taskNumber,
            title: taskTitle(one.taskId) ?? "",
          };
    return {
      id: one.id,
      kind: one.kind,
      status: one.status,
      text: one.text,
      result: one.result,
      detail: one.detail,
      from: end(one.fromAgentId, one.fromProjectId, one.fromConversationId),
      to: end(one.toAgentId, one.toProjectId, one.toConversationId),
      task,
      createdAt: one.createdAt,
      updatedAt: one.updatedAt,
    };
  };
  return [
    // The requests between agents, for a project's page and a chat's information: the host's
    // record, read-only here. Eager, so a page has it from hello.
    publish(
      wire,
      "collaboration",
      {
        list: () =>
          collaboration.requests.list().map((one) => requestView(one)),
      },
      { eager: true },
    ),
    op(wire, "collaboration", "list", (args) => ({
      requests: collaboration.requests
        .list({
          projectId: args.optionalString("projectId"),
          conversationId: args.optionalString("conversationId"),
          taskId: args.optionalString("taskId"),
        })
        .map((one) => requestView(one)),
    })),
    op(wire, "collaboration", "cancel", (args) => {
      const asked = collaboration.requests.require(args.string("requestId"));
      const open = collaboration.requests.open(asked.id);
      if (open === undefined) {
        throw new Refusal(
          "request_finished",
          "That request is finished already: there is nothing to take back.",
          { requestId: asked.id },
        );
      }
      return {
        request: requestView(
          collaboration.cancel(open, "cancelled from the project's page", true),
        ),
      };
    }),
  ];
}
