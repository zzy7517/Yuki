/**
 * A channel reads one platform account and writes what an allowed sender said into one
 * conversation, then sends the agent's reply back while mirroring is on.
 *
 * The loop is the one eta's channels use (0xfe-project/eta, MIT): poll, decide who is heard,
 * remember the read position, and back off when the platform fails. A pushing platform waits
 * inside `poll` the same way Telegram's long poll does.
 */
import { createHash } from "node:crypto";
import {
  MAX_ATTACHMENT_BYTES,
  type ChannelPlatform,
  type ChannelView,
} from "@eta/client-contracts";
import { filesOfRow } from "../conversations/briefing";
import type { ConversationRecord, MessageRecord } from "../conversations/store";
import { messageOf } from "../store";
import { Refusal } from "../wire";
import { Cap, has } from "./capability";
import { inboundText, channelMark, type ChannelMark } from "./mark";
import type { Outbound, OutboundFile } from "./outbound";
import {
  ChannelAuthError,
  TargetUnavailable,
  fileNote,
  type Inbound,
  type InboundFile,
} from "./parse";
import { platforms } from "./platforms";
import { splitMarkdown } from "./split";
import {
  ChannelsStore,
  isPlatform,
  sendersOf,
  viewOf,
  type ChannelRecord,
} from "./store";
import type { ChannelSession } from "./telegram";

interface ChannelEngine {
  send(input: {
    conversationId: string;
    text: string;
    clientId: string;
    channel: ChannelMark;
    attachments?: readonly string[] | undefined;
  }): Promise<{ message: MessageRecord }>;
  message(id: string): MessageRecord | undefined;
  conversation(id: string): ConversationRecord | undefined;
}

/** A file kept for the conversation, the same way a message's upload is kept. */
interface ChannelFiles {
  save(
    conversationId: string,
    file: { name: string; contentType: string; bytes: Buffer },
  ): Promise<{ id: string }>;
  read(id: string): Promise<OutboundFile | undefined>;
}

const NEEDS_APP_KEY = new Set<ChannelPlatform>(["dingtalk", "slack"]);

export class ChannelService {
  readonly #store: ChannelsStore;
  readonly #engine: ChannelEngine;
  readonly #warn: (message: string) => void;
  readonly #changed: () => void;
  readonly #open: typeof openOf;
  readonly #sendBack: typeof sendOf;
  readonly #files: ChannelFiles | undefined;
  readonly #pull:
    | ((
        channel: ChannelRecord,
        file: InboundFile,
      ) => Promise<OutboundFile | undefined>)
    | undefined;
  readonly #loops = new Map<string, AbortController>();

  constructor(deps: {
    store: ChannelsStore;
    engine: ChannelEngine;
    warn: (message: string) => void;
    changed: () => void;
    /** A test speaks for the platform. Absent, each platform speaks for itself. */
    open?: typeof openOf;
    send?: typeof sendOf;
    /** Where a fetched file is kept. Absent, a file is named and not stored. */
    files?: ChannelFiles | undefined;
    /** A test fetches a file. Absent, the platform does. */
    pull?:
      | ((
          channel: ChannelRecord,
          file: InboundFile,
        ) => Promise<OutboundFile | undefined>)
      | undefined;
  }) {
    this.#store = deps.store;
    this.#engine = deps.engine;
    this.#warn = deps.warn;
    this.#changed = deps.changed;
    this.#open = deps.open ?? openOf;
    this.#sendBack = deps.send ?? sendOf;
    this.#files = deps.files;
    this.#pull = deps.pull;
  }

  list(): ChannelView[] {
    return this.#store.list().map(viewOf);
  }

