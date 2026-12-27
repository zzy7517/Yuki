/**
 * What a sidebar group offers on a right click (a long press on a touch screen): renaming it and
 * archiving it. The menu opens where it was asked for, as the layout shows menus (a popup off
 * phones, the bottom sheet on a phone); each choice opens its dialog.
 */
import {
  ActionItem,
  Button,
  Label,
  Modal,
  row,
  FieldDialog,
  control,
  space,
  weight,
} from "../ui";
import type { ConversationSummary } from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { type JSX, type Point, signal, View } from "nsh";

import { MenuFrame } from "../ui/menu-frame";

import { showToast, undoMs } from "../components/toast";

import { uiText } from "../i18n";
import { useHost } from "../services/host";
import { NotificationPreferences } from "../services/notification-preferences";
import { logProblem, problemText } from "../services/problem-text";
import { leaderOf } from "../services/conversation-kind";
import { leaderRefusal } from "../services/leader-refusal";
import {
  namedList,
  ResetProjectDialog,
  resetRefusalText,
} from "../components/reset-project-dialog";
import { openReplies } from "./group-sections";

const menuWidth = 188;
/** The group's name atop the phone's action sheet. */
const sheetHeaderHeight = 36;
/** Renaming and archiving go through `conversations.update`; a connection without it sees both dimmed. */
function useGroupsEditable() {
  const host = useHost();
  return (): boolean => host.can("conversations.update");
}

export function GroupMenu(props: {
  /** Home has a fixed title and stays in the list until the Leader is unbound. */
  pinned?: boolean;
  history?: boolean;
  group: ConversationSummary;
  /** Where it was asked for, in the row. */
  at: Point;
  onClose: () => void;
  onRename: () => void;
  /** Archives the group: at once when no reply of its members is open, else after `ArchiveGroup` asked. */
  onArchive: () => void;
  onResetContext: () => void;
  /** The chat works in folders of its own (a project's chat on this host): the way to change them. */
  onDirectories?: () => void;
}): JSX.Element {
  const host = useHost();
  const editable = useGroupsEditable();
  const notes = NotificationPreferences();
  const muted = (): boolean => notes.muted(props.group.id);
  /**
   * Whether the chat's name can be taken from what was said in it again: a chat of one, where
   * the host names chats at all. A group is named by its user, and Captain's chat is not here.
   */
  const renamable = (): boolean =>
    host.can("conversations.regenerateName") &&
    props.group.kind === "group" &&
    // An older host named a chat of one by what was said in it. This one names any
    // non-main free/direct chat (unbound, project-scoped, task-workspace, or forked).
    (props.group.type === undefined
      ? props.group.participants.length === 1
      : props.group.isMain !== true &&
        (props.group.type === "free" ||
          props.group.ownContext === true ||
          Boolean(props.group.directAgentId)));
  /** Takes the chat's name from its content again: the host derives a title and tidies it once. */
  function regenerate(): void {
    props.onClose();
    void host
      .call("conversations", "regenerateName", {
        conversationId: props.group.id,
      })
      .catch((problem) => {
        const code =
          problem instanceof WireError ? problem.problem?.code : undefined;
        showToast({
          title: uiText("regenerateNameFailed"),
          body:
            code === "nothing_to_name_by"
              ? uiText("regenerateNameEmpty")
              : problemBody(problem),
          tone: "red",
        });
      });
  }
  // The ellipsis says a dialog follows, which is only so while a reply stands open.
  const archiveLabel = (): string =>
    uiText(openReplies(props.group) > 0 ? "archiveGroupMenu" : "archive");
  return (
    <View
      style={{
        position: "absolute",
        left: props.at.x,
        top: props.at.y,
        width: 1,
        height: 1,
      }}
    >
      <MenuFrame
        open
        offset={0}
        onOpenChange={(open) => {
          if (!open) {
            props.onClose();
          }
        }}
        popupStyle={{
          width: menuWidth,
          paddingVertical: space[4],
        }}
        sheetHeader={
          <View
            style={{
              ...row,
              height: sheetHeaderHeight,
              paddingHorizontal: space[16],
            }}
          >
            <Label variant="small" tone="muted" lines={1} style={{ flex: 1 }}>
              {props.group.name}
            </Label>
          </View>
        }
        trigger={<View style={{ width: 1, height: 1 }} />}
      >
        <If when={props.pinned !== true && props.history !== true}>
          <ActionItem
            label={uiText("renameGroupMenu")}
            disabled={!editable()}
            onSelect={props.onRename}
          />
          <If when={renamable()}>
            <ActionItem
              label={uiText("regenerateNameMenu")}
              onSelect={regenerate}
            />
          </If>
        </If>
        <If when={props.history !== true}>
          <ActionItem
            label={uiText("resetContextMenu")}
            disabled={!editable()}
            onSelect={props.onResetContext}
          />
        </If>
        <If when={props.onDirectories}>
          <ActionItem
            label={uiText("topicDirectories")}
            onSelect={() => props.onDirectories?.()}
          />
        </If>
        <ActionItem
          label={uiText(muted() ? "unmuteChat" : "muteChat")}
          onSelect={() => {
            notes.setMuted(props.group.id, !muted());
          }}
        />
        <If when={props.pinned !== true}>
          <ActionItem
            label={archiveLabel()}
            disabled={!editable()}
            onSelect={props.onArchive}
          />
        </If>
        <If when={!editable()}>
          <Label
            variant="caption"
            tone="muted"
            style={{ paddingHorizontal: space[8], paddingVertical: space[8] }}
          >
            {uiText("groupsReadOnly")}
          </Label>
        </If>
      </MenuFrame>
    </View>
  );
}

