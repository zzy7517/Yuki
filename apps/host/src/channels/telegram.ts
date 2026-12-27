import { isRecord } from "@yuki/json";
/**
 * Telegram: long-poll `getUpdates` for private messages, and send the reply back
 * as HTML, in pieces, with its files. The bot token is a path segment, so a
 * failure never quotes the URL.
 */
import { isPictureType, MAX_ATTACHMENT_BYTES } from "@yuki/client-contracts";
import type { ChannelMark } from "./mark";
import type { Outbound, OutboundFile } from "./outbound";
import {
  type InboundFile,
  ChannelError,
  telegramInbound,
  type Inbound,
} from "./parse";
import type { ChannelRecord } from "./store";
import { platformBytes, platformFetch } from "./http";

export interface ChannelSession {
  account?: string | undefined;
  poll(
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<{
    messages: Inbound[];
    cursor: string;
  }>;
  close(): void;
}

const root = (token: string): string =>
  `https://api.telegram.org/bot${encodeURIComponent(token)}`;

export async function openTelegram(
  channel: ChannelRecord,
  signal: AbortSignal,
): Promise<ChannelSession> {
  const bot = await platformFetch(
    `${root(channel.token)}/getMe`,
    { signal },
    channel.token,
  );
  if (
    !isRecord(bot) ||
    bot.ok !== true ||
    !isRecord(bot.result) ||
    typeof bot.result.id !== "number"
  ) {
    throw new ChannelError("Telegram could not verify the bot");
  }
  const { id } = bot.result;
  const closed = new AbortController();
  return {
    account: String(id),
    async poll(cursor, pollSignal) {
      const offset =
        cursor === null || cursor === "" ? "" : `&offset=${cursor}`;
      const body = await platformFetch(
        `${root(channel.token)}/getUpdates?timeout=25${offset}`,
        { signal: AbortSignal.any([signal, pollSignal, closed.signal]) },
        channel.token,
      );
      const parsed = telegramInbound(body);
      if (parsed === undefined) {
        throw new ChannelError("Telegram did not answer with updates");
      }
      return {
        messages: parsed.messages,
        cursor: parsed.cursor === "" ? (cursor ?? "") : parsed.cursor,
      };
    },
    close() {
      closed.abort();
    },
  };
}

export async function sendTelegram(
  channel: ChannelRecord,
  outbound: Outbound,
  signal: AbortSignal,
): Promise<void> {
  for (const piece of outbound.pieces) {
    await sendText(channel, outbound.replyTo, piece, outbound.quoteId, signal);
  }
  for (const file of outbound.files) {
    await sendFile(channel, outbound.replyTo, file, outbound.quoteId, signal);
  }
}

/** `sendChatAction` shows "typing" for a few seconds. One call, not a loop. */
export async function typeTelegram(
  channel: ChannelRecord,
  mark: ChannelMark,
  signal: AbortSignal,
): Promise<void> {
  await call(
    channel,
    "sendChatAction",
    {
      chat_id: mark.replyTo,
      action: "typing",
    },
    signal,
  );
}

/** `getFile`, then the file URL. A miss is nothing, so the chat can say a file arrived. */
export async function pullTelegram(
  channel: ChannelRecord,
  file: InboundFile,
  signal: AbortSignal,
): Promise<OutboundFile | undefined> {
  try {
    const body = await platformFetch(
      `${root(channel.token)}/getFile?file_id=${encodeURIComponent(file.ref)}`,
      { signal },
      channel.token,
    );
    const result = (
      body as { result?: { file_path?: unknown; file_size?: unknown } }
    ).result;
    if (
      typeof result?.file_size === "number" &&
      result.file_size > MAX_ATTACHMENT_BYTES
    ) {
      return undefined;
    }
    if (typeof result?.file_path !== "string" || result.file_path === "") {
      return undefined;
    }
    const path = result.file_path
      .split("/")
      .map((part) => encodeURIComponent(part))
      .join("/");
    const bytes = await platformBytes(
      `https://api.telegram.org/file/bot${encodeURIComponent(channel.token)}/${path}`,
      { signal },
      MAX_ATTACHMENT_BYTES,
    );
    if (bytes === undefined) {
      return undefined;
    }
    return {
      name: file.name,
      contentType: file.contentType ?? "application/octet-stream",
      bytes,
    };
  } catch {
    return undefined;
  }
}

async function sendText(
  channel: ChannelRecord,
  replyTo: string,
  piece: Outbound["pieces"][number],
  quoteId: string | undefined,
  signal: AbortSignal,
): Promise<void> {
  const reply = replyParameters(quoteId);
  try {
    await call(
      channel,
      "sendMessage",
      {
        chat_id: replyTo,
        text: piece.body,
        parse_mode: "HTML",
        ...(reply === undefined ? {} : { reply_parameters: reply }),
      },
      signal,
    );
  } catch (error) {
    // HTML the platform rejects is sent as the markdown it was cut from.
    if (!(error instanceof ChannelError) || !error.message.includes("400")) {
      throw error;
    }
    await call(
      channel,
      "sendMessage",
      {
        chat_id: replyTo,
        text: piece.source,
        ...(reply === undefined ? {} : { reply_parameters: reply }),
      },
      signal,
    );
  }
}

async function sendFile(
  channel: ChannelRecord,
  replyTo: string,
  file: OutboundFile,
  quoteId: string | undefined,
  signal: AbortSignal,
): Promise<void> {
  const photo = isPictureType(file.contentType);
  const form = new FormData();
  form.append("chat_id", replyTo);
  form.append(
    photo ? "photo" : "document",
    new Blob([file.bytes], { type: file.contentType }),
    file.name,
  );
  const reply = replyParameters(quoteId);
  if (reply !== undefined) {
    form.append("reply_parameters", JSON.stringify(reply));
  }
  await call(channel, photo ? "sendPhoto" : "sendDocument", form, signal);
}

function replyParameters(
  quoteId: string | undefined,
): { message_id: number } | undefined {
  if (quoteId === undefined || !/^\d+$/u.test(quoteId)) {
    return undefined;
  }
  return { message_id: Number(quoteId) };
}

async function call(
  channel: ChannelRecord,
  method: string,
  body: Record<string, unknown> | FormData,
  signal: AbortSignal,
): Promise<void> {
  const init: RequestInit =
    body instanceof FormData
      ? { method: "POST", body }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        };
  const answered = await platformFetch(
    `${root(channel.token)}/${method}`,
    { ...init, signal },
    channel.token,
  );
  const read = answered as { ok?: unknown; description?: unknown } | null;
  if (read?.ok === false) {
    throw new ChannelError(
      typeof read.description === "string" && read.description !== ""
        ? read.description
        : "Telegram refused the message",
    );
  }
}
