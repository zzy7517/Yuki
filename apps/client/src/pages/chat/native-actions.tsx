import {
  ActionItem,
  ActionMenu,
  Button,
  Field,
  Label,
  Modal,
  Selectable,
  SmoothScroll,
  control,
  icon,
  space,
} from "../../ui";
import type {
  ConversationWorkspaceTask,
  MemberView,
} from "@yuki/client-contracts";
import { signal, View, type JSX } from "nsh";

import { localizedText as t, uiText } from "../../i18n";
import { openChat } from "../../services/chat-opener";
import { registerConversationDraft } from "../../services/conversation-drafts";
import { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import { problemText } from "../../services/problem-text";
import { taskTabs } from "./center-tabs-state";

type Action =
  | {
      kind: "fork";
      messageId: string;
      title: string;
      workspaceTask?: ConversationWorkspaceTask | undefined;
      agentId?: string | null | undefined;
    }
  | { kind: "exportVoyage" };

function title(action: Action["kind"]): string {
  return uiText(action === "fork" ? "branchChat" : action);
}

const label = (): string => t("Chat actions", "对话操作");

/** Commands that act on one member, even when opened from the whole chat. */
export function SessionMenu(props: {
  kind: "exportVoyage";
  members: MemberView[];
  phone: boolean;
  disabled?: boolean;
}): JSX.Element {
  const host = useHost();
  const selected = signal<string>();
  type SessionMember = MemberView & { sessionId: string };
  const targets = (): SessionMember[] =>
    props.members.filter(
      (member): member is SessionMember =>
        typeof member.sessionId === "string" && member.sessionId !== "",
    );
  return (
    <>
      <ActionMenu
        label={label()}
        iconSize={icon.md}
        disabled={props.disabled}
        sheetTitle={label()}
        triggerStyle={{
          minWidth: props.phone ? control.lg : control.md,
          height: props.phone ? control.lg : control.md,
          paddingHorizontal: 0,
        }}
      >
        <Each of={targets()} key={(entry) => entry.sessionId}>
          {(member) => (
            <ActionItem
              label={title(props.kind)}
              detail={
                props.members.length > 1
                  ? (host.agent(member().agentId)?.name ?? member().agentId)
                  : undefined
              }
              onSelect={() => {
                selected.set(member().sessionId);
              }}
            />
          )}
        </Each>
      </ActionMenu>
      <If
        when={
          (selected() ?? "") !== "" &&
          targets().some((m) => m.sessionId === selected())
            ? selected()
            : undefined
        }
      >
        {(session) => (
          <SessionDialog
            action={{ kind: props.kind }}
            session={session()}
            phone={props.phone}
            onClose={() => {
              selected.set(undefined);
            }}
          />
        )}
      </If>
    </>
  );
}

export function ForkReply(props: {
  session: string;
  messageId: string;
  title: string;
  workspaceTask?: ConversationWorkspaceTask | undefined;
  agentId?: string | null | undefined;
  phone: boolean;
  busy: boolean;
}): JSX.Element {
  const open = signal(false);
  return (
    <>
      <Button
        label={uiText("branchChat")}
        tooltip={uiText("branchChat")}
        icon="gitBranch"
        iconOnly
        tone="ghost"
        size={control.sm}
        iconSize={icon.sm}
        labelTone="muted"
        disabled={props.busy}
        onPress={() => {
          open.set(true);
        }}
      />
      <If when={open()}>
        <SessionDialog
          action={{
            kind: "fork",
            messageId: props.messageId,
            title: props.title,
            workspaceTask: props.workspaceTask,
            agentId: props.agentId,
          }}
          session={props.session}
          phone={props.phone}
          onClose={() => {
            open.set(false);
          }}
        />
      </If>
    </>
  );
}

function SessionDialog(props: {
  action: Action;
  session: string;
  phone: boolean;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const session = props.session;
  const action = props.action;
  const exporting = action.kind === "exportVoyage";
  const fork = action.kind === "fork";
  const value = signal(
    fork ? uiText("branchChatName", { name: action.title }).slice(0, 160) : "",
  );
  const working = signal(false);
  const answer = signal("");
  const error = signal("");
  const locked = (): boolean => working() || (!exporting && !value().trim());
  async function submit(): Promise<void> {
    if (locked()) {
      return;
    }
    working.set(true);
    error.set("");
    try {
      if (action.kind === "fork") {
        const origin = hostIdentity(host.address());
        const result = await host.call(
          "sessions",
          "fork",
          { session, name: value().trim(), messageId: action.messageId },
          { timeoutMs: 240_000 },
        );
        const wt = action.workspaceTask;
        if (result.draft && origin !== undefined && origin !== "") {
          const task = wt
            ? host.tasks().find((one) => one.id === wt.taskId)
            : undefined;
          const project =
            task?.projectId !== undefined &&
            task.projectId !== null &&
            task.projectId !== ""
              ? host.projects().find((one) => one.id === task.projectId)
              : undefined;
          registerConversationDraft(origin, {
            id: result.conversationId,
            workspaceTask: wt
              ? {
                  taskId: wt.taskId,
                  directoryId: wt.directoryId,
                  machineId: task?.machineId ?? project?.machineId ?? undefined,
                  agentId: action.agentId ?? undefined,
                }
              : undefined,
          });
        }
        if (wt) {
          const task = host.tasks().find((one) => one.id === wt.taskId);
          const project =
            task?.projectId !== undefined &&
            task.projectId !== null &&
            task.projectId !== ""
              ? host.projects().find((one) => one.id === task.projectId)
              : undefined;
          taskTabs(host, wt.taskId).openSession({
            conversationId: result.conversationId,
            taskId: wt.taskId,
            directoryId: wt.directoryId,
            machineId: task?.machineId ?? project?.machineId ?? undefined,
            name: result.name,
            agentId: action.agentId ?? undefined,
            draft: result.draft,
          });
          props.onClose();
          return;
        }
        if (result.draft) {
          openChat(result.conversationId);
          props.onClose();
          return;
        }
        answer.set(uiText("branchCreated", { name: result.name }));
      } else {
        const result = await host.call(
          "sessions",
          "exportVoyage",
          { session, confirmed: true },
          { timeoutMs: 120_000 },
        );
        answer.set(
          `${uiText("voyageSaved", { count: String(result.count) })}\n${
            result.path
          }`,
        );
      }
    } catch (cause) {
      error.set(problemText(cause));
    } finally {
      working.set(false);
    }
  }
  return (
    <Modal
      title={title(action.kind)}
      phone={props.phone}
      overPhoneNavigation
      modalFocus
      onClose={props.onClose}
    >
      <View style={{ padding: space[16], gap: space[12], flexShrink: 1 }}>
        <If when={!answer()}>
          <Label variant="small" tone="muted">
            {uiText(exporting ? "voyageHint" : "branchHint")}
          </Label>
          <If when={!exporting}>
            <Field
              label={uiText("branchNameField")}
              value={value()}
              maxLength={160}
              onChange={value.set}
              onSubmit={() => void submit()}
            />
          </If>
          <Button
            label={uiText(exporting ? "confirmVoyage" : "createBranchChat")}
            tone="primary"
            disabled={locked()}
            busy={working()}
            onPress={() => void submit()}
          />
        </If>
        <If when={error()}>
          {(message) => <Label tone="warning">{message()}</Label>}
        </If>
        <If when={answer()}>
          {(text) => (
            <SmoothScroll style={{ flexShrink: 1 }}>
              <Selectable>
                <Label variant="small">{text()}</Label>
              </Selectable>
            </SmoothScroll>
          )}
        </If>
      </View>
    </Modal>
  );
}
