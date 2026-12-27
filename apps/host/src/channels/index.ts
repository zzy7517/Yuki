/**
 * The `channels` target: the list of chat-platform accounts, and what a client can do with one.
 * Reading them is the service (`service.ts`), not an action.
 */
import type { PairRequest } from "@yuki/client-contracts";
import type { Engine } from "../conversations/engine";
import type { ConversationRecord, MessageRecord } from "../conversations/store";
import type { Store } from "@yuki/host-core/store";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { type Args, op, publish } from "@yuki/host-core/wire";
import type { OutboundFile } from "./outbound";
import { ChannelService } from "./service";
import { ChannelsStore } from "./store";

function pairRequest(args: Args<PairRequest>): PairRequest {
  return {
    channelId: args.string("channelId"),
    code: args.string("code"),
    senderId: args.string("senderId"),
  };
}

export function registerChannels(deps: {
  store: Store;
  defaultAgent: () => unknown;
  hasAgent: (id: string) => boolean;
  createDirect: (id: string, name: string) => string;
  canBindChannel?: ((conversation: ConversationRecord) => boolean) | undefined;
  wire: Wire;
  engine: Engine;
  warn: (message: string) => void;
  now?: () => number;
  /** A picture or file from a platform, stored as one of the conversation's files. */
  files?:
    | {
        save(
          conversationId: string,
          file: { name: string; contentType: string; bytes: Buffer },
        ): Promise<{ id: string }>;
        read(id: string): Promise<OutboundFile | undefined>;
      }
    | undefined;
}) {
  const channels = new ChannelService({
    store: new ChannelsStore(deps.store, deps.now ?? Date.now),
    now: deps.now ?? Date.now,
    engine: {
      defaultAgent: deps.defaultAgent,
      hasAgent: deps.hasAgent,
      createDirect: deps.createDirect,
      ...(deps.canBindChannel === undefined
        ? {}
        : { canBindChannel: deps.canBindChannel }),
      send: (input) => deps.engine.send(input),
      message: (id) => deps.engine.timeline.get(id),
      conversation: (id) => deps.engine.conversations.get(id),
    },
    warn: deps.warn,
    changed: () => {
      deps.wire.pushNow("channels");
    },
    ...(deps.files === undefined ? {} : { files: deps.files }),
  });
  const offs = [
    publish(
      deps.wire,
      "channels",
      { list: () => channels.list() },
      { eager: true },
    ),
    op(deps.wire, "channels", "pair", (args) => ({
      channel: channels.pair(args.string("channelId")),
    })),
    op(deps.wire, "channels", "confirmPair", (args) => ({
      channel: channels.resolvePair(pairRequest(args), "allow"),
    })),
    op(deps.wire, "channels", "rejectPair", (args) => ({
      channel: channels.resolvePair(pairRequest(args), "deny"),
    })),
    op(deps.wire, "channels", "add", (args) => ({
      channel: channels.add({
        platform: args.string("platform"),
        name: args.string("name"),
        conversationId: args.optionalString("conversationId"),
        agentId: args.optionalString("agentId"),
        token: args.string("token"),
        appKey: args.optionalString("appKey"),
        allowedSenders: args.strings("allowedSenders"),
        mirror: args.optionalBoolean("mirror"),
        enabled: args.optionalBoolean("enabled"),
      }),
    })),
    op(deps.wire, "channels", "update", (args) => ({
      channel: channels.update({
        channelId: args.string("channelId"),
        name: args.optionalString("name"),
        agentId: args.optionalString("agentId"),
        conversationId: args.optionalString("conversationId"),
        token: args.optionalString("token"),
        appKey: args.optionalString("appKey"),
        allowedSenders:
          args.raw("allowedSenders") === undefined
            ? undefined
            : args.strings("allowedSenders"),
        mirror: args.optionalBoolean("mirror"),
        enabled: args.optionalBoolean("enabled"),
      }),
    })),
    op(deps.wire, "channels", "remove", (args) => {
      const channelId = args.string("channelId");
      channels.remove(channelId);
      return { channelId };
    }),
    op(deps.wire, "channels", "setEnabled", (args) => {
      const enabled = args.optionalBoolean("enabled");
      if (enabled === undefined) {
        throw new Error("channels.setEnabled needs enabled");
      }
      return {
        channel: channels.setEnabled(args.string("channelId"), enabled),
      };
    }),
  ];
  channels.start();
  return {
    stop: () => {
      channels.stop();
    },
    deliver: (reply: MessageRecord, conversation: ConversationRecord) => {
      channels.deliver(reply, conversation);
    },
    working: (reply: MessageRecord, conversation: ConversationRecord) => {
      channels.working(reply, conversation);
    },
    done: (reply: MessageRecord) => {
      channels.done(reply);
    },
    dispose: () => {
      channels.stop();
      for (const off of offs.reverse()) {
        off();
      }
    },
  };
}
