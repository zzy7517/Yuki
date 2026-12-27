import type { BrowserMethodName } from "@yuki/remote-protocol";
import type { RemoteBrowsers } from "./browsers";
import { rpcGroup, type Handling, type Transport } from "./rpc";

export function browserHandlers(
  transport: Transport,
  remoteBrowsers: RemoteBrowsers,
): Record<BrowserMethodName, Handling> {
  return rpcGroup<BrowserMethodName>(transport, {
    "browser.probe": async ({ reply, params }) => {
      reply(await remoteBrowsers.probe(params));
    },
    "browser.open": async ({ reply, params }) => {
      reply(await remoteBrowsers.open(params));
    },
    "browser.close": async ({ reply, params }) => {
      reply(await remoteBrowsers.close(params));
    },
    "browser.command": async ({ reply, params }) => {
      reply(await remoteBrowsers.command(params));
    },
    "browser.streamAttach": async ({ client, reply, params }) => {
      reply(await remoteBrowsers.streamAttach(client.id, params));
    },
    "browser.streamDetach": async ({ client, reply, params }) => {
      reply(await remoteBrowsers.streamDetach(client.id, params));
    },
    "browser.streamAck": ({ client, reply, params }) => {
      reply(remoteBrowsers.streamAck(client.id, params));
    },
  });
}
