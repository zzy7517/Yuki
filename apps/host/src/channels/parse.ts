/**
 * What each platform's payload is, as a direct message or nothing. The session that fetches
 * (`telegram.ts` and the sockets) asks these; a test can too, without a network.
 */

import {
  isPictureExtension,
  isPictureFileName,
  isPictureType,
} from "@yuki/client-contracts";

/** A picture or a file on an inbound message. `ref` is what that platform downloads it by. */
export interface InboundFile {
  kind: "image" | "file";
  name: string;
  ref: string;
  contentType?: string | undefined;
  size?: number | undefined;
}

export interface Inbound {
  id: string;
  /** The read position after this message. */
  cursor: string;
  senderId: string;
  senderName: string;
  text: string;
  /** Where a reply to this person goes: a chat id, a channel id, or a one-shot webhook. */
  replyTo: string;
  /** The platform's id for this message, when a reply can hang on it. */
  quoteId?: string | undefined;
  /** Pictures and files. A message of only these is still a message. */
  files?: InboundFile[] | undefined;
}

/** The line the conversation shows when a picture or a file could not be fetched. */
export function fileNote(file: InboundFile): string {
  const fallback = file.kind === "image" ? "图片" : "文件";
  const name = file.name.trim() === "" ? fallback : file.name.trim();
  return file.kind === "image"
    ? `发来了一张图：${name}`
    : `发来了一个文件：${name}`;
}

export class ChannelAuthError extends Error {
  constructor(message = "the platform refused the token") {
    super(message);
    this.name = "ChannelAuthError";
  }
}

export class ChannelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelError";
  }
}

/** The conversation the channel writes into is gone or archived. */
export class TargetUnavailable extends Error {
  constructor() {
    super("the conversation this channel writes into is not there");
    this.name = "TargetUnavailable";
  }
}

interface TelegramFile {
  file_id?: unknown;
  file_name?: unknown;
  mime_type?: unknown;
  file_size?: unknown;
}

interface TelegramUpdate {
  update_id?: unknown;
  message?: {
    message_id?: unknown;
    text?: unknown;
    caption?: unknown;
    from?: { id?: unknown; first_name?: unknown; username?: unknown };
    chat?: { id?: unknown; type?: unknown };
    photo?: TelegramFile[];
    document?: TelegramFile;
  };
}

function telegramFiles(
  message: NonNullable<TelegramUpdate["message"]>,
): InboundFile[] {
  const files: InboundFile[] = [];
  const photos = message.photo;
  if (Array.isArray(photos) && photos.length > 0) {
    const last = photos[photos.length - 1];
    if (last !== undefined && typeof last.file_id === "string") {
      files.push({
        kind: "image",
        name: "photo.jpg",
        ref: last.file_id,
        contentType: "image/jpeg",
        ...(typeof last.file_size === "number" ? { size: last.file_size } : {}),
      });
    }
  }
  const document = message.document;
  if (document !== undefined && typeof document.file_id === "string") {
    const name =
      typeof document.file_name === "string" && document.file_name !== ""
        ? document.file_name
        : "file";
    const contentType =
      typeof document.mime_type === "string" ? document.mime_type : undefined;
    files.push({
      kind: isPictureType(contentType) ? "image" : "file",
      name,
      ref: document.file_id,
      ...(contentType === undefined ? {} : { contentType }),
      ...(typeof document.file_size === "number"
        ? { size: document.file_size }
        : {}),
    });
  }
  return files;
}

/** Telegram `getUpdates`: private text messages, and the offset to ask from next. */
export function telegramInbound(
  body: unknown,
): { messages: Inbound[]; cursor: string } | undefined {
  const result = (body as { ok?: unknown; result?: unknown } | null)?.result;
  if (!Array.isArray(result)) {
    return undefined;
  }
  const messages: Inbound[] = [];
  let cursor = "";
  for (const raw of result) {
    const update = raw as TelegramUpdate;
    if (typeof update.update_id !== "number") {
      continue;
    }
    cursor = String(update.update_id + 1);
    const message = update.message;
    if (message?.chat?.type !== "private") {
      continue;
    }
    const text =
      typeof message.text === "string"
        ? message.text
        : typeof message.caption === "string"
          ? message.caption
          : "";
    const files = telegramFiles(message);
    if (text.trim() === "" && files.length === 0) {
      continue;
    }
    const from = message.from;
    const senderId = typeof from?.id === "number" ? String(from.id) : undefined;
    const chatId =
      typeof message.chat?.id === "number"
        ? String(message.chat.id)
        : undefined;
    if (senderId === undefined || chatId === undefined) {
      continue;
    }
    const name =
      typeof from?.first_name === "string" && from.first_name !== ""
        ? from.first_name
        : typeof from?.username === "string"
          ? from.username
          : senderId;
    const quoteId =
      typeof message.message_id === "number"
        ? String(message.message_id)
        : undefined;
    messages.push({
      id: String(update.update_id),
      cursor,
      senderId,
      senderName: name,
      text,
      replyTo: chatId,
      ...(quoteId === undefined ? {} : { quoteId }),
      ...(files.length === 0 ? {} : { files }),
    });
  }
  return { messages, cursor };
}

