import type { DevboxRoute } from "@yuki/client-contracts";
import type { createHost } from "./host";
import { canResumeSsh, pairedHosts } from "./remembered-host";
import { createRelayProfileFromOffer } from "./relay-transport";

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
  const { hosts } = await pairedHosts();
  const previous = hosts.find(
    (item) => item.sshHostId === hostId && canResumeSsh(item),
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
