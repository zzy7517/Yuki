import type {
  ConversationSummary,
  InboxItemView,
} from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View } from "nsh";
import { Island } from "../../src/components/island";
import {
  createNotificationPreferences,
  NotificationPreferences,
} from "../../src/services/notification-preferences";

/*
 * The island (docs/DESIGN.md §17), drawn from data as the host sends it, picked by the opening URL:
 * yuki://fixture/busy   one unread task and one unread group chat;
 * yuki://fixture/one    one unread group chat and nothing else;
 * yuki://fixture/phone  the same as busy, on a phone;
 * yuki://fixture/quiet  nothing unread.
 *
 * Pressing writes what it opened under the line.
 */

const now = 1_000_000;

const taskRow: InboxItemView = {
  id: "row-1",
  taskId: "task-9",
  kind: "review",
  unread: true,
  archived: false,
  snoozeUntil: null,
  held: 0,
  woke: null,
  title: "Write the island",
  number: 7,
  detail: "",
  status: null,
  actorAgentId: "ada",
  conversationId: "chat-1",
  messageId: null,
  at: now - 1000,
};

const group: ConversationSummary = {
  id: "chat-1",
  projectId: "project",
  kind: "group",
  name: "Changelog",
  archived: false,
  stewardId: null,
  participants: [],
  lastSeq: 2,
  readSeq: 0,
  unread: 2,
  preview: "",
  lastMessageAt: now - 500,
  createdAt: 0,
  updatedAt: now - 500,
};

const scenario = UrlScheme.url()?.replace("yuki://fixture/", "") ?? "";
const quiet = scenario === "quiet";
const alone = scenario === "one";

function App() {
  const notes = createNotificationPreferences();
  const opened = signal("");
  return (
    <NotificationPreferences.Provider value={notes}>
      <View style={{ flex: 1 }}>
        <Island
          phone={scenario === "phone"}
          conversations={() => (quiet ? [] : [group])}
          inbox={() => (quiet || alone ? [] : [taskRow])}
          onOpenConversation={(id) => {
            opened.set(`conversation ${id}`);
          }}
          onOpenTask={(id) => {
            opened.set(`task ${id}`);
          }}
          onOpenInbox={() => {
            opened.set("inbox");
          }}
        />
        <View style={{ paddingTop: 240, gap: 8 }}>
          <Text>{notes.island() ? "island on" : "island off"}</Text>
          <Text>{opened()}</Text>
        </View>
      </View>
    </NotificationPreferences.Provider>
  );
}

mount(() => <App />);
