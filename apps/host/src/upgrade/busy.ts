import type { UpgradeBusy } from "@yuki/client-contracts";
import type { Agents } from "../agents";
import type { Conversations, Timeline } from "../conversations/store";
import type { HostSchedules } from "../schedules";
import type { Sessions } from "../sessions";
import type { Tasks } from "../tasks";

/** Snapshot the work a local host restart would interrupt, in upgrade dialog order. */
export function interruptibleWork({
  primaryId,
  agents,
  conversations,
  timeline,
  tasks,
  sessions,
  schedules,
}: {
  primaryId: string;
  agents: Pick<Agents, "get">;
  conversations: Pick<Conversations, "get" | "participant">;
  timeline: Pick<Timeline, "active">;
  tasks: Pick<Tasks, "localRuns"> & { board: Pick<Tasks["board"], "find"> };
  sessions: Pick<Sessions, "localBackground" | "isDaemonHosted" | "get">;
  schedules: Pick<HostSchedules, "runningLocal">;
}): UpgradeBusy[] {
  const tasksAtWork: UpgradeBusy[] = tasks.localRuns().flatMap((run) => {
    const task = tasks.board.find(run.taskId);
    return task === undefined
      ? []
      : [{ kind: "task" as const, name: task.title, number: task.number }];
  });
  // Task replies are counted above. Remote sessions survive a restart.
  const replies = timeline
    .active()
    .filter((row) => row.author === "agent" && row.status !== "stopping")
    .flatMap((row) => {
      const conversation = conversations.get(row.conversationId);
      const machineId = agents.get(row.agentId ?? "")?.machineId ?? null;
      if (
        conversation === undefined ||
        conversation.taskId !== undefined ||
        (machineId !== null && machineId !== primaryId)
      ) {
        return [];
      }
      if (sessions.isDaemonHosted(machineId)) {
        // Daemon-hosted chats survive host restart once their session has opened (`nativeId`
        // persisted) or while queued in the durable queue; only block during the brief window
        // between `working` and `session.start` returning.
        if (row.status === "queued") {
          return [];
        }
        const participant =
          row.agentId === null
            ? undefined
            : conversations.participant(row.conversationId, row.agentId);
        const sessionId = participant?.sessionId;
        const session =
          sessionId === null || sessionId === undefined
            ? undefined
            : sessions.get(sessionId);
        if (session !== undefined && session.nativeId !== null) {
          return [];
        }
      }
      return [{ kind: "reply" as const, name: conversation.name }];
    });
  for (const record of sessions.localBackground()) {
    const task =
      record.taskId !== null && record.taskId !== ""
        ? tasks.board.find(record.taskId)
        : undefined;
    if (task) {
      if (!tasksAtWork.some((item) => item.number === task.number)) {
        tasksAtWork.push({
          kind: "task",
          name: task.title,
          number: task.number,
        });
      }
    } else {
      const chat =
        record.conversationId !== null && record.conversationId !== ""
          ? conversations.get(record.conversationId)
          : undefined;
      replies.push({
        kind: "reply",
        name: chat?.name ?? agents.get(record.agentId)?.name ?? record.runtime,
      });
    }
  }
  for (const run of schedules.runningLocal()) {
    replies.push({ kind: "reply", name: run.name });
  }
  return [...tasksAtWork, ...replies];
}
