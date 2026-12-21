/**
 * Slack socket mode: an app-level token opens the socket, a bot token posts the reply.
 * Only a direct message is read. The socket acks every envelope so Slack does not resend it.
 * A reply is mrkdwn, hung on the incoming message as a thread, and a file is uploaded beside it.
 * Slack's Web API has no typing method, so the visible signal is one eyes reaction, taken off
 * when the reply is done.
 */
import { MAX_ATTACHMENT_BYTES } from "@yuki/client-contracts";
import type { ChannelMark } from "./mark";
import type { Outbound, OutboundFile } from "./outbound";
import type { InboundFile } from "./parse";
import type { ChannelRecord } from "./store";
import { called, platformBytes, platformFetch } from "./http";
import { ChannelAuthError, ChannelError, slackInbound } from "./parse";
import { pushSession } from "./socket";
import type { ChannelSession } from "./telegram";

export function openSlack(
  channel: ChannelRecord,
  signal: AbortSignal,
): Promise<ChannelSession> {
  return pushSession(
    (onFrame, live, die) => connect(channel, onFrame, live, die),
    (frame) => slackInbound(frame)?.message,
    signal,
  );
}

const API = "https://slack.com/api";

export async function sendSlack(
  channel: ChannelRecord,
  outbound: Outbound,
  signal: AbortSignal,
): Promise<void> {
  for (const piece of outbound.pieces)
    await post(
      channel,
      "chat.postMessage",
      {
        channel: outbound.replyTo,
        text: piece.body,
        ...(outbound.quoteId === undefined
          ? {}
          : { thread_ts: outbound.quoteId }),
      },
      signal,
    );
  for (const file of outbound.files)
    await upload(channel, outbound.replyTo, file, outbound.quoteId, signal);
}

/**
 * The display name Slack has for a user id. Nothing when the call fails: the
 * id is still a name the conversation can show.
 */
export async function slackSenderName(
  channel: ChannelRecord,
  senderId: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    const body = await platformFetch(
      `${API}/users.info?user=${encodeURIComponent(senderId)}`,
      {
        headers: { authorization: `Bearer ${channel.token}` },
        signal,
      },
      channel.token,
    );
    refuseSlack(body);
    const user = (
      body as {
        user?: {
          real_name?: unknown;
          name?: unknown;
          profile?: { display_name?: unknown; real_name?: unknown };
        };
      }
    ).user;
    const profile = user?.profile;
    const name =
      stringOf(profile?.display_name) ??
      stringOf(user?.real_name) ??
      stringOf(profile?.real_name) ??
      stringOf(user?.name);
    return name;
  } catch {
    return undefined;
  }
}

/** One eyes reaction on the message, Slack's stand-in for a typing indicator. */
export function typeSlack(
  channel: ChannelRecord,
  mark: ChannelMark,
  signal: AbortSignal,
): Promise<void> {
  return react(channel, "reactions.add", mark, signal);
}

/** Takes that reaction off once the reply has been sent, or the turn has ended. */
export function clearSlackTyping(
  channel: ChannelRecord,
  mark: ChannelMark,
  signal: AbortSignal,
): Promise<void> {
  return react(channel, "reactions.remove", mark, signal);
}

/** `url_private` needs the bot token. Anything else is not fetched. */
export async function pullSlack(
  channel: ChannelRecord,
  file: InboundFile,
  signal: AbortSignal,
): Promise<OutboundFile | undefined> {
  if (!file.ref.startsWith("https://")) return undefined;
  if (file.size !== undefined && file.size > MAX_ATTACHMENT_BYTES)
    return undefined;
  const bytes = await platformBytes(
    file.ref,
    { headers: { authorization: `Bearer ${channel.token}` }, signal },
    MAX_ATTACHMENT_BYTES,
  );
  if (bytes === undefined) return undefined;
  return {
    name: file.name,
    contentType: file.contentType ?? "application/octet-stream",
    bytes,
  };
}

async function react(
  channel: ChannelRecord,
  method: "reactions.add" | "reactions.remove",
  mark: ChannelMark,
  signal: AbortSignal,
): Promise<void> {
  if (mark.messageId === undefined) return;
  await post(
    channel,
    method,
    {
      channel: mark.replyTo,
      timestamp: mark.messageId,
      name: "eyes",
    },
    signal,
  );
}

