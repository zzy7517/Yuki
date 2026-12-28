import type { DevboxRoute } from "@yuki/client-contracts";
import type { createHost } from "./host";
import { pairedHosts } from "./remembered-host";
import { RelayCloseCode } from "@yuki/relay-contract";
import type { WireSocket, WireSocketEvents } from "@yuki/client-transport";
import {
  createRelayProfileFromOffer,
  openRelaySocket,
  type RelayHostProfile,
} from "./relay-transport";

/** Only a local desktop Host can mint the in-memory tunnel capability. */
export async function openDevbox(
  host: ReturnType<typeof createHost>,
  hostId: string,
  fallback: boolean,
): Promise<void> {
  const local = host.address();
  if (local?.local !== true || !host.can("relay.devbox")) {
    return;
  }
  const hosts = await pairedHosts();
  const previous = hosts.find(
    (item) => item.sshHostId === hostId && !item.relay.pair,
  );
  if (host.address() !== local) {
    return;
  }
  const route = await host.call<DevboxRoute>("relay", "devbox", {
    hostId,
    fallback,
    ...(previous?.relay ? { pairedHostId: previous.relay.relayHostId } : {}),
  });
  const address = route.offer
    ? await createRelayProfileFromOffer(route.offer)
    : previous;
  if (!address?.relay || host.address() !== local) {
    return;
  }
  const url = `${local.origin.replace(
    /^http/u,
    "ws",
  )}/devbox/${encodeURIComponent(address.relay.relayHostId)}`;
  host.start({
    ...address,
    sshHostId: hostId,
    tunnel: { url, ticket: route.ticket },
  });
}

/** Only the connector may authorize switching paths, before the E2EE session opens. */
export function openDevboxSocket(
  profile: RelayHostProfile,
  tunnel: { url: string; ticket: string },
  events: WireSocketEvents,
  onProfileChange?: (next: RelayHostProfile) => void,
  dial = openRelaySocket,
): WireSocket {
  let closed = false;
  let redirect = false;
  let attached = false;
  let direct = true;
  const options = onProfileChange ? { onProfileChange } : {};
  let active = dial(
    profile,
    {
      open() {
        if (direct && !closed) {
          attached = true;
          events.open();
        }
      },
      message(text) {
        if (direct && !closed) {
          events.message(text);
        }
      },
      close() {
        if (closed || !direct) {
          return;
        }
        direct = false;
        if (!attached && redirect && !profile.pair && profile.url !== "") {
          active = dial(profile, events, options);
        } else {
          events.close();
        }
      },
    },
    {
      ...options,
      tunnel,
      onCloseCode(code) {
        redirect = code === RelayCloseCode.SshUnreachable;
      },
    },
  );
  return {
    send(text) {
      active.send(text);
    },
    close() {
      closed = true;
      active.close();
    },
  };
}
