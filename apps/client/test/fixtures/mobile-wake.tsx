import { Button } from "../../src/ui";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import type { WireSocketEvents } from "@yuki/client-transport";
import { mount, platform, signal, UrlScheme, Text, View } from "nsh";

import { showsWorkspace } from "../../src/app/workspace-gate";
import { createHost, type HostAddress } from "../../src/services/host";

/**
 * What a phone shows after the app went to the background and came back, with the sockets driven
 * by the buttons: "Greet" (the host says hello), "Drop" (the socket closes), "Wake" (the app
 * returns to the foreground, which reconnects to the same host by itself) and "Switch host" (the
 * user picks another one). "Attempts N" counts the sockets opened.
 */
function Fixture(props: { route: string | null }) {
  const sockets: WireSocketEvents[] = [];
  const attempts = signal(0);
  const host = createHost({
    openSocket: (_address, events) => {
      sockets.push(events);
      events.open();
      attempts.set(sockets.length);
      return { send: () => {}, close: () => {} };
    },
  });
  const address: HostAddress = { origin: "http://fixture.invalid" };
  if (props.route !== null || platform.os === "android") {
    address.relay = {
      mode: "relay-only",
      url: "ws://fixture.invalid",
      relayHostId: "desktop",
      relayEpoch: 1,
      hostName: "desktop",
      hostX25519PubB64: "x",
      hostEd25519PubB64: "ed",
      directOrigins: [],
      deviceId: "phone",
      deviceEd25519PubB64: "pub",
      deviceEd25519PrivatePkcs8B64: "priv",
      resumeBundle: {
        current: { token: "resume", expiresAt: Date.now() + 600_000 },
      },
    };
  }
  if (props.route === "ssh") {
    address.tunnel = { url: "ws://localhost/devbox/desktop", ticket: "local" };
  }
  const greet = () =>
    sockets.at(-1)?.message(
      JSON.stringify({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        heartbeat: true,
        ops: [],
        mounted: [],
        state: {
          conversations: { sections: { list: [] }, revisions: { list: "1" } },
        },
      }),
    );
  host.start(address);
  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", gap: 8, paddingTop: 48 }}>
        <Button label="Greet" onPress={() => greet()} />
        <Button label="Drop" onPress={() => sockets.at(-1)?.close()} />
        <Button
          label="Wake"
          onPress={() => {
            host.start(address, { keepWorkspace: true });
          }}
        />
        <Button
          label="Switch host"
          onPress={() => {
            host.start({ origin: "http://other.invalid" });
          }}
        />
      </View>
      <Button
        label="Revoke"
        onPress={() => {
          host.pairingIssue.set("denied");
          sockets.at(-1)?.close();
        }}
      />
      <Button label="Retry" onPress={host.reconnect} />
      <Text>{`Attempts ${attempts()}`}</Text>
      <Text>{`Paused ${host.paused() ? "yes" : "no"}`}</Text>
      <Text>
        {host.hasTarget("conversations") ? "List retained" : "No list"}
      </Text>
      <Text>
        {showsWorkspace({
          connected: host.hasConnected(),
          everConnected: host.everConnected(),
          settled: true,
        })
          ? "Workspace"
          : "Connection"}
      </Text>
    </View>
  );
}

const route = UrlScheme.url()?.split("/").at(-1) ?? null;
mount(() => <Fixture route={route} />);
