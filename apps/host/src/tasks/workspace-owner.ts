import { type Args, Refusal } from "@yuki/host-core/wire";
import type { TaskBoard } from "./board";
import type { TasksDeps } from "./dependencies";

export function workspaceOwner(
  args: Args,
): string | { conversationId: string } {
  const task = args.optionalString("taskId");
  const conversationId = args.optionalString("conversationId");
  if (task !== undefined && task !== "" && conversationId === undefined) {
    return task;
  }
  if (
    conversationId !== undefined &&
    conversationId !== "" &&
    task === undefined
  ) {
    return { conversationId };
  }
  throw new Refusal("bad_args", "Specify one task or conversation");
}

export function directoryFor(
  deps: Pick<TasksDeps, "conversations" | "projects">,
  board: Pick<TaskBoard, "find">,
): (args: Args) => string | undefined {
  // Old clients send the owning project. Follow the saved cwd even after a primary
  // change. An explicit secondary project still has to pass the panel's scope checks.
  return (args: Args): string | undefined => {
    const requested = args.optionalString("directoryId");
    const legacy = args.optionalString("projectId");
    if (requested !== undefined || legacy === undefined) {
      return requested;
    }
    const owner = workspaceOwner(args);
    const projectId =
      typeof owner === "string"
        ? board.find(owner)?.projectId
        : deps.conversations.get(owner.conversationId)?.projectId;
    if (legacy === projectId) {
      return undefined;
    }
    const primary = deps.projects.get(legacy)?.directories[0];
    if (!primary) {
      throw new Refusal("no_workspace", "This workspace is unavailable");
    }
    return primary.id;
  };
}
