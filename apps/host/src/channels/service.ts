/**
 * A channel reads one platform account. Each authorized sender gets a free chat with
 * its agent. Legacy channels keep their fixed destination. Only marked replies go back.
 *
 * remember the read position, and back off when the platform fails. A pushing platform waits
 * inside `poll` the same way Telegram's long poll does.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  MAX_ATTACHMENT_BYTES,
  type ChannelPlatform,
  type PairRequest,
  type ChannelView,
} from "@yuki/client-contracts";
import { filesOfRow } from "../conversations/briefing";
import type { ConversationRecord, MessageRecord } from "../conversations/store";
import { messageOf } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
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
  type ChannelsStore,
  isPlatform,
  sendersOf,
  viewOf,
  type ChannelRecord,
} from "./store";

import type { ChannelSession } from "./telegram";

interface ChannelEngine {
  defaultAgent?(): unknown;
  hasAgent?(id: string): boolean;
  createDirect?(id: string, name: string): string;
  canBindChannel?(conversation: ConversationRecord): boolean;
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

/**
 * A chat's refusal of a message that waiting does not mend (ADR-0004): the chat's agent has a
 * turn under way in another of its project's chats (`agent_busy`), or a message that names
 * nobody has no configured agent to go to (`leader_required`). The person is told on the
 * channel; the message is not tried again.
 */