  start(): void {
    for (const channel of this.#store.list())
      if (channel.enabled) this.#arm(channel.id);
  }

  stop(): void {
    for (const id of [...this.#loops.keys()]) this.#disarm(id);
  }

  add(input: {
    platform: string;
    name: string;
    conversationId: string;
    token: string;
    appKey?: string | undefined;
    allowedSenders: readonly string[];
    mirror?: boolean | undefined;
    enabled?: boolean | undefined;
  }): ChannelView {
    if (!isPlatform(input.platform))
      throw new Refusal(
        "bad_platform",
        "this chat platform is not one of the ones this host speaks",
      );
    const name = input.name.trim();
    if (name === "") throw new Refusal("bad_name", "a channel needs a name");
    this.#conversation(input.conversationId);
    const token = input.token.trim();
    if (token === "")
      throw new Refusal("bad_token", "a channel needs its token");
    const appKey = input.appKey?.trim() || null;
    if (NEEDS_APP_KEY.has(input.platform) && (appKey === null || appKey === ""))
      throw new Refusal(
        "bad_app_key",
        input.platform === "dingtalk"
          ? "DingTalk needs an app key as well as the app secret"
          : "Slack needs an app-level token as well as the bot token",
      );
    const allowedSenders = sendersOf(input.allowedSenders);
    const enabled = input.enabled ?? false;
    if (enabled && allowedSenders.length === 0)
      throw new Refusal(
        "no_senders",
        "a channel that is on needs at least one sender it will hear",
      );
    const record = this.#store.add({
      platform: input.platform,
      name,
      conversationId: input.conversationId,
      allowedSenders,
      enabled,
      token,
      appKey,
      mirror: input.mirror ?? true,
      status: enabled ? "connecting" : "disabled",
    });
    if (enabled) this.#arm(record.id);
    this.#changed();
    return viewOf(record);
  }

  update(input: {
    channelId: string;
    name?: string | undefined;
    conversationId?: string | undefined;
    token?: string | undefined;
    appKey?: string | undefined;
    allowedSenders?: readonly string[] | undefined;
    mirror?: boolean | undefined;
    enabled?: boolean | undefined;
  }): ChannelView {
    const current = this.#require(input.channelId);
    if (input.conversationId !== undefined)
      this.#conversation(input.conversationId);
    const allowedSenders =
      input.allowedSenders === undefined
        ? current.allowedSenders
        : sendersOf(input.allowedSenders);
    const enabled = input.enabled ?? current.enabled;
    if (enabled && allowedSenders.length === 0)
      throw new Refusal(
        "no_senders",
        "a channel that is on needs at least one sender it will hear",
      );
    const token = input.token?.trim();
    const appKey = input.appKey?.trim();
    const nextKey = appKey === undefined ? current.appKey : appKey || null;
    if (
      NEEDS_APP_KEY.has(current.platform) &&
      (nextKey === null || nextKey === "")
    )
      throw new Refusal(
        "bad_app_key",
        current.platform === "dingtalk"
          ? "DingTalk needs an app key as well as the app secret"
          : "Slack needs an app-level token as well as the bot token",
      );
    this.#store.update(current.id, {
      ...(input.name === undefined
        ? {}
        : { name: input.name.trim() || current.name }),
      ...(input.conversationId === undefined
        ? {}
        : { conversationId: input.conversationId }),
      allowedSenders,
      enabled,
      ...(token === undefined || token === ""
        ? {}
        : { token, lastError: null }),
      ...(appKey === undefined ? {} : { appKey: appKey || null }),
      ...(input.mirror === undefined ? {} : { mirror: input.mirror }),
      status: enabled ? "connecting" : "disabled",
      ...(token === undefined || token === "" ? {} : { cursor: null }),
    });
    this.#disarm(current.id);
    if (enabled) this.#arm(current.id);
    this.#changed();
    return viewOf(this.#store.get(current.id)!);
  }

  remove(channelId: string): void {
    this.#require(channelId);
    this.#disarm(channelId);
    this.#store.remove(channelId);
    this.#changed();
  }

  setEnabled(channelId: string, enabled: boolean): ChannelView {
    return this.update({ channelId, enabled });
  }

  /** An agent's reply, sent back to the person whose message it answers. */
  deliver(reply: MessageRecord, conversation: ConversationRecord): void {
    if (reply.status !== "done" || reply.author !== "agent") return;
    const text = reply.text.trim();
    const files = filesOfRow(reply);
    if ((text === "" && files.length === 0) || reply.rootMessageId === null)
      return;
    const root = this.#engine.message(reply.rootMessageId);
    const mark = root === undefined ? undefined : channelMark(root.data);
    if (mark === undefined || root?.conversationId !== conversation.id) return;
    const channel = this.#store.get(mark.channelId);
    if (channel === undefined || !channel.mirror || !channel.enabled) return;
    void this.#send(channel, mark, text, files);
  }

