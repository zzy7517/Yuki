import type {
  InboxResponse,
  InboxResults,
  InboxSections,
  TaskActor,
} from "@yuki/client-contracts";
import type { Approvals } from "../computer/approvals";
import { op, publish, Refusal } from "@yuki/host-core/wire";
import type { TaskBoard } from "./board";
import type { TaskInbox } from "./inbox";
import type { TaskQuestions } from "./questions";
import type { TasksDeps } from "./dependencies";

const USER: TaskActor = { kind: "user", agentId: null };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `inbox.answer`'s response, as the contract has it; a shape it does not have is refused. */
function responseOf(value: unknown): InboxResponse {
  if (!isObject(value)) {
    throw new TypeError("inbox.answer: response must be an object");
  }
  if (value.kind === "none") {
    return { kind: "none" };
  }
  if (value.kind === "freeform") {
    if (typeof value.text !== "string") {
      throw new TypeError("inbox.answer: response.text must be a string");
    }
    return { kind: "freeform", text: value.text };
  }
  if (value.kind !== "selection") {
    throw new TypeError(
      "inbox.answer: response.kind is selection, freeform or none",
    );
  }
  const selections = value.selections;
  if (
    !Array.isArray(selections) ||
    !selections.every((one) => typeof one === "string")
  ) {
    throw new TypeError(
      "inbox.answer: response.selections must be a list of strings",
    );
  }
  const comment = value.comment;
  if (comment !== undefined && typeof comment !== "string") {
    throw new TypeError("inbox.answer: response.comment must be a string");
  }
  // Typed back when the answer loosens a rule (a computer use approval); carried, not checked here.
  const proof = value.proof;
  if (proof !== undefined && typeof proof !== "string") {
    throw new TypeError("inbox.answer: response.proof must be a string");
  }
  return {
    kind: "selection",
    selections: selections.filter(
      (one: unknown): one is string => typeof one === "string",
    ),
    ...(comment === undefined ? {} : { comment }),
    ...(proof === undefined ? {} : { proof }),
  };
}