const notTaken = (error: unknown): boolean =>
  error instanceof Refusal &&
  (error.problem.code === "agent_busy" ||
    error.problem.code === "leader_required");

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
        signal: AbortSignal,
      ) => Promise<OutboundFile | undefined>)
    | undefined;
  readonly #expiry = new Map<string, NodeJS.Timeout>();
  readonly #pairings = new Map<string, NonNullable<ChannelView["pairing"]>>();
  readonly #now: () => number;
  readonly #loops = new Map<string, AbortController>();
  // Each channel that is on has one signal for what it asks of its platform beside the read
  // loop: a reply sent back, typing shown. It ends when the channel is stopped (the switch off,
  // the account taken away, the host stopping), and calls off what is then on its way. An edit
  // while the channel is on starts the loop again and leaves this alone.
  readonly #lives = new Map<string, AbortController>();

  constructor(deps: {
    store: ChannelsStore;
    now?: () => number;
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
          signal: AbortSignal,
        ) => Promise<OutboundFile | undefined>)
      | undefined;
  }) {
    this.#store = deps.store;
    this.#now = deps.now ?? Date.now;
    this.#engine = deps.engine;
    this.#warn = deps.warn;
    this.#changed = deps.changed;
    this.#open = deps.open ?? openOf;
    this.#sendBack = deps.send ?? sendOf;
    this.#files = deps.files;
    this.#pull = deps.pull;
  }

  list(): ChannelView[] {
    return this.#store.list().map((record) => this.#view(record));
  }

  #view(record: ChannelRecord): ChannelView {
    const view = viewOf(record);
    if (record.agentId === undefined || record.agentId === "") {
      return view;
    }
    const pairing = this.#pairings.get(record.id);
    if (pairing && pairing.expiresAt > this.#now()) {
      view.pairing = { ...pairing };
    }
    view.chats = this.#store.chats(record.id).map((chat) => {
      const found = this.#engine.conversation(chat.conversationId);
      return {
        ...chat,
        unavailable:
          !found || found.archived || found.stewardId !== record.agentId,
      };
    });
    if (record.enabled && this.#engine.hasAgent?.(record.agentId) !== true) {
      view.status = "target_unavailable";
    }
    return view;
  }

  #forget(id: string): void {
    clearTimeout(this.#expiry.get(id));
    this.#expiry.delete(id);
    this.#pairings.delete(id);
  }

  pair(id: string): ChannelView {
    const channel = this.#require(id);
    if (
      channel.agentId === undefined ||
      channel.agentId === "" ||
      channel.status !== "connected" ||
      this.#engine.hasAgent?.(channel.agentId) !== true
    ) {
      throw new Refusal(
        "unavailable",
        "Connect the account to an available agent first.",
      );
    }
    this.#forget(id);
    const ttl = 15 * 60_000;
    this.#expiry.set(
      id,
      setTimeout(() => {
        this.#forget(id);
        this.#changed();
      }, ttl).unref(),
    );
    this.#pairings.set(id, {
      code: `YUKI-${randomBytes(5).toString("hex").toUpperCase()}`,
      expiresAt: this.#now() + ttl,
    });
    this.#changed();
    return this.#view(channel);
  }

  resolvePair(
    { channelId: id, code, senderId }: PairRequest,
    decision: "allow" | "deny",
  ): ChannelView {
    const channel = this.#require(id);
    const pair = this.#pairings.get(id);
    if (
      !pair ||
      pair.code !== code ||
      !senderId ||
      pair.senderId !== senderId ||
      pair.expiresAt <= this.#now() ||
      channel.status !== "connected" ||
      channel.agentId === undefined ||
      channel.agentId === "" ||
      this.#engine.hasAgent?.(channel.agentId) !== true
    ) {
      throw new Refusal(
        "expired",
        "Start pairing again and send the new code.",
      );
    }
    if (decision === "allow") {
      this.#store.update(id, {
        allowedSenders: sendersOf([...channel.allowedSenders, senderId]),
      });
    }
    this.#forget(id);
    this.#changed();
    return this.#view(this.#require(id));
  }

  start(): void {
    for (const channel of this.#store.list()) {
      if (channel.enabled) this.#arm(channel.id);
    }
  }

  stop(): void {
    for (const id of this.#pairings.keys()) {
      this.#forget(id);
    }
    for (const id of this.#lives.keys()) {
      this.#retire(id);
    }
  }

  add(input: {
    platform: string;
    name: string;
    agentId?: string | undefined;
    conversationId?: string | undefined;
    token: string;
    appKey?: string | undefined;
    allowedSenders: readonly string[];
    mirror?: boolean | undefined;
    enabled?: boolean | undefined;
  }): ChannelView {
    if (!isPlatform(input.platform)) {
      throw new Refusal(
        "bad_platform",
        "this chat platform is not one of the ones this host speaks",
      );
    }
    const name = input.name.trim();
    if (name === "") {
      throw new Refusal("bad_name", "a channel needs a name");
    }
    if (input.agentId !== undefined) {
      if (
        input.conversationId !== undefined ||
        this.#engine.hasAgent?.(input.agentId) !== true ||
        input.agentId !== this.#engine.defaultAgent?.()
      ) {
        throw new Refusal(
          "default_agent",
          "Choose the current default agent and try again.",
        );
      }
    } else {
      this.#conversation(input.conversationId ?? "");
    }
    const token = input.token.trim();
    if (token === "") {
      throw new Refusal("bad_token", "a channel needs its token");
    }
    const appKey = (input.appKey?.trim() ?? "") || null;
    if (
      NEEDS_APP_KEY.has(input.platform) &&
      (appKey === null || appKey === "")
    ) {
      throw new Refusal(
        "bad_app_key",
        input.platform === "dingtalk"
          ? "DingTalk needs an app key as well as the app secret"
          : "Slack needs an app-level token as well as the bot token",
      );
    }
    const allowedSenders = sendersOf(input.allowedSenders);
    const enabled = input.enabled ?? false;
    if (
      (input.agentId === undefined || input.agentId === "") &&
      enabled &&
      allowedSenders.length === 0
    ) {
      throw new Refusal(
        "no_senders",
        "a channel that is on needs at least one sender it will hear",
      );
    }
    const record = this.#store.add({
      platform: input.platform,
      name,
      conversationId: input.conversationId ?? "",
      agentId: input.agentId,
      allowedSenders,
      enabled,
      token,
      appKey,
      mirror: input.mirror ?? true,
      status: enabled ? "connecting" : "disabled",
    });
    if (enabled) {
      this.#arm(record.id);
    }
    this.#changed();
    return this.#view(record);
  }

  update(input: {
    channelId: string;
    agentId?: string | undefined;
    name?: string | undefined;
    conversationId?: string | undefined;
    token?: string | undefined;
    appKey?: string | undefined;
    allowedSenders?: readonly string[] | undefined;
    mirror?: boolean | undefined;
    enabled?: boolean | undefined;
  }): ChannelView {
    const current = this.#require(input.channelId);
    if (input.conversationId !== undefined) {
      if (current.agentId !== undefined && current.agentId !== "") {
        throw new Refusal("binding", "This account uses private chats.");
      }
      this.#conversation(input.conversationId);
    }
    if (
      input.agentId !== undefined &&
      (current.agentId === undefined ||
        current.agentId === "" ||
        this.#engine.hasAgent?.(input.agentId) !== true ||
        (current.agentId !== input.agentId &&
          this.#engine.defaultAgent?.() !== input.agentId))
    ) {
      throw new Refusal(
        "binding",
        "Choose the current default agent to repair this account.",
      );
    }
    const allowedSenders =
      input.allowedSenders === undefined
        ? current.allowedSenders
        : sendersOf(input.allowedSenders);
    const enabled = input.enabled ?? current.enabled;
    if (
      (current.agentId === undefined || current.agentId === "") &&
      enabled &&
      allowedSenders.length === 0
    ) {
      throw new Refusal(
        "no_senders",
        "a channel that is on needs at least one sender it will hear",
      );
    }
    const token = input.token?.trim();
    const appKey = input.appKey?.trim();
    const nextKey = appKey === undefined ? current.appKey : appKey || null;
    if (
      NEEDS_APP_KEY.has(current.platform) &&
      (nextKey === null || nextKey === "")
    ) {
      throw new Refusal(
        "bad_app_key",
        current.platform === "dingtalk"
          ? "DingTalk needs an app key as well as the app secret"
          : "Slack needs an app-level token as well as the bot token",
      );
    }
    if (input.agentId !== undefined && input.agentId !== "") {
      const invalid =
        this.#view(current).chats?.filter(
          (chat) => chat.unavailable || input.agentId !== current.agentId,
        ) ?? [];
      this.#store.repair(
        current.id,
        input.agentId,
        invalid.map((chat) => chat.conversationId),
      );
    }
    this.#forget(current.id);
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
    // Off: the loop with what else is on its way. On: the loop again, and what is on its way
    // goes on.
    if (enabled) {
      this.#arm(current.id);
    } else {
      this.#retire(current.id);
    }
    this.#changed();
    return this.#view(this.#require(current.id));
  }

  remove(channelId: string): void {
    this.#require(channelId);
    this.#retire(channelId);
    this.#forget(channelId);
    this.#store.remove(channelId);
    this.#changed();
  }

  setEnabled(channelId: string, enabled: boolean): ChannelView {
    return this.update({ channelId, enabled });
  }

  /** An agent's reply, sent back to the person whose message it answers. */
  deliver(reply: MessageRecord, conversation: ConversationRecord): void {
    if (reply.status !== "done" || reply.author !== "agent") {
      return;
    }
    const text = reply.text.trim();
    const files = filesOfRow(reply);
    if ((text === "" && files.length === 0) || reply.rootMessageId === null) {
      return;
    }
    const root = this.#engine.message(reply.rootMessageId);
    const mark = root === undefined ? undefined : channelMark(root.data);
    if (mark === undefined || root?.conversationId !== conversation.id) {
      return;
    }
    const channel = this.#destination(mark, conversation.id);
    if (!channel) {
      return;
    }
    void this.#send(
      channel,
      mark,
      text,
      files,
      conversation.id,
      this.#life(channel.id),
    ).catch((error) => {
      // Called off with the channel, which was stopped: the platform was not asked to the end.
      if (isAbort(error)) {
        return;
      }
      const said = scrub(messageOf(error), channel.token, channel.appKey);
      this.#warn(`[channels] ${channel.id} could not answer: ${said}`);
      this.#store.delivery(channel.id, said);
      this.#changed();
    });
  }

  /**
   * The agent has started writing the reply. Platforms that can show it get one
   * signal; the ones that cannot are left alone.
   */
  working(reply: MessageRecord, conversation: ConversationRecord): void {
    const found = this.#marked(reply, conversation.id);
    if (found === undefined) {
      return;
    }
    const { channel, mark, platform } = found;
    if (
      platform.typing === undefined ||
      !has(platform.capabilities, Cap.typing)
    ) {
      return;
    }
    void platform
      .typing(channel, mark, this.#life(channel.id))
      .catch((error: unknown) => {
        if (isAbort(error)) {
          return;
        }
        this.#warn(
          `[channels] ${channel.name} could not show typing: ${scrub(messageOf(error), channel.token, channel.appKey)}`,
        );
      });
  }

  /** The turn ended. A signal that stays up until then (Slack's reaction) comes down. */
  done(reply: MessageRecord): void {
    if (reply.rootMessageId === null) {
      return;
    }
    const root = this.#engine.message(reply.rootMessageId);
    const mark = root === undefined ? undefined : channelMark(root.data);
    if (mark === undefined || root?.conversationId !== reply.conversationId) {
      return;
    }
    const channel = this.#destination(mark, reply.conversationId);
    if (!channel) {
      return;
    }
    const clear = platforms[channel.platform].clearTyping;
    if (clear === undefined) {
      return;
    }
    void clear(channel, mark, this.#life(channel.id)).catch(() => undefined);
  }

  #require(id: string): ChannelRecord {
    const channel = this.#store.get(id);
    if (channel === undefined) {
      throw new Refusal("no_channel", "there is no channel with that id");
    }
    return channel;
  }

  #conversation(id: string): void {
    const conversation = this.#engine.conversation(id);
    if (
      conversation === undefined ||
      conversation.archived ||
      !(
        this.#engine.canBindChannel?.(conversation) ??
        (conversation.taskId === undefined &&
          conversation.workspaceTaskId === undefined)
      )
    ) {
      throw new Refusal(
        "no_conversation",
        "that conversation is not there, or cannot be bound to a channel",
      );
    }
  }

  #arm(id: string): void {
    this.#disarm(id);
    const controller = new AbortController();
    this.#loops.set(id, controller);
    this.#lives.set(id, this.#lives.get(id) ?? new AbortController());
    void this.#loop(id, controller.signal);
  }

  #disarm(id: string): void {
    this.#loops.get(id)?.abort();
    this.#loops.delete(id);
  }

  /** The channel is stopped: its loop, and anything else it has on its way to the platform. */
  #retire(id: string): void {
    this.#disarm(id);
    this.#lives.get(id)?.abort();
    this.#lives.delete(id);
  }

  /** What asks the platform of a channel that is on is called off by, when it is stopped. */
  #life(id: string): AbortSignal {
    return this.#lives.get(id)?.signal ?? new AbortController().signal;
  }

  async #loop(id: string, signal: AbortSignal): Promise<void> {
    const isAborted = (): boolean => signal.aborted;
    let delay = 2000;
    while (!signal.aborted) {
      const channel = this.#store.get(id);
      if (channel === undefined || !channel.enabled) {
        return;
      }
      try {
        await this.#read(channel, signal);
        return; // Aborted or refused by the identity check. Only transient errors retry.
      } catch (error) {
        if (isAborted() || isAbort(error)) {
          return;
        }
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
    const isAborted = (): boolean => signal.aborted;
    this.#store.update(channel.id, { status: "connecting", lastError: null });
    this.#changed();
    const session = await this.#open(channel, signal);
    if (signal.aborted) {
      session.close();
      return;
    }
    try {
      if (
        channel.agentId !== undefined &&
        channel.agentId !== "" &&
        (session.account === undefined ||
          session.account === "" ||
          !this.#store.verify(
            channel.id,
            createHash("sha256").update(session.account).digest("hex"),
          ))
      ) {
        this.#store.update(channel.id, {
          status: "needs_reauth",
          lastError:
            "Different or already connected bot. Restore the original credentials or add a separate account.",
        });
        this.#changed();
        return;
      }
      this.#store.update(channel.id, { status: "connected", lastError: null });
      this.#changed();
      let cursor = this.#store.get(channel.id)?.cursor ?? null;
      while (!signal.aborted) {
        const polled = await session.poll(cursor, signal);
        for (const message of polled.messages) {
          if (isAborted()) {
            return;
          }
          await this.#accept(channel.id, message, signal);
          if (isAborted()) {
            return;
          }
          cursor = message.cursor;
          this.#store.setCursor(channel.id, cursor);
        }
        if (
          !signal.aborted &&
          polled.messages.length === 0 &&
          polled.cursor !== ""
        ) {
          cursor = polled.cursor;
          this.#store.setCursor(channel.id, cursor);
        }
      }
    } finally {
      session.close();
    }
  }

  async #accept(
    channelId: string,
    message: Inbound,
    signal: AbortSignal,
  ): Promise<void> {
    const channel = this.#store.get(channelId);
    if (channel === undefined || !channel.enabled) {
      return;
    }
    const key = createHash("sha256")
      .update(JSON.stringify([message.senderId, message.id]))
      .digest("hex");
    const client = clientId(
      channelId,
      channel.agentId !== undefined && channel.agentId !== ""
        ? key
        : message.id,
    );
    if (this.#store.rejected(channelId, key) || this.#engine.message(client)) {
      return;
    }
    const code = message.text.trim().toUpperCase();
    if (
      !channel.allowedSenders.includes(message.senderId) ||
      (channel.agentId !== undefined &&
        channel.agentId !== "" &&
        /^YUKI-[0-9A-F]{10}$/u.test(code))
    ) {
      const pending = this.#pairings.get(channelId);
      if (
        pending &&
        (pending.senderId === undefined || pending.senderId === "") &&
        pending.expiresAt > this.#now() &&
        code === pending.code
      ) {
        pending.senderId = message.senderId;
      }
      this.#store.dropped(channelId, key, pending?.code === code);
      this.#changed();
      return;
    }
    let target = channel.conversationId;
    if (channel.agentId !== undefined && channel.agentId !== "") {
      const agent = channel.agentId;
      if (
        this.#engine.hasAgent?.(agent) !== true ||
        !this.#engine.createDirect
      ) {
        throw new TargetUnavailable();
      }
      const chat = this.#store.chat(channelId, message.senderId);
      if (chat !== undefined && chat !== "") {
        target = chat;
      } else {
        target = this.#engine.createDirect(
          agent,
          `${channel.name} · ${message.senderId}`,
        );
        this.#store.bind(channelId, message.senderId, target);
        this.#changed();
      }
    }
    const conversation = this.#engine.conversation(target);
    if (
      !conversation ||
      conversation.archived ||
      (channel.agentId !== undefined &&
        channel.agentId !== "" &&
        conversation.stewardId !== channel.agentId)
    ) {
      if (channel.agentId === undefined || channel.agentId === "") {
        throw new TargetUnavailable();
      }
      // A stale sender binding must not prevent other senders from getting their messages.
      this.#store.dropped(channelId, key);
      this.#changed();
      return;
    }
    const senderName = await this.#name(
      channel,
      message.senderId,
      message.senderName,
      signal,
    );
    const notes: string[] = [];
    const attachmentIds: string[] = [];
    for (const file of message.files ?? []) {
      if (signal.aborted) {
        return;
      }
      const kept = await this.#keep(
        { ...channel, conversationId: target },
        file,
        signal,
      );
      if (kept === undefined) {
        notes.push(fileNote(file));
      } else {
        attachmentIds.push(kept);
      }
    }
    const body = [message.text.trim(), ...notes]
      .filter((line) => line !== "")
      .join("\n");
    if (body === "" && attachmentIds.length === 0) {
      return;
    }
    const mark: ChannelMark = {
      channelId,
      platform: channel.platform,
      senderId: message.senderId,
      senderName,
      replyTo: message.replyTo,
      ...(message.quoteId === undefined ? {} : { messageId: message.quoteId }),
    };
    if (signal.aborted) {
      return;
    }
    if (
      channel.agentId !== undefined &&
      channel.agentId !== "" &&
      this.#engine.conversation(target)?.stewardId !== channel.agentId
    ) {
      this.#store.dropped(channelId, key);
      this.#changed();
      return;
    }
    try {
      await this.#engine.send({
        conversationId: conversation.id,
        text: inboundText(mark, body),
        clientId: client,
        channel: mark,
        ...(attachmentIds.length === 0 ? {} : { attachments: attachmentIds }),
      });
    } catch (error) {
      if (!notTaken(error)) {
        throw error;
      }
      // The chat's agent is working in another of its project's chats, or a message that names
      // nobody has no configured agent to go to (ADR-0004): waiting here mends neither soon, and
      // keeping the message to try again would queue it behind that turn without the person
      // knowing. It is dropped, and said back where this channel answers; they send again once
      // it can be taken.
      this.#store.dropped(channelId, key);
      this.#changed();
      const said = `Not delivered: ${messageOf(error)} Nothing was kept: send it again once it can be taken.`;
      this.#warn(`[channels] ${channel.name}: ${said}`);
      try {
        await this.#send(channel, mark, said, [], target, signal);
      } catch (problem) {
        this.#warn(
          `[channels] ${channel.name} could not say that a message was not taken: ${scrub(messageOf(problem), channel.token, channel.appKey)}`,
        );
      }
      return;
    }
    this.#store.heard(channelId);
    this.#changed();
  }

  async #name(
    channel: ChannelRecord,
    senderId: string,
    fallback: string,
    signal: AbortSignal,
  ): Promise<string> {
    const lookup = platforms[channel.platform].senderName;
    if (lookup === undefined) {
      return fallback;
    }
    try {
      const named = await lookup(channel, senderId, signal);
      return named === undefined || named === "" ? fallback : named;
    } catch (error) {
      // Called off: the channel is stopping, and nothing is the matter with the platform.
      if (isAbort(error)) {
        return fallback;
      }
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
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (this.#files === undefined) {
      return undefined;
    }
    if (file.size !== undefined && file.size > MAX_ATTACHMENT_BYTES) {
      return undefined;
    }
    const pull = this.#pull ?? platforms[channel.platform].pull;
    if (pull === undefined) {
      return undefined;
    }
    let got: OutboundFile | undefined;
    try {
      got = await pull(channel, file, signal);
    } catch (error) {
      if (isAbort(error)) {
        return undefined;
      }
      this.#warn(
        `[channels] ${channel.name} could not fetch a file: ${scrub(messageOf(error), channel.token, channel.appKey)}`,
      );
      return undefined;
    }
    if (got === undefined || got.bytes.byteLength === 0) {
      return undefined;
    }
    if (got.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      return undefined;
    }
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
    conversationId: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (
      channel.agentId !== undefined &&
      channel.agentId !== "" &&
      channel.status !== "connected"
    ) {
      throw new Error("Account disconnected before delivery");
    }
    const platform = platforms[channel.platform];
    const chunks =
      text === "" ? [] : splitMarkdown(text, platform.limit, platform.render);
    const pieces = chunks.map((source) => ({
      source,
      body: platform.render(source),
    }));
    const outboundFiles: OutboundFile[] = [];
    if (files.length > 0 && !has(platform.capabilities, Cap.attachment)) {
      this.#warn(
        text === ""
          ? `[channels] ${channel.name}: this platform cannot take a file, and there was no text to send`
          : `[channels] ${channel.name}: this platform cannot take a file, so only the text was sent`,
      );
    } else if (this.#files !== undefined) {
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
    if (pieces.length === 0 && outboundFiles.length === 0) {
      throw new Error("No attachment could be sent");
    }
    const outbound: Outbound = {
      replyTo: mark.replyTo,
      ...(has(platform.capabilities, Cap.quote) && mark.messageId !== undefined
        ? { quoteId: mark.messageId }
        : {}),
      pieces,
      files: outboundFiles,
    };
    const current = this.#destination(mark, conversationId);
    if (
      !current ||
      current.token !== channel.token ||
      current.appKey !== channel.appKey
    ) {
      return;
    }
    if (
      current.agentId !== undefined &&
      current.agentId !== "" &&
      current.status !== "connected"
    ) {
      throw new Error("Account disconnected before delivery");
    }
    await this.#sendBack(channel, outbound, signal);
    this.#store.delivery(
      channel.id,
      files.length === outboundFiles.length
        ? null
        : "Some attachments could not be sent",
    );
    this.#changed();
  }

  #destination(
    mark: ChannelMark,
    conversationId: string,
  ): ChannelRecord | undefined {
    const channel = this.#store.get(mark.channelId);
    if (
      channel?.enabled !== true ||
      !channel.mirror ||
      !channel.allowedSenders.includes(mark.senderId)
    ) {
      return;
    }
    if (channel.agentId !== undefined && channel.agentId !== "") {
      if (
        this.#store.chat(channel.id, mark.senderId) !== conversationId ||
        this.#engine.conversation(conversationId)?.stewardId !== channel.agentId
      ) {
        return;
      }
    } else if (channel.conversationId !== conversationId) {
      return;
    }
    return channel;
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
    if (reply.author !== "agent" || reply.rootMessageId === null) {
      return undefined;
    }
    const root = this.#engine.message(reply.rootMessageId);
    const mark = root === undefined ? undefined : channelMark(root.data);
    if (mark === undefined || root?.conversationId !== conversationId) {
      return undefined;
    }
    const channel = this.#destination(mark, conversationId);
    if (!channel) {
      return undefined;
    }
    return { channel, mark, platform: platforms[channel.platform] };
  }
}

function openOf(
  channel: ChannelRecord,
  signal: AbortSignal,
): Promise<ChannelSession> | ChannelSession {
  return platforms[channel.platform].open(channel, signal);
}

function sendOf(
  channel: ChannelRecord,
  outbound: Outbound,
  signal: AbortSignal,
): Promise<void> {
  return platforms[channel.platform].send(channel, outbound, signal);
}

function clientId(channelId: string, messageId: string): string {
  const raw = `ch:${channelId}:${messageId}`;
  if (raw.length <= 128) {
    return raw;
  }
  return `ch:${createHash("sha256").update(raw).digest("hex").slice(0, 40)}`;
}

function scrub(text: string, token: string, appKey: string | null): string {
  let out = text;
  for (const secret of [token, appKey]) {
    if (secret !== null && secret !== "") {
      out = out
        .split(encodeURIComponent(secret))
        .join("…")
        .split(secret)
        .join("…");
    }
  }
  return out;
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    // The signal lives as long as the channel, and every retry waits on it again: the listener
    // comes off whichever way this wait ends.
    const stop = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}