export function RenameGroup(props: {
  group: ConversationSummary;
  phone: boolean;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const name = signal(props.group.name);
  const busy = signal(false);
  const error = signal("");
  const valid = (): boolean =>
    name().trim() !== "" && name().trim() !== props.group.name;
  async function save(): Promise<void> {
    if (busy() || !valid()) {
      return;
    }
    busy.set(true);
    try {
      await host.call("conversations", "update", {
        conversationId: props.group.id,
        name: name().trim(),
      });
      props.onClose();
    } catch (problem) {
      const message =
        problem instanceof Error ? problem.message : String(problem);
      // The host refuses a live group's name in the same project.
      error.set(
        /already exists/u.test(message)
          ? uiText("groupNameTaken")
          : problemText(problem),
      );
    } finally {
      busy.set(false);
    }
  }
  return (
    <FieldDialog
      title={uiText("renameGroupTitle")}
      label={uiText("groupName")}
      value={name()}
      phone={props.phone}
      busy={busy()}
      valid={valid()}
      error={error()}
      selectAll
      onChange={(next) => {
        name.set(next);
        error.set("");
      }}
      onSave={() => void save()}
      onClose={props.onClose}
    />
  );
}

/** Asks before a group with an open reply is archived. One without is archived at once from its
 * menu (`archiveGroupAhead`): archiving only marks the group, so a toast can take it back. */
export function ArchiveGroup(props: {
  group: ConversationSummary;
  phone: boolean;
  onClose: () => void;
  onArchived: (id: string) => void;
}): JSX.Element {
  const host = useHost();
  const busy = signal(false);
  // Closing ends the dialog's group: hold on to which one it was.
  const id = props.group.id;
  const running = (): number => openReplies(props.group);
  async function archive(): Promise<void> {
    if (busy()) {
      return;
    }
    // A group with no reply running is archived ahead of the host (#380), with a toast to take it
    // back; stopping replies cannot be taken back quietly, so that one waits for the host.
    if (!running()) {
      archiveGroupAhead(host, props.group);
      props.onArchived(id);
      props.onClose();
      return;
    }
    busy.set(true);
    const result = await host.action(() =>
      host.call("conversations", "update", {
        conversationId: id,
        archived: true,
      }),
    );
    busy.set(false);
    if (result === undefined) {
      return;
    }
    props.onArchived(id);
    props.onClose();
  }
  const title = (): string =>
    uiText("archiveGroupTitle", { name: props.group.name });
  const body = (): JSX.Element => (
    <>
      <Label variant="small" tone="muted">
        {uiText("archiveGroupBody")}
      </Label>
      <If when={running() > 0}>
        <Label variant="small" tone="warning">
          {running() === 1
            ? uiText("archiveGroupOneRunning")
            : uiText("archiveGroupRunning", { count: running() })}
        </Label>
      </If>
    </>
  );
  return (
    <Modal
      title={title()}
      phone={props.phone}
      sheet={props.phone}
      plainSheetHeader={props.phone}
      overPhoneNavigation
      hideHeader={props.phone}
      compact={!props.phone}
      titleWeight={weight.regular}
      dismissible={!busy()}
      onClose={props.onClose}
    >
      <If
        when={props.phone}
        else={
          <View style={{ paddingTop: space[8], gap: space[8] }}>
            {body()}
            <View
              style={{
                ...row,
                gap: space[8],
                justifyContent: "flex-end",
                paddingTop: space[12],
              }}
            >
              <Button
                label={uiText("cancel")}
                exit
                size={control.md}
                disabled={busy()}
                onPress={props.onClose}
              />
              <Button
                label={uiText("archive")}
                tone="danger"
                size={control.md}
                busy={busy()}
                onPress={() => void archive()}
              />
            </View>
          </View>
        }
      >
        <View
          style={{
            ...row,
            height: control.touch,
            paddingLeft: space[16],
            paddingRight: space[8],
          }}
        >
          <Label weight={weight.strong} style={{ flex: 1 }}>
            {title()}
          </Label>
        </View>
        <View style={{ paddingHorizontal: space[16], gap: space[8] }}>
          {body()}
        </View>
        <View style={{ padding: space[16], gap: space[8] }}>
          <Button
            label={uiText("archive")}
            tone="danger"
            size={control.touch}
            busy={busy()}
            onPress={() => void archive()}
          />
          <Button
            label={uiText("cancel")}
            exit
            size={control.touch}
            disabled={busy()}
            onPress={props.onClose}
          />
        </View>
      </If>
    </Modal>
  );
}

/**
 * Asks before a chat's context is cleared. In a project's chat (this host's version) what an
 * agent learned is one context across the project's topics: the host refuses a bare clear with
 * the topics it would reach (`shared_context_confirm`), the dialog then names every agent whose
 * context the clearing reaches and every topic, and "Clear all" sends the clear again for the
 * project. The call is read here itself, not through `host.action` (which only says a failure in
 * the error bar and answers nothing): a refusal that asks for agreement keeps the dialog open
 * with the scope shown, any other is said in the dialog, and it closes only once the context is
 * cleared.
 */
export function ResetGroupContext(props: {
  group: ConversationSummary;
  phone?: boolean;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const busy = signal(false);
  const failure = signal("");
  const running = (): number => openReplies(props.group);
  /**
   * The other topics of the project the agents' context is shared with, when the host asks for
   * them to be agreed to first: named in the dialog, and the clear goes out again for the project.
   */
  const shared = signal<string[] | undefined>();
  /** A project's chat: what its agents learned is one context across the chats. */
  const projectChat = (): boolean => props.group.type === "project";
  /** Every agent whose context the clearing reaches: each that took part in the chat. */
  const agents = (): string[] => {
    if (
      props.group.directAgentId !== undefined &&
      props.group.directAgentId !== ""
    ) {
      return [props.group.directAgentId];
    }
    const tookPart = props.group.participants.map((one) => one.agentId);
    const leader = leaderOf(props.group);
    if (tookPart.length > 0) {
      return tookPart;
    }
    return leader !== null && leader !== "" ? [leader] : [];
  };
  const agentNames = (): string[] =>
    agents().map((id) => host.agent(id)?.name ?? id);
  async function reset(scope?: "project"): Promise<void> {
    if (busy() || running() > 0) {
      return;
    }
    busy.set(true);
    failure.set("");
    let cleared = false;
    try {
      await host.call("conversations", "resetContext", {
        conversationId: props.group.id,
        ...(scope ? { scope } : {}),
      });
      cleared = true;
    } catch (problem) {
      logProblem(problem);
      const refused = leaderRefusal(problem);
      if (refused?.code === "shared_context_confirm") {
        shared.set(refused.conversations);
      } else {
        failure.set(resetRefusalText(problem, host.names));
      }
    } finally {
      busy.set(false);
    }
    if (!cleared) {
      return;
    }
    showToast({ title: uiText("contextClearedToast") });
    props.onClose();
  }
  /** The first question: this chat's context, and that in a project's chat it is shared. */
  const ask = (): JSX.Element => {
    const body = (): JSX.Element => (
      <>
        <Label variant="small" tone="muted">
          {uiText("resetContextBody")}
        </Label>
        <If
          when={
            projectChat() &&
            (props.group.directAgentId === undefined ||
              props.group.directAgentId === "")
          }
        >
          <Label variant="small">
            {uiText(
              agents().length > 1 ? "resetSharedFirstMany" : "resetSharedFirst",
              agents().length > 1
                ? { names: namedList(agentNames()) }
                : { name: namedList(agentNames()) },
            )}
          </Label>
        </If>
        <If when={failure()}>
          <Label variant="small" tone="red">
            {failure()}
          </Label>
        </If>
        <If when={running() > 0}>
          <Label variant="small" tone="warning">
            {uiText("resetContextRunning")}
          </Label>
        </If>
      </>
    );
    return (
      <Modal
        title={uiText("resetContextTitle", { name: props.group.name })}
        phone={props.phone}
        sheet={props.phone}
        plainSheetHeader={props.phone}
        overPhoneNavigation
        hideHeader={props.phone}
        compact={props.phone !== true}
        titleWeight={weight.regular}
        dismissible={!busy()}
        onClose={props.onClose}
      >
        <View style={{ paddingTop: space[8], gap: space[8] }}>
          {body()}
          <View
            style={{
              ...row,
              gap: space[8],
              justifyContent: "flex-end",
              paddingTop: space[12],
            }}
          >
            <Button
              label={uiText("cancel")}
              exit
              size={props.phone === true ? control.touch : control.md}
              disabled={busy()}
              onPress={props.onClose}
            />
            <Button
              label={uiText("resetContextConfirm")}
              tone="danger"
              size={props.phone === true ? control.touch : control.md}
              busy={busy()}
              disabled={running() > 0}
              onPress={() => void reset()}
            />
          </View>
        </View>
      </Modal>
    );
  };
  return (
    <If when={shared() ? { topics: shared()! } : undefined} else={ask()}>
      {(asked) => (
        <ResetProjectDialog
          direct={
            props.group.directAgentId !== undefined &&
            props.group.directAgentId !== ""
          }
          agents={agents()}
          topics={asked().topics}
          phone={props.phone === true}
          busy={busy()}
          error={failure()}
          onConfirm={() => void reset("project")}
          onClose={props.onClose}
        />
      )}
    </If>
  );
}

type Host = ReturnType<typeof useHost>;

const problemBody = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Marks a group archived or live ahead of the host: it moves in the list at once, and the host's
 * copy says the same a moment later (`optimistic`). */
async function markArchived(
  host: Host,
  id: string,
  archived: boolean,
): Promise<void> {
  await host.optimistic(id, { archived }, async () => {
    await host.call("conversations", "update", {
      conversationId: id,
      archived,
    });
  });
}

/** The archive toast appears immediately. A failed write rolls back on the host and can be retried. */
async function confirmArchiveChange(
  host: Host,
  group: ConversationSummary,
  archived: boolean,
): Promise<boolean> {
  try {
    await markArchived(host, group.id, archived);
    return true;
  } catch (error) {
    showToast({
      title: uiText(archived ? "groupArchiveFailed" : "groupRestoreFailed"),
      body: problemBody(error),
      tone: "red",
      action: {
        label: uiText("retry"),
        onPress: () => {
          if (archived) {
            archiveGroupAhead(host, group);
          } else {
            restoreGroup(host, group);
          }
        },
      },
    });
    return false;
  }
}

/**
 * Archives a group ahead of the host: it leaves the sidebar at once, and a toast can bring it
 * back for `undoMs`. "Undo" marks it live again once the host has it archived; it stands
 * where it did before, as the arrangement (`groupsOrder`) kept its place while it was away, as
 * it does for any group that is archived.
 */
export function archiveGroupAhead(
  host: Host,
  group: ConversationSummary,
): void {
  const archived = confirmArchiveChange(host, group, true);
  async function undo(): Promise<void> {
    if (await archived) {
      try {
        await markArchived(host, group.id, false);
      } catch {
        // The host drops its optimistic change on failure, leaving the row archived.
      }
    }
  }
  showToast({
    title: uiText("groupArchivedToast", { name: group.name }),
    duration: undoMs,
    action: {
      label: uiText("undo"),
      onPress: () => {
        void undo();
      },
    },
  });
}

/**
 * Brings an archived group back ahead of the host (its row in the archived section). It says so:
 * the group goes back into a section that may be folded, where its row may not show.
 */
export function restoreGroup(host: Host, group: ConversationSummary): void {
  void confirmArchiveChange(host, group, false);
  showToast({ title: uiText("groupRestoredToast", { name: group.name }) });
}
