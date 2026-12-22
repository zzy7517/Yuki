import type { WorkspaceSessionInfo } from "@yuki/client-contracts";
import { uiText } from "../../i18n";
import type { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import {
  createCenterTabsController,
  getCenterTabsRecord,
  numberForSession,
} from "./center-tabs-state";

type Host = ReturnType<typeof useHost>;

function taskScope(host: Host, taskId: string) {
  return JSON.stringify([hostIdentity(host.address()), "task", taskId]);
}

/** A global jump focuses the very same tab the task page opens. */
export function taskTabs(host: Host, taskId: string) {
  return createCenterTabsController(host, taskScope(host, taskId));
}

export function taskSessionLabel(
  host: Host,
  session: Pick<
    WorkspaceSessionInfo,
    "conversationId" | "taskId" | "directoryId" | "name" | "nameSource"
  >,
) {
  const name = session.name.trim();
  // Older hosts only gave the project's name until a conversation acquired its own.
  const placeholder =
    session.nameSource === undefined
      ? host
          .projects()
          .some(
            (project) =>
              project.name === name &&
              (project.id === session.directoryId ||
                project.directories?.some(
                  (one) => one.id === session.directoryId,
                )),
          )
      : session.nameSource === "agent";
  if (name && !placeholder) return name;
  const record = getCenterTabsRecord(host, taskScope(host, session.taskId));
  return uiText("centerTempSessionName", {
    index: numberForSession(record, session.conversationId),
  });
}