async function upload(
  channel: ChannelRecord,
  replyTo: string,
  file: OutboundFile,
  quoteId: string | undefined,
  signal: AbortSignal,
): Promise<void> {
  const opened = await post(
    channel,
    "files.getUploadURLExternal",
    {
      filename: file.name,
      length: file.bytes.byteLength,
    },
    signal,
  );
  const uploadUrl = (opened as { upload_url?: unknown }).upload_url;
  const fileId = (opened as { file_id?: unknown }).file_id;
  if (typeof uploadUrl !== "string" || typeof fileId !== "string")
    throw new ChannelError("Slack did not take the file");
  await putBytes(uploadUrl, file.bytes, file.contentType, signal);
  await post(
    channel,
    "files.completeUploadExternal",
    {
      files: [{ id: fileId, title: file.name }],
      channel_id: replyTo,
      ...(quoteId === undefined ? {} : { thread_ts: quoteId }),
    },
    signal,
  );
}

/** The signed upload URL answers without JSON. Its address stays out of the error. */
async function putBytes(
  url: string,
  bytes: Buffer,
  contentType: string,
  signal: AbortSignal,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": contentType },
      body: new Uint8Array(bytes),
      signal,
    });
  } catch {
    if (signal.aborted) throw called();
    throw new ChannelError("Slack did not take the file");
  }
  if (!response.ok) throw new ChannelError("Slack did not take the file");
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

async function post(
  channel: ChannelRecord,
  method: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  const body = await platformFetch(
    `${API}/${method}`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${channel.token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(payload),
      signal,
    },
    channel.token,
  );
  refuseSlack(body);
  return body;
}

/**
 * Slack answers HTTP 200 with `{ ok: false, error }` when the call failed. A bad token stops
 * the channel; anything else is a failure the loop can retry.
 */
function refuseSlack(body: unknown): void {
  const read = body as { ok?: unknown; error?: unknown } | null;
  if (read?.ok !== false) return;
  const error = typeof read.error === "string" ? read.error : "";
  if (
    error === "invalid_auth" ||
    error === "not_authed" ||
    error === "token_revoked" ||
    error === "account_inactive" ||
    error === "token_expired"
  )
    throw new ChannelAuthError();
  throw new ChannelError(
    error === ""
      ? "Slack refused the call"
      : `Slack refused the call: ${error}`,
  );
}

async function connect(
  channel: ChannelRecord,
  onFrame: (frame: unknown) => void,
  signal: AbortSignal,
  die: (error: Error) => void,
): Promise<{ account: string; close(): void }> {
  if (channel.appKey === null || channel.appKey === "")
    throw new ChannelError("Slack needs an app-level token and a bot token");
  const opened = await platformFetch(
    "https://slack.com/api/apps.connections.open",
    {
      method: "POST",
      headers: { authorization: `Bearer ${channel.appKey}` },
      signal,
    },
    channel.appKey,
  );
  refuseSlack(opened);
  const identity = await platformFetch(
    `${API}/auth.test`,
    { signal, headers: { authorization: `Bearer ${channel.token}` } },
    channel.token,
  );
  refuseSlack(identity);
  const verified = identity as {
    ok?: boolean;
    user_id?: string;
    team_id?: string;
  } | null;
  if (!verified?.ok || !verified.user_id || !verified.team_id)
    throw new ChannelError("Slack could not verify the bot");
  const url = (opened as { ok?: unknown; url?: unknown }).url;
  if ((opened as { ok?: unknown }).ok !== true || typeof url !== "string")
    throw new ChannelError("Slack did not open a socket");
  const ws = new WebSocket(url);
  // The channel's signal lives as long as the channel, and the loop retries on it: once this
  // socket is done its listener is taken off, whichever way it ended.
  const stop = (): void => {
    signal.removeEventListener("abort", stop);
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
      fail(new ChannelError("Slack's socket closed")),
    );
    ws.addEventListener("open", () => {
      ready = true;
      resolve({
        account: verified.team_id + "/" + verified.user_id,
        close: stop,
      });
    });
    ws.addEventListener("close", () =>
      fail(new ChannelError("Slack's socket closed")),
    );
    ws.addEventListener("message", (event) => {
      let frame: unknown;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const read = slackInbound(frame);
      if (read?.ack !== undefined && ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify(read.ack));
      const team = (frame as { payload?: { team_id?: unknown } }).payload
        ?.team_id;
      if (read?.message !== undefined && team === verified.team_id)
        onFrame(frame);
    });
  });
}