interface DiscordMessage {
  id?: unknown;
  channel_id?: unknown;
  guild_id?: unknown;
  content?: unknown;
  author?: { id?: unknown; username?: unknown; bot?: unknown };
  attachments?: {
    filename?: unknown;
    url?: unknown;
    content_type?: unknown;
    size?: unknown;
  }[];
}

function discordFiles(message: DiscordMessage): InboundFile[] {
  if (!Array.isArray(message.attachments)) {
    return [];
  }
  const files: InboundFile[] = [];
  for (const row of message.attachments) {
    if (typeof row.url !== "string" || row.url === "") {
      continue;
    }
    const name =
      typeof row.filename === "string" && row.filename !== ""
        ? row.filename
        : "file";
    const contentType =
      typeof row.content_type === "string" ? row.content_type : undefined;
    const image = isPictureType(contentType) || isPictureFileName(name);
    files.push({
      kind: image ? "image" : "file",
      name,
      ref: row.url,
      ...(contentType === undefined ? {} : { contentType }),
      ...(typeof row.size === "number" ? { size: row.size } : {}),
    });
  }
  return files;
}

/** A Discord Gateway dispatch, when it is a person's direct message. */
export function discordInbound(event: unknown): Inbound | undefined {
  const frame = event as { t?: unknown; d?: DiscordMessage };
  if (frame.t !== "MESSAGE_CREATE") {
    return undefined;
  }
  const message = frame.d;
  if (message === undefined || message.guild_id !== undefined) {
    return undefined;
  }
  if (message.author?.bot === true) {
    return undefined;
  }
  if (
    typeof message.id !== "string" ||
    typeof message.channel_id !== "string" ||
    typeof message.author?.id !== "string"
  ) {
    return undefined;
  }
  const text = typeof message.content === "string" ? message.content : "";
  const files = discordFiles(message);
  if (text.trim() === "" && files.length === 0) {
    return undefined;
  }
  return {
    id: message.id,
    cursor: message.id,
    senderId: message.author.id,
    senderName:
      typeof message.author.username === "string"
        ? message.author.username
        : message.author.id,
    text,
    replyTo: message.channel_id,
    quoteId: message.id,
    ...(files.length === 0 ? {} : { files }),
  };
}

interface DingMessage {
  msgId?: unknown;
  senderStaffId?: unknown;
  senderId?: unknown;
  senderNick?: unknown;
  sessionWebhook?: unknown;
  text?: { content?: unknown };
  msgtype?: unknown;
  /** `"1"` is a direct chat. `"2"` is a group, which is not read. */
  conversationType?: unknown;
  robotCode?: unknown;
  content?: unknown;
}

const DING_TYPES = new Set(["text", "picture", "file", "richText"]);

function dingRef(code: string, robot: string): string {
  return robot === "" ? code : `${code}\n${robot}`;
}

/** Text and pictures or files from a DingTalk robot callback. A group is nothing. */
function dingParts(
  data: DingMessage,
): { text: string; files: InboundFile[] } | undefined {
  const type = data.msgtype;
  if (String(data.conversationType) !== "1") {
    return undefined;
  }
  if (
    type !== undefined &&
    (typeof type !== "string" || !DING_TYPES.has(type))
  ) {
    return undefined;
  }
  const robot = typeof data.robotCode === "string" ? data.robotCode : "";
  const content = data.content;
  const files: InboundFile[] = [];
  const texts: string[] = [];
  const add = (code: unknown, name: string, kind: "image" | "file"): void => {
    if (typeof code !== "string" || code === "") {
      return;
    }
    files.push({ kind, name, ref: dingRef(code, robot) });
  };
  if (type === "text" || type === undefined) {
    if (typeof data.text?.content === "string") {
      texts.push(data.text.content);
    }
  } else if (type === "picture") {
    const picture =
      content !== null && typeof content === "object"
        ? (content as { downloadCode?: unknown; pictureDownloadCode?: unknown })
        : {};
    const code = picture.downloadCode ?? picture.pictureDownloadCode;
    if (typeof code === "string" && code !== "") {
      add(code, "photo.jpg", "image");
    } else {
      files.push({ kind: "image", name: "photo.jpg", ref: "" });
    }
  } else if (type === "file") {
    const file =
      content !== null && typeof content === "object"
        ? (content as { downloadCode?: unknown; fileName?: unknown })
        : {};
    const name =
      typeof file.fileName === "string" && file.fileName !== ""
        ? file.fileName
        : "file";
    if (typeof file.downloadCode === "string" && file.downloadCode !== "") {
      add(file.downloadCode, name, "file");
    } else {
      files.push({ kind: "file", name, ref: "" });
    }
  } else if (
    type === "richText" &&
    content !== null &&
    typeof content === "object"
  ) {
    const rich = (content as { richText?: unknown }).richText;
    if (Array.isArray(rich)) {
      for (const item of rich) {
        if (item === null || typeof item !== "object") {
          continue;
        }
        const row = item as {
          text?: unknown;
          type?: unknown;
          downloadCode?: unknown;
          pictureDownloadCode?: unknown;
        };
        if (typeof row.text === "string" && row.text !== "") {
          texts.push(row.text);
        }
        if (
          row.type === "picture" ||
          row.downloadCode !== undefined ||
          row.pictureDownloadCode !== undefined
        ) {
          add(
            row.downloadCode ?? row.pictureDownloadCode,
            "photo.jpg",
            "image",
          );
        }
      }
    }
  }
  return { text: texts.join("").trim(), files };
}

