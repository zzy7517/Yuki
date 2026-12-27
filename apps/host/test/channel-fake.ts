import { expectPresent } from "../../../test/expect-present";
import { vi } from "vitest";
import type { CHANNEL_PLATFORMS } from "@yuki/client-contracts";
import { platforms } from "../src/channels/platforms";
import { pushSession } from "../src/channels/socket";
import type { Inbound } from "../src/channels/parse";

export const fakePlatform = (name: (typeof CHANNEL_PLATFORMS)[number]) => {
  const platform = platforms[name];
  const sockets = new Map<string, (frame: unknown) => void>();
  const replies: string[] = [];
  const failures = new Map<string, (error: Error) => void>();
  let broken = false;
  vi.spyOn(platform, "open").mockImplementation((account, signal) =>
    pushSession(
      async (emit, _signal, die) => {
        failures.set(account.id, die);
        sockets.set(account.id, emit);
        return { account: account.token, close() {} };
      },
      (data) => data as Inbound,
      signal,
    ),
  );
  if (platform.senderName) {
    vi.spyOn(platform, "senderName").mockResolvedValue("test");
  }
  if (platform.typing) {
    vi.spyOn(platform, "typing").mockResolvedValue();
  }
  if (platform.clearTyping) {
    vi.spyOn(platform, "clearTyping").mockResolvedValue();
  }
  vi.spyOn(platform, "send").mockImplementation(async (account, out) => {
    if (broken) {
      throw new Error("denied " + account.token + " " + account.appKey);
    }
    replies.push(`${account.id}/${out.replyTo}`);
  });
  return {
    replies,
    disconnect: (id: string) => {
      expectPresent(failures.get(id))(new Error("Disconnected"));
    },
    fail: () => {
      broken = true;
    },
    emit(account: string, sender: string, id: string, text: string) {
      expectPresent(sockets.get(account))({
        senderId: sender,
        senderName: sender,
        id,
        text,
        cursor: id,
        replyTo: `dm-${sender}`,
      });
    },
  };
};
