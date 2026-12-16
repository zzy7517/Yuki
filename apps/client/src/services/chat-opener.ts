/*
 * The way into a chat for what has no page of its own: the composer's outbox, when the host
 * refuses a message because an agent is at work in another topic, offers to open that topic.
 * The workspace says how a chat is opened (`setChatOpener`); nothing else needs to know.
 */
let opener: ((id: string) => void) | undefined;

export function setChatOpener(open: (id: string) => void): void {
  opener = open;
}

/** Opens the chat `id` where the person is looking; nothing while no workspace is up. */
export function openChat(id: string): void {
  opener?.(id);
}
