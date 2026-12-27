import { type Layout, Palette, Screen } from "../../src/ui";
import type {
  ChatArchiveSettings,
  ConversationArgs,
  ConversationSummary,
} from "@yuki/client-contracts";
import {
  colorScheme,
  mount,
  signal,
  Text,
  UrlScheme,
  View,
  windowSize,
} from "nsh";
import { palette } from "../../src/components/theme";
import { ArchiveSettings } from "../../src/pages/settings/archive";
import { createHost, Host } from "../../src/services/host";

const time = Date.UTC(2026, 11, 15, 12);
function chat(id: string, name: string, archived = true): ConversationSummary {
  return {
    id,
    name,
    archived,
    kind: "group",
    projectId: "p",
    ...(archived ? { archivedAt: time } : {}),
    participants: [],
    stewardId: null,
    updatedAt: time,
    createdAt: time,
    lastSeq: 0,
    readSeq: 0,
    unread: 0,
    preview: "",
    lastMessageAt: null,
  };
}

function Fixture() {
  const host = createHost();
  const mode = UrlScheme.url()?.split("/").at(-1);
  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 960
        ? "tablet"
        : "desktop";
  const c = () => palette(colorScheme());
  const calls = signal<string[]>([]);
  let chats = [chat("a", "Planning"), chat("b", "Design")];
  let settings: ChatArchiveSettings = { deleteAfterDays: 7 };
  const draw = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "conversations.update",
        "tasks.setSettings",
        ...(mode === "old"
          ? []
          : [
              "conversations.deleteArchived",
              "conversations.setArchiveSettings",
            ]),
      ],
      targets: {
        conversations: {
          version: 1,
          revisions: {},
          sections: {
            list: [chat("live", "Still working", false)],
            archiveCounts: { chat: chats.length, group: 0 },
            ...(mode === "old" ? {} : { archiveSettings: settings }),
          },
        },
        archivedConversations: {
          version: 1,
          revisions: {},
          sections: { list: chats },
        },
        tasks: {
          version: 1,
          revisions: {},
          sections: {
            archived: [
              {
                id: "task",
                number: 27,
                status: "done",
                title: "Shipped task",
                archivedAt: time,
              },
            ],
          },
        },
      },
    }));
  };
  draw();
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    calls.update((log) => [
      ...log,
      `${target}.${action} ${JSON.stringify(args)}`,
    ]);
    if (action === "setArchiveSettings") {
      settings = args as ChatArchiveSettings;
      draw();
      return { settings } as T;
    }
    if (action === "deleteArchived") {
      if (mode === "fail") {
        throw new Error("Could not delete chats");
      }
      const { conversationIds } = args as ConversationArgs["deleteArchived"];
      chats = chats.filter((one) => !conversationIds.includes(one.id));
      draw();
      return { deleted: conversationIds } as T;
    }
    return {} as T;
  };
  return (
    <Host.Provider value={host}>
      <Palette.Provider value={c}>
        <Screen.Provider value={layout}>
          <View style={{ flex: 1, backgroundColor: c().canvas }}>
            <ArchiveSettings phone={layout() === "phone"} />
            <Text>{`Calls: ${calls().join(" | ")}`}</Text>
          </View>
        </Screen.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}
mount(() => <Fixture />);