export function registerInboxOps(
  offs: (() => void)[],
  deps: Pick<
    TasksDeps,
    "wire" | "drafts" | "conversations" | "chatQuestions" | "projects"
  >,
  board: Pick<TaskBoard, "list" | "find" | "update" | "returnForChanges">,
  inbox: TaskInbox,
  questions: TaskQuestions,
  approvals?: Approvals,
): void {
  const { wire } = deps;
  // The questions the tasks ask their user, in one place (`questions.ts`): what waits for an
  // answer, and what became of the ones that were answered. Eager, so a client draws the
  // count from `hello`. Nothing asks for approval here, so that section is empty for good.
  // A computer use approval is a question too (`computer/approvals.ts`): a task's among the
  // task's, a chat's of its own.
  offs.push(
    publish(
      wire,
      "inbox",
      {
        list: (): InboxSections["list"] => {
          const listed = questions.list();
          return [
            ...deps.chatQuestions.pending(),
            ...(approvals === undefined ? listed : approvals.decorate(listed)),
            ...(approvals?.pending() ?? []),
          ];
        },
        reviews: (): InboxSections["reviews"] => inbox.reviews(),
        approvals: (): InboxSections["approvals"] => ({ tools: [] }),
        items: (): InboxSections["items"] => {
          const items = inbox.list("all");
          const taskViews = new Map(
            board.list({ usage: false }).map((t) => [t.id, t]),
          );
          const viewFor = (
            item: (typeof items)[number],
          ): InboxSections["items"][number] => {
            if (
              item.kind === "draft" &&
              !item.archived &&
              item.messageId !== null &&
              item.messageId !== "" &&
              item.conversationId !== null &&
              item.conversationId !== ""
            ) {
              const proposal = deps.drafts.pending(
                item.conversationId,
                item.messageId,
              );
              const chat = deps.conversations.get(item.conversationId);
              if (proposal && chat) {
                return {
                  ...item,
                  ...(chat.archived ||
                  typeof proposal.data.description !== "string"
                    ? {}
                    : { draft: proposal.data }),
                  actorAgentId: proposal.row.agentId,
                  ...(chat.taskId !== undefined && chat.taskId !== ""
                    ? { draftTaskId: chat.taskId }
                    : {}),
                };
              }
            }
            if (item.taskId === null || item.taskId === "") {
              return item;
            }
            const task = taskViews.get(item.taskId);
            if (!task) {
              return item;
            }
            if (item.report === true) {
              return { ...item, title: task.title, status: task.status };
            }
            const nextAction =
              item.kind === "question"
                ? "answer_question"
                : item.kind === "failed"
                  ? "fix_failure"
                  : item.kind === "review"
                    ? "review"
                    : item.kind === "blocked"
                      ? "unblock"
                      : task.nextAction;
            return {
              ...item,
              pinned: task.pinned === true,
              downstreamBlockCount: task.downstreamBlockCount ?? 0,
              ...(nextAction === undefined ? {} : { nextAction }),
            };
          };
          return items.map((item) => viewFor(item));
        },
      },
      { eager: true },
    ),
  );
  // The user answers a question a task's executor asked. What it means for the task and for
  // the run that asked is `questions.ts`; answering one that is over changes nothing, says so.
  // A computer use approval is answered through its own file first, for the proof is checked
  // there before anything is settled: an answer to allow without the card's code is refused
  // (`proof_required`, `proof_wrong`). What it decides it then carries as a question's answer.
  offs.push(
    op(
      wire,
      "inbox",
      "answer",
      async (args): Promise<InboxResults["answer"]> => {
        const id = args.string("id");
        const response = responseOf(args.raw("response"));
        const chat = await deps.chatQuestions.answerListed(id, response);
        if (chat !== undefined) {
          return chat;
        }
        const approval = await approvals?.answer(id, response);
        if (approval !== undefined) {
          return approval;
        }
        return await questions.answer(id, response);
      },
    ),
  );
  offs.push(
    op(
      wire,
      "inbox",
      "review",
      async (args): Promise<InboxResults["review"]> => {
        const taskId = args.string("taskId");
        const id = args.string("id");
        const task = board.find(taskId);
        if (
          !task ||
          task.id !== taskId ||
          task.archivedAt != null ||
          task.status !== "in_review" ||
          (task.projectId !== null &&
            !deps.projects
              .list()
              .some((p) => p.id === task.projectId && !p.archived)) ||
          inbox.review(taskId)?.id !== id
        ) {
          throw new Refusal(
            "expired",
            "This delivery is no longer awaiting review.",
          );
        }
        const decision = args.string("decision");
        if (decision === "accept") {
          board.update(taskId, { status: "done" }, USER);
        } else if (decision === "return") {
          const feedback = args.string("feedback").trim();
          if (!feedback) {
            throw new Error("Describe the changes needed.");
          }
          await board.returnForChanges(taskId, feedback, USER);
        } else {
          throw new Error("Expected accept or return.");
        }
        return { taskId };
      },
    ),
  );
  offs.push(
    op(wire, "inbox", "markRead", (args): InboxResults["markRead"] => ({
      ids: inbox.markRead(
        args.strings("ids"),
        args.optionalBoolean("unread") === true,
      ),
    })),
  );
  offs.push(
    op(wire, "inbox", "archive", (args): InboxResults["archive"] => ({
      ids: inbox.archive(args.strings("ids")),
    })),
  );
  offs.push(
    op(wire, "inbox", "unarchive", (args): InboxResults["unarchive"] => ({
      ids: inbox.unarchive(args.strings("ids")),
    })),
  );
  offs.push(
    op(wire, "inbox", "snooze", (args): InboxResults["snooze"] => ({
      ids: inbox.snooze(args.strings("ids"), args.integer("until")),
    })),
  );
  offs.push(
    op(wire, "inbox", "wake", (args): InboxResults["wake"] => ({
      ids: inbox.wake(args.strings("ids")),
    })),
  );
  offs.push(
    op(wire, "inbox", "markAllRead", (): InboxResults["markAllRead"] => ({
      ids: inbox.markAllRead(),
    })),
  );
  offs.push(
    op(wire, "inbox", "archiveRead", (): InboxResults["archiveRead"] => ({
      ids: inbox.archiveRead(),
    })),
  );
  offs.push(
    op(
      wire,
      "inbox",
      "archiveCompleted",
      (): InboxResults["archiveCompleted"] => ({
        ids: inbox.archiveCompleted(),
      }),
    ),
  );
  offs.push(
    op(wire, "inbox", "archiveAll", (): InboxResults["archiveAll"] => ({
      ids: inbox.archiveAll(),
    })),
  );
}