  /**
   * The agent has started writing the reply. Platforms that can show it get one
   * signal; the ones that cannot are left alone.
   */
  working(reply: MessageRecord, conversation: ConversationRecord): void {
    const found = this.#marked(reply, conversation.id);
    if (found === undefined) return;
    const { channel, mark, platform } = found;
    if (
      platform.typing === undefined ||
      !has(platform.capabilities, Cap.typing)
    )
      return;
    void platform.typing(channel, mark).catch((error: unknown) => {
      this.#warn(
        `[channels] ${channel.name} could not show typing: ${scrub(messageOf(error), channel.token, channel.appKey)}`,
      );
    });
  }

  /** The turn ended. A signal that stays up until then (Slack's reaction) comes down. */
  done(reply: MessageRecord): void {
    if (reply.rootMessageId === null) return;
    const root = this.#engine.message(reply.rootMessageId);
    const mark = root === undefined ? undefined : channelMark(root.data);
    if (mark === undefined || root?.conversationId !== reply.conversationId)
      return;
    const channel = this.#store.get(mark.channelId);
    if (channel === undefined) return;
    const clear = platforms[channel.platform].clearTyping;
    if (clear === undefined) return;
    void clear(channel, mark).catch(() => undefined);
  }

  #require(id: string): ChannelRecord {
    const channel = this.#store.get(id);
    if (channel === undefined)
      throw new Refusal("no_channel", "there is no channel with that id");
    return channel;
  }

  #conversation(id: string): void {
    const conversation = this.#engine.conversation(id);
    if (conversation === undefined || conversation.archived)
      throw new Refusal(
        "no_conversation",
        "that conversation is not there, or it is archived",
      );
  }

  #arm(id: string): void {
    this.#disarm(id);
    const controller = new AbortController();
    this.#loops.set(id, controller);
    void this.#loop(id, controller.signal);
  }

  #disarm(id: string): void {
    this.#loops.get(id)?.abort();
    this.#loops.delete(id);
  }

  async #loop(id: string, signal: AbortSignal): Promise<void> {
    let delay = 2_000;
    while (!signal.aborted) {
      const channel = this.#store.get(id);
      if (channel === undefined || !channel.enabled) return;
      try {
        await this.#read(channel, signal);
        delay = 2_000;
      } catch (error) {
        if (signal.aborted || isAbort(error)) return;
        if (error instanceof ChannelAuthError) {
          this.#store.update(id, {
            status: "needs_reauth",
            lastError: "the platform refused the token",
          });
          this.#changed();
          return;
        }
        if (error instanceof TargetUnavailable) {
          this.#store.update(id, {
            status: "target_unavailable",
            lastError: error.message,
          });
          this.#changed();
          return;
        }
        const said = scrub(messageOf(error), channel.token, channel.appKey);
        this.#warn(`[channels] ${channel.name}: ${said}`);
        this.#store.update(id, { status: "error", lastError: said });
        this.#changed();
        await sleep(delay, signal);
        delay = Math.min(delay * 2, 60_000);
      }
    }
  }

  async #read(channel: ChannelRecord, signal: AbortSignal): Promise<void> {
    this.#store.update(channel.id, { status: "connecting", lastError: null });
    this.#changed();
    const session = await this.#open(channel, signal);
    this.#store.update(channel.id, { status: "connected", lastError: null });
    this.#changed();
    try {
      let cursor = this.#store.get(channel.id)?.cursor ?? null;
      while (!signal.aborted) {
        const polled = await session.poll(cursor, signal);
        for (const message of polled.messages) {
          await this.#accept(channel.id, message);
          cursor = message.cursor;
          this.#store.setCursor(channel.id, cursor);
        }
        if (polled.messages.length === 0 && polled.cursor !== "") {
          cursor = polled.cursor;
          this.#store.setCursor(channel.id, cursor);
        }
      }
    } finally {
      session.close();
    }
  }

  async #accept(channelId: string, message: Inbound): Promise<void> {
    const channel = this.#store.get(channelId);
    if (channel === undefined || !channel.enabled) return;
    if (!channel.allowedSenders.includes(message.senderId)) {
      this.#store.dropped(channelId);
      this.#changed();
      return;
    }
    const conversation = this.#engine.conversation(channel.conversationId);
    if (conversation === undefined || conversation.archived)
      throw new TargetUnavailable();
    const senderName = await this.#name(
      channel,
      message.senderId,
      message.senderName,
    );
    const notes: string[] = [];
    const attachmentIds: string[] = [];
    for (const file of message.files ?? []) {
      const kept = await this.#keep(channel, file);
      if (kept === undefined) notes.push(fileNote(file));
      else attachmentIds.push(kept);
    }
    const body = [message.text.trim(), ...notes]
      .filter((line) => line !== "")
      .join("\n");
    if (body === "" && attachmentIds.length === 0) return;
    const mark: ChannelMark = {
      channelId,
      platform: channel.platform,
      senderId: message.senderId,
      senderName,
      replyTo: message.replyTo,
      ...(message.quoteId === undefined ? {} : { messageId: message.quoteId }),
    };
    await this.#engine.send({
      conversationId: conversation.id,
      text: inboundText(mark, body),
      clientId: clientId(channelId, message.id),
      channel: mark,
      ...(attachmentIds.length === 0 ? {} : { attachments: attachmentIds }),
    });
    this.#store.heard(channelId);
    this.#changed();
  }

  async #name(
    channel: ChannelRecord,
    senderId: string,
    fallback: string,
  ): Promise<string> {
    const lookup = platforms[channel.platform].senderName;
    if (lookup === undefined) return fallback;
    try {
      const named = await lookup(channel, senderId);
      return named === undefined || named === "" ? fallback : named;
    } catch (error) {
      this.#warn(
        `[channels] ${channel.name} could not read a sender's name: ${scrub(messageOf(error), channel.token, channel.appKey)}`,
      );
      return fallback;
    }
  }

  /** The file's id once it is stored, or nothing when it could not be fetched. */
  async #keep(
    channel: ChannelRecord,
    file: InboundFile,
  ): Promise<string | undefined> {
    if (this.#files === undefined) return undefined;
    if (file.size !== undefined && file.size > MAX_ATTACHMENT_BYTES)
      return undefined;
    const pull = this.#pull ?? platforms[channel.platform].pull;
    if (pull === undefined) return undefined;
    let got: OutboundFile | undefined;
    try {
      got = await pull(channel, file);
    } catch (error) {
      this.#warn(
        `[channels] ${channel.name} could not fetch a file: ${scrub(messageOf(error), channel.token, channel.appKey)}`,
      );
      return undefined;
    }
    if (got === undefined || got.bytes.byteLength === 0) return undefined;
    if (got.bytes.byteLength > MAX_ATTACHMENT_BYTES) return undefined;
    try {
      const saved = await this.#files.save(channel.conversationId, {
        name: got.name === "" ? file.name : got.name,
        contentType: got.contentType,
        bytes: got.bytes,
      });
      return saved.id;
    } catch (error) {
      this.#warn(
        `[channels] ${channel.name} could not keep a file: ${scrub(messageOf(error), channel.token, channel.appKey)}`,
      );
      return undefined;
    }
  }

  async #send(
    channel: ChannelRecord,
    mark: ChannelMark,
    text: string,
    files: readonly { id: string; name: string }[],
  ): Promise<void> {
    const platform = platforms[channel.platform];
    const chunks =
      text === "" ? [] : splitMarkdown(text, platform.limit, platform.render);
    const pieces = chunks.map((source) => ({
      source,
      body: platform.render(source),
    }));
    const outboundFiles: OutboundFile[] = [];
    if (files.length > 0 && !has(platform.capabilities, Cap.attachment))
      this.#warn(
        text === ""
          ? `[channels] ${channel.name}: this platform cannot take a file, and there was no text to send`
          : `[channels] ${channel.name}: this platform cannot take a file, so only the text was sent`,
      );
    else if (this.#files !== undefined) {
      for (const file of files) {
        const read = await this.#files.read(file.id);
        if (read === undefined) {
          this.#warn(
            `[channels] ${channel.name} could not read ${file.name} to send it back`,
          );
          continue;
        }
        outboundFiles.push(read);
      }
    }
    if (pieces.length === 0 && outboundFiles.length === 0) return;
    const outbound: Outbound = {
      replyTo: mark.replyTo,
      ...(has(platform.capabilities, Cap.quote) && mark.messageId !== undefined
        ? { quoteId: mark.messageId }
        : {}),
      pieces,
      files: outboundFiles,
    };
    try {
      await this.#sendBack(channel, outbound);
    } catch (error) {
      const said = scrub(messageOf(error), channel.token, channel.appKey);
      this.#warn(`[channels] ${channel.name} could not answer: ${said}`);
      this.#store.update(channel.id, { lastError: said });
      this.#changed();
    }
  }

  #marked(
    reply: MessageRecord,
    conversationId: string,
  ):
    | {
        channel: ChannelRecord;
        mark: ChannelMark;
        platform: (typeof platforms)[ChannelPlatform];
      }
    | undefined {
    if (reply.author !== "agent" || reply.rootMessageId === null)
      return undefined;
    const root = this.#engine.message(reply.rootMessageId);
    const mark = root === undefined ? undefined : channelMark(root.data);
    if (mark === undefined || root?.conversationId !== conversationId)
      return undefined;
    const channel = this.#store.get(mark.channelId);
    if (channel === undefined || !channel.mirror || !channel.enabled)
      return undefined;
    return { channel, mark, platform: platforms[channel.platform] };
  }
}

function openOf(
  channel: ChannelRecord,
  signal: AbortSignal,
): Promise<ChannelSession> | ChannelSession {
  return platforms[channel.platform].open(channel, signal);
}

function sendOf(channel: ChannelRecord, outbound: Outbound): Promise<void> {
  return platforms[channel.platform].send(channel, outbound);
}

function clientId(channelId: string, messageId: string): string {
  const raw = `ch:${channelId}:${messageId}`;
  if (raw.length <= 128) return raw;
  return `ch:${createHash("sha256").update(raw).digest("hex").slice(0, 40)}`;
}

function scrub(text: string, token: string, appKey: string | null): string {
  let out = text;
  if (token !== "") out = out.split(token).join("…");
  if (appKey !== null && appKey !== "") out = out.split(appKey).join("…");
  return out;
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