/** A DingTalk stream frame for a robot text message, and the ack that frame wants. */
export function dingtalkInbound(frame: unknown):
  | {
      message?: Inbound;
      ack: Record<string, unknown>;
    }
  | undefined {
  const row = frame as {
    type?: unknown;
    headers?: { messageId?: unknown; topic?: unknown };
    data?: unknown;
  };
  const messageId = row.headers?.messageId;
  if (typeof messageId !== "string") {
    return undefined;
  }
  const ack = {
    code: 200,
    headers: { contentType: "application/json", messageId },
    message: "OK",
    data: "{}",
  };
  if (row.type !== "CALLBACK") {
    return { ack };
  }
  if (row.headers?.topic !== "/v1.0/im/bot/messages/get") {
    return { ack };
  }
  let data: DingMessage;
  try {
    data = JSON.parse(
      typeof row.data === "string" ? row.data : "",
    ) as DingMessage;
  } catch {
    return { ack };
  }
  const parts = dingParts(data);
  const senderId =
    typeof data.senderStaffId === "string" && data.senderStaffId !== ""
      ? data.senderStaffId
      : typeof data.senderId === "string"
        ? data.senderId
        : undefined;
  if (
    parts === undefined ||
    (parts.text === "" && parts.files.length === 0) ||
    senderId === undefined ||
    typeof data.msgId !== "string" ||
    typeof data.sessionWebhook !== "string"
  ) {
    return { ack };
  }
  return {
    ack,
    message: {
      id: data.msgId,
      cursor: data.msgId,
      senderId,
      senderName:
        typeof data.senderNick === "string" && data.senderNick !== ""
          ? data.senderNick
          : senderId,
      text: parts.text,
      replyTo: data.sessionWebhook,
      ...(parts.files.length === 0 ? {} : { files: parts.files }),
    },
  };
}

interface SlackEvent {
  type?: unknown;
  channel?: unknown;
  channel_type?: unknown;
  user?: unknown;
  text?: unknown;
  ts?: unknown;
  bot_id?: unknown;
  subtype?: unknown;
  files?: {
    name?: unknown;
    mimetype?: unknown;
    url_private?: unknown;
    size?: unknown;
    filetype?: unknown;
  }[];
}

function slackFiles(event: SlackEvent): InboundFile[] {
  if (!Array.isArray(event.files)) {
    return [];
  }
  const files: InboundFile[] = [];
  for (const row of event.files) {
    if (typeof row.url_private !== "string" || row.url_private === "") {
      continue;
    }
    const name =
      typeof row.name === "string" && row.name !== "" ? row.name : "file";
    const contentType =
      typeof row.mimetype === "string" ? row.mimetype : undefined;
    const image =
      isPictureType(contentType) ||
      isPictureExtension(typeof row.filetype === "string" ? row.filetype : "");
    files.push({
      kind: image ? "image" : "file",
      name,
      ref: row.url_private,
      ...(contentType === undefined ? {} : { contentType }),
      ...(typeof row.size === "number" ? { size: row.size } : {}),
    });
  }
  return files;
}

/** A Slack socket-mode envelope: a direct message, and the ack the socket wants. */
export function slackInbound(frame: unknown):
  | {
      message?: Inbound;
      ack?: { envelope_id: string };
    }
  | undefined {
  const row = frame as {
    type?: unknown;
    envelope_id?: unknown;
    payload?: { event?: SlackEvent };
  };
  if (typeof row.envelope_id !== "string") {
    return undefined;
  }
  const ack = { envelope_id: row.envelope_id };
  const event = row.payload?.event;
  if (row.type !== "events_api" || event?.type !== "message") {
    return { ack };
  }
  if (event.bot_id !== undefined) {
    return { ack };
  }
  // A file arrives as `file_share`. Other subtypes (edits, joins) are not messages.
  if (event.subtype !== undefined && event.subtype !== "file_share") {
    return { ack };
  }
  const direct =
    event.channel_type === "im" ||
    (event.channel_type === undefined &&
      typeof event.channel === "string" &&
      event.channel.startsWith("D"));
  if (!direct) {
    return { ack };
  }
  const text = typeof event.text === "string" ? event.text : "";
  const files = slackFiles(event);
  if (
    typeof event.user !== "string" ||
    typeof event.channel !== "string" ||
    typeof event.ts !== "string" ||
    (text.trim() === "" && files.length === 0)
  ) {
    return { ack };
  }
  return {
    ack,
    message: {
      id: event.ts,
      cursor: event.ts,
      senderId: event.user,
      senderName: event.user,
      text,
      replyTo: event.channel,
      quoteId: event.ts,
      ...(files.length === 0 ? {} : { files }),
    },
  };
}
