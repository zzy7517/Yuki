import { type ConversationSummary } from "@yuki/client-contracts";
import { type JSX, type Point, signal, type Signal } from "nsh";
import { openReplies } from "./group-sections";
import { useHost } from "../services/host";
import {
  ArchiveGroup,
  archiveGroupAhead,
  GroupMenu,
  RenameGroup,
  ResetGroupContext,
} from "./group-actions";
import type { ChatCatalog } from "./chat-catalog";

export interface ChatActions {
  menu: Signal<{ id: string; at: Point } | undefined>;
  renaming: Signal<string>;
  resetting: Signal<string>;
  archiving: Signal<string>;
  archive: (group: ConversationSummary) => void;
  onArchived: (id: string) => void;
}

export function useChatActions(props: {
  onArchived: (id: string) => void;
}): ChatActions {
  const host = useHost();
  const menu = signal<{ id: string; at: Point } | undefined>();
  const renaming = signal("");
  const resetting = signal("");
  const archiving = signal("");
  function archive(group: ConversationSummary): void {
    if (openReplies(group) > 0) {
      archiving.set(group.id);
      return;
    }
    archiveGroupAhead(host, group);
    props.onArchived(group.id);
  }
  const onArchived = (id: string): void => {
    props.onArchived(id);
  };
  return { menu, renaming, resetting, archiving, archive, onArchived };
}

/** Task workspace menus sit outside the scroll area. Picker menus are anchored on their row. */
export function ChatDialogs(props: {
  actions: ChatActions;
  catalog: ChatCatalog;
  workspaceMenus?: boolean;
}): JSX.Element {
  const { named, phone } = props.catalog;
  const { menu, renaming, resetting, archiving, archive, onArchived } =
    props.actions;
  return (
    <>
      <If when={named(renaming())}>
        {(group) => (
          <RenameGroup
            group={group()}
            phone={phone()}
            onClose={() => {
              renaming.set("");
            }}
          />
        )}
      </If>
      <If
        when={((): { at: Point; group: ConversationSummary } | undefined => {
          const opened = props.workspaceMenus === true ? menu() : undefined;
          const group = opened ? named(opened.id) : undefined;
          return opened && group?.workspaceTask
            ? { at: opened.at, group }
            : undefined;
        })()}
      >
        {(opened) => (
          <GroupMenu
            pinned={false}
            group={opened().group}
            at={opened().at}
            onClose={() => {
              menu.set(undefined);
            }}
            onRename={() => {
              const id = opened().group.id;
              menu.set(undefined);
              renaming.set(id);
            }}
            onArchive={() => {
              const group = opened().group;
              menu.set(undefined);
              archive(group);
            }}
            onResetContext={() => {
              const id = opened().group.id;
              menu.set(undefined);
              resetting.set(id);
            }}
          />
        )}
      </If>
      <If when={named(resetting())}>
        {(group) => (
          <ResetGroupContext
            group={group()}
            phone={phone()}
            onClose={() => {
              resetting.set("");
            }}
          />
        )}
      </If>
      <If when={named(archiving())}>
        {(group) => (
          <ArchiveGroup
            group={group()}
            phone={phone()}
            onClose={() => {
              archiving.set("");
            }}
            onArchived={onArchived}
          />
        )}
      </If>
    </>
  );
}
