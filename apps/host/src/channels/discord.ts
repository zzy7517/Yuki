/**
 * Discord: the Gateway for direct messages, REST to answer them.
 *
 * One intent, `DIRECT_MESSAGES`. A direct message's content is given without the privileged
 * Message Content intent. A server message (it has `guild_id`) is left out. A close of 4004 is
 * a token the platform refused. A reply is Discord's own markdown, hung on the message it
 * answers, and a file goes with it when there is one.
 *
 * The shape of the session follows eta's channel adapter (0xfe-project/eta, MIT): a push
 * platform queues, and `poll` waits on the queue.
 */
import { MAX_ATTACHMENT_BYTES } from "@eta/client-contracts";
import type { ChannelMark } from "./mark";
import type { Outbound, OutboundFile } from "./outbound";
import type { InboundFile } from "./parse";
import type { ChannelRecord } from "./store";
import { platformBytes, platformFetch } from "./http";
import { ChannelAuthError, ChannelError, discordInbound } from "./parse";
import { pushSession } from "./socket";
import type { ChannelSession } from "./telegram";

const API = "https://discord.com/api/v10";
/** DIRECT_MESSAGES. */
const INTENT = 1 << 12;

export function openDiscord(
  channel: ChannelRecord,
  signal: AbortSignal,
): Promise<ChannelSession> {
  return pushSession(
    (onFrame, live, die) => connect(channel.token, onFrame, live, die),
    discordInbound,
    signal,
  );
}

export async function sendDiscord(
  channel: ChannelRecord,
  outbound: Outbound,
  signal: AbortSignal,
): Promise<void> {
  for (const piece of outbound.pieces)
    await post(
      channel,
      outbound.replyTo,
      {
        content: piece.body,
        ...reference(outbound.quoteId),
      },
      signal,
    );
  if (outbound.files.length === 0) return;
  const form = new FormData();
  form.append(
    "payload_json",
    JSON.stringify({
      ...reference(outbound.quoteId),
    }),
  );
  outbound.files.forEach((file, index) => {
    form.append(`files[${index}]`, blob(file), file.name);
  });
  await platformFetch(
    messages(outbound.replyTo),
    {
      method: "POST",
      headers: { authorization: `Bot ${channel.token}` },
      body: form,
      signal,
    },
    channel.token,
  );
}

/** `POST /channels/{id}/typing` shows "typing" for a few seconds. One call. */
export async function typeDiscord(
  channel: ChannelRecord,
  mark: ChannelMark,
  signal: AbortSignal,
): Promise<void> {
  await platformFetch(
    `${API}/channels/${encodeURIComponent(mark.replyTo)}/typing`,
    {
      method: "POST",
      headers: { authorization: `Bot ${channel.token}` },
      signal,
    },
    channel.token,
  );
}

/** A direct message's attachment URL. It has to be https, and not larger than a message's file. */
export async function pullDiscord(
  channel: ChannelRecord,
  file: InboundFile,
  signal: AbortSignal,
): Promise<OutboundFile | undefined> {
  if (!file.ref.startsWith("https://")) return undefined;
  if (file.size !== undefined && file.size > MAX_ATTACHMENT_BYTES)
    return undefined;
  const headers = { authorization: `Bot ${channel.token}` };
  const bytes =
    (await platformBytes(file.ref, { signal }, MAX_ATTACHMENT_BYTES)) ??
    (await platformBytes(file.ref, { headers, signal }, MAX_ATTACHMENT_BYTES));
  if (bytes === undefined) return undefined;
  return {
    name: file.name,
    contentType: file.contentType ?? "application/octet-stream",
    bytes,
  };
}

function messages(replyTo: string): string {
  return `${API}/channels/${encodeURIComponent(replyTo)}/messages`;
}

function reference(quoteId: string | undefined): {
  message_reference?: { message_id: string };
} {
  return quoteId === undefined
    ? {}
    : { message_reference: { message_id: quoteId } };
}

function blob(file: OutboundFile): Blob {
  return new Blob([file.bytes], { type: file.contentType });
}

async function post(
  channel: ChannelRecord,
  replyTo: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<void> {
  await platformFetch(
    messages(replyTo),
    {
      method: "POST",
      headers: {
        authorization: `Bot ${channel.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal,
    },
    channel.token,
  );
}

async function connect(
  token: string,
  onFrame: (frame: unknown) => void,
  signal: AbortSignal,
  die: (error: Error) => void,
): Promise<{ account: string; close(): void }> {
  const gateway = await platformFetch(
    `${API}/gateway`,
    { headers: { authorization: `Bot ${token}` }, signal },
    token,
  );
  const url = (gateway as { url?: unknown }).url;
  if (typeof url !== "string")
    throw new ChannelError("Discord did not give a gateway");
  const ws = new WebSocket(`${url}?v=10&encoding=json`);
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let sequence: number | null = null;
  // The channel's signal lives as long as the channel, and the loop retries on it: once this
  // socket is done its listener is taken off, whichever way it ended.
  const stop = (): void => {
    signal.removeEventListener("abort", stop);
    if (heartbeat !== undefined) clearInterval(heartbeat);
    heartbeat = undefined;
    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    )
      ws.close();
  };
  signal.addEventListener("abort", stop, { once: true });
  let ready = false;
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => {
      stop();
      if (ready) die(error);
      else reject(error);
    };
    ws.addEventListener("error", () =>
      fail(new ChannelError("Discord's gateway closed")),
    );
    ws.addEventListener("close", (event) => {
      if (event.code === 4004) fail(new ChannelAuthError());
      else fail(new ChannelError("Discord's gateway closed"));
    });
    ws.addEventListener("message", (event) => {
      let frame: { op?: number; t?: string; s?: number | null; d?: unknown };
      try {
        frame = JSON.parse(String(event.data)) as typeof frame;
      } catch {
        return;
      }
      if (typeof frame.s === "number") sequence = frame.s;
      if (frame.op === 10) {
        const interval = (frame.d as { heartbeat_interval?: unknown })
          ?.heartbeat_interval;
        if (typeof interval === "number") {
          // Greeted again, the heartbeat it asks for takes the last one's place.
          if (heartbeat !== undefined) clearInterval(heartbeat);
          heartbeat = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN)
              ws.send(JSON.stringify({ op: 1, d: sequence }));
          }, interval);
        }
        ws.send(
          JSON.stringify({
            op: 2,
            d: {
              token,
              intents: INTENT,
              properties: {
                os: process.platform,
                browser: "yuki",
                device: "yuki",
              },
            },
          }),
        );
        return;
      }
      if (frame.op === 0 && frame.t === "READY") {
        const account = (frame.d as { user?: { id?: unknown } } | null)?.user
          ?.id;
        if (typeof account !== "string")
          return fail(new ChannelError("Discord could not verify the bot"));
        ready = true;
        resolve({ account, close: stop });
        return;
      }
      if (frame.op === 0) onFrame(frame);
      // Invalid Session is transient: reconnect. A refused token is close code 4004.
      if (frame.op === 9)
        fail(new ChannelError("Discord's session was invalidated"));
    });
  });
}
