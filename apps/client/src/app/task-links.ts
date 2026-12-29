import type { BoardTaskDetail } from "@yuki/client-contracts";
import type { TaskLinks, TaskTab } from "../navigation/task-links";
import {
  MAIN_TAB_ID,
  sessionInputFromConversation,
  sessionTabId,
  subagentTabId,
  swarmWorkerTabId,
  taskTabs,
} from "../pages/chat/center-tabs-state";
import type { useHost } from "../services/host";

function tabId(tab: TaskTab): string {
  if (tab === "main") {
    return MAIN_TAB_ID;
  }
  if (tab.kind === "session") {
    return sessionTabId(tab.chat.id);
  }
  if (tab.kind === "swarmWorker") {
    return swarmWorkerTabId(tab.conversationId);
  }
  return subagentTabId(tab.sessionId, tab.child.id);
}

export function createTaskLinks(
  host: ReturnType<typeof useHost>,
  openTask: (taskId: string) => void,
): TaskLinks {
  function select(taskId: string, tab: TaskTab): void {
    const tabs = taskTabs(host, taskId);
    if (tab === "main") {
      tabs.select(MAIN_TAB_ID);
    } else if (tab.kind === "session") {
      const task = host.tasks().find((item) => item.id === taskId);
      const project = host
        .projects()
        .find((item) => item.id === task?.projectId);
      const input = sessionInputFromConversation(
        tab.chat,
        task?.machineId ?? project?.machineId ?? undefined,
      );
      if (input) {
        tabs.openSession(input);
      }
    } else if (tab.kind === "swarmWorker") {
      tabs.openSwarmWorker({
        taskId,
        conversationId: tab.conversationId,
        memberName: tab.memberName,
      });
    } else {
      const detail = host.section<BoardTaskDetail>(`tasks.${taskId}`, "task");
      tabs.openSubagent({
        taskId,
        sessionId: tab.sessionId,
        childKey: tab.child.id,
        name: tab.child.name,
        conversationId: detail?.executionConversationId ?? undefined,
      });
    }
  }

  return {
    open(taskId, tab) {
      if (tab !== undefined) {
        select(taskId, tab);
      }
      openTask(taskId);
    },
    active(taskId, tab) {
      return taskTabs(host, taskId).activeId() === tabId(tab);
    },
  };
}
