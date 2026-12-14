export const islandMessages = {
  // The line at the top (docs/DESIGN.md §17): unread tasks and unread group chats.
  // One of them is named; more than one is counted.
  islandUnreadTasks: ["{{count}} unread tasks", "{{count}} 个未读任务"],
  islandUnreadChats: ["{{count}} unread chats", "{{count}} 个未读群聊"],
  islandUnreadTaskHeading: ["Unread tasks", "未读任务"],
  islandUnreadChatHeading: ["Unread chats", "未读群聊"],
  islandKindTask: ["Task", "任务"],
  islandKindChat: ["Chat", "群聊"],
  // The card's way to the inbox, where the unread tasks live.
  islandOpenInbox: ["Inbox", "收件箱"],
  // The rows a group has past the few it lists.
  islandMoreRows: ["{{count}} more", "还有 {{count}} 条"],
  // What the line says to a screen reader, from its own words.
  islandSummary: ["The line at the top: {{what}}", "顶上那行：{{what}}"],
};
