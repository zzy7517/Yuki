/**
 * DingTalk's stream: the host opens the platform's WebSocket, so no public address is needed.
 * A robot message carries a `sessionWebhook` that answers that one chat. The webhook takes a
 * markdown message and cannot quote, send a file, or show typing. A picture or a file the
 * person sent is downloaded when the robot API allows it, and otherwise left as a line of text.
 */
import { MAX_ATTACHMENT_BYTES } from "@yuki/client-contracts";
import type { Outbound, OutboundFile } from "./outbound";
import type { InboundFile } from "./parse";
import { dingtalkTitle } from "./render";
import type { ChannelRecord } from "./store";
import { platformBytes, platformFetch } from "./http";
import { ChannelError, dingtalkInbound } from "./parse";
import { pushSession } from "./socket";
import type { ChannelSession } from "./telegram";

const OPEN = "https://api.dingtalk.com/v1.0/gateway/connections/open";
const TOPIC = "/v1.0/im/bot/messages/get";

export function openDingtalk(
  channel: ChannelRecord,
  signal: AbortSignal,
): Promise<ChannelSession> {
  return pushSession(
    (onFrame, live, die) => connect(channel, onFrame, live, die),
    (frame) => dingtalkInbound(frame)?.message,
    signal,
  );
}

const TOKEN = "https://api.dingtalk.com/v1.0/oauth2/accessToken";
const DOWNLOAD = "https://api.dingtalk.com/v1.0/robot/messageFiles/download";

export async function sendDingtalk(
  _channel: ChannelRecord,
  outbound: Outbound,
  signal: AbortSignal,
): Promise<void> {
  if (!outbound.replyTo.startsWith("https://"))
    throw new ChannelError("DingTalk did not give an address to answer at");
  for (const piece of outbound.pieces) {
    const response = await platformFetch(
      outbound.replyTo,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          msgtype: "markdown",
          markdown: {
            title: dingtalkTitle(piece.source),
            text: piece.body,
          },
        }),
        signal,
      },
      "",
    );
    if ((response as { errcode?: number } | null)?.errcode !== 0)
      throw new ChannelError(
        "DingTalk refused the reply. Check the session webhook.",
      );
  }
}

/**
 * A picture or file's download code, exchanged for a URL. The code may carry
 * the robot code after a newline. A failure is nothing: the chat says the file
 * arrived without its bytes.
 */
export async function pullDingtalk(
  channel: ChannelRecord,
  file: InboundFile,
  signal: AbortSignal,
): Promise<OutboundFile | undefined> {
  try {
    const token = await accessToken(channel, signal);
    if (token === undefined) return undefined;
    const [code, robot] = file.ref.split("\n");
    const robotCode = robot || channel.appKey;
    if (
      code === undefined ||
      code === "" ||
      robotCode === null ||
      robotCode === ""
    )
      return undefined;
    const opened = await platformFetch(
      DOWNLOAD,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-acs-dingtalk-access-token": token,
        },
        body: JSON.stringify({ downloadCode: code, robotCode }),
        signal,
      },
      channel.token,
    );
    const url = (opened as { downloadUrl?: unknown }).downloadUrl;
    if (typeof url !== "string" || !url.startsWith("https://"))
      return undefined;
    const bytes = await platformBytes(url, { signal }, MAX_ATTACHMENT_BYTES);
    if (bytes === undefined) return undefined;
    return {
      name: file.name,
      contentType: file.contentType ?? "application/octet-stream",
      bytes,
    };
  } catch {
    return undefined;
  }
}

const tokens = new Map<string, { token: string; until: number }>();

async function accessToken(
  channel: ChannelRecord,
  signal: AbortSignal,
): Promise<string | undefined> {
  const key = channel.appKey;
  if (key === null || key === "") return undefined;
  const cached = tokens.get(key);
  if (cached !== undefined && cached.until > Date.now()) return cached.token;
  const body = await platformFetch(
    TOKEN,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appKey: key, appSecret: channel.token }),
      signal,
    },
    channel.token,
  );
  const token = (body as { accessToken?: unknown }).accessToken;
  const expireIn = (body as { expireIn?: unknown }).expireIn;
  if (typeof token !== "string" || token === "") return undefined;
  const seconds = typeof expireIn === "number" ? expireIn : 7_200;
  tokens.set(key, {
    token,
    until: Date.now() + Math.max(60, seconds - 60) * 1_000,
  });
  return token;
}

async function connect(
  channel: ChannelRecord,
  onFrame: (frame: unknown) => void,
  signal: AbortSignal,
  die: (error: Error) => void,
): Promise<{ account: string; close(): void }> {
  if (channel.appKey === null || channel.appKey === "")
    throw new ChannelError("DingTalk needs an app key and an app secret");
  const opened = await platformFetch(
    OPEN,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal,
      body: JSON.stringify({
        clientId: channel.appKey,
        clientSecret: channel.token,
        subscriptions: [{ type: "CALLBACK", topic: TOPIC }],
        ua: "yuki",
      }),
    },
    channel.token,
  );
  const endpoint = (opened as { endpoint?: unknown }).endpoint;
  const ticket = (opened as { ticket?: unknown }).ticket;
  if (typeof endpoint !== "string" || typeof ticket !== "string")
    throw new ChannelError("DingTalk did not give a stream");
  const ws = new WebSocket(`${endpoint}?ticket=${encodeURIComponent(ticket)}`);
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
      fail(new ChannelError("DingTalk's stream closed")),
    );
    ws.addEventListener("open", () => {
      ready = true;
      resolve({ account: channel.appKey!, close: stop });
    });
    ws.addEventListener("close", () =>
      fail(new ChannelError("DingTalk's stream closed")),
    );
    ws.addEventListener("message", (event) => {
      let frame: unknown;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const read = dingtalkInbound(frame);
      if (read !== undefined && ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify(read.ack));
      if (read?.message !== undefined) onFrame(frame);
    });
  });
}
