import { type Point, View, type JSX } from "nsh";
import { MenuFrame } from "../ui/menu-frame";
import { uiText } from "../i18n";
import { useHost } from "../services/host";
import { type InboxItemView } from "@yuki/client-contracts";
import { showToast, undoMs } from "../components/toast";
import { inboxOpenUnread, inboxTrail } from "../services/inbox-trail";
import { chatUnreadTotal } from "../services/unread";
import { ActionItem, space } from "../ui";

interface NavigationCounts {
  navCount: (page: string) => number;
  selectedChat: (props: { selected?: string; taskId: string }) => string;
}

/** An inbox trail keeps the linked chat selected while its task is open. */
export function useNavigationCounts(): NavigationCounts {
  const host = useHost();
  const selectedChat = (props: {
    selected?: string;
    taskId: string;
  }): string => {
    if (props.selected !== undefined && props.selected !== "") {
      return props.selected;
    }
    if (!props.taskId || inboxTrail()?.includes(props.taskId) !== true) {
      return "";
    }
    return (
      host.tasks().find((task) => task.id === props.taskId)?.conversationId ??
      host
        .list<InboxItemView>("inbox", "items")
        .find((item) => item.taskId === props.taskId)?.conversationId ??
      ""
    );
  };
  function navCount(page: string): number {
    if (page === "pending") {
      return inboxOpenUnread(host.list<InboxItemView>("inbox", "items"));
    }
    if (page === "chat") {
      return chatUnreadTotal(host.conversations());
    }
    return 0;
  }
  return { navCount, selectedChat };
}

/** The sidebar row's menu: mark every open inbox row read. */
const inboxMenuWidth = 220;

export function InboxReadMenu(props: {
  at: Point;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  async function undo(ids: string[]): Promise<void> {
    try {
      await host.call("inbox", "markRead", { ids, unread: true });
    } catch {
      // The inbox is republished by the host on the next connection.
    }
  }
  async function read(): Promise<void> {
    const result = await host.action(async () => {
      const marked = await host.call<{ ids: string[] }>(
        "inbox",
        "markAllRead",
        {},
      );
      return marked;
    });
    const ids = result?.ids ?? [];
    if (ids.length === 0) {
      return;
    }
    showToast({
      title: uiText("inboxReadToast"),
      duration: undoMs,
      action: {
        label: uiText("undo"),
        onPress: () => {
          void undo(ids);
        },
      },
    });
  }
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
          width: inboxMenuWidth,
          paddingVertical: space[4],
        }}
        trigger={<View style={{ width: 1, height: 1 }} />}
      >
        <ActionItem
          label={uiText("inboxMarkAllRead")}
          onSelect={() => {
            props.onClose();
            void read();
          }}
        />
      </MenuFrame>
    </View>
  );
}
