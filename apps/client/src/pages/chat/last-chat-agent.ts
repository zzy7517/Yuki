import { signal, Storage } from "nsh";
import { readStored } from "../../services/stored";

/** The agent last used to open a chat, on this device. */
const key = "yuki.last-chat-agent.v1";

const remembered = signal<string | undefined>();
let loaded = false;
let chosen = false;

function load(): void {
  if (loaded) {
    return;
  }
  loaded = true;
  void readStored(key)
    .then((raw) => {
      if (chosen || raw === null || raw === "") {
        return;
      }
      remembered.set(raw);
    })
    .catch(() => {});
}

/** The agent id last used to open a chat, once this device has said, or nothing yet. */
export function lastChatAgent(): string | undefined {
  load();
  return remembered();
}

/** Remember who a chat was just opened with, or switched to before its first message. */
export function rememberChatAgent(id: string): void {
  load();
  chosen = true;
  remembered.set(id);
  void Storage.setItem(key, id).catch(() => {});
}
