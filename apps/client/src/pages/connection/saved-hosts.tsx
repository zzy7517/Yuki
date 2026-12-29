import { cleanup, effect, signal, type Signal, type JSX } from "nsh";
import { uiText } from "../../i18n";
import { useHost, type HostAddress } from "../../services/host";
import { pairedHosts, type SavedPair } from "../../services/remembered-host";
import { selectDialCredential } from "../../services/relay-transport";
import { Button, control, SmoothScroll } from "../../ui";

export function createSavedHosts(): {
  saved: Signal<SavedPair[]>;
  failed: Signal<boolean>;
} {
  const host = useHost();
  const saved = signal<SavedPair[]>([]);
  const failed = signal(false);
  effect(() => {
    const current = host.address();
    const local = current?.local === true && host.can("relay.devbox");
    let live = true;
    cleanup(() => {
      live = false;
    });
    async function load(): Promise<void> {
      try {
        const items = await pairedHosts();
        if (live) {
          failed.set(false);
          saved.set(
            items.filter(
              ({ relay, sshHostId }) =>
                !relay.pair &&
                relay.relayHostId !== current?.relay?.relayHostId &&
                (relay.url !== "" || (local && sshHostId !== undefined)),
            ),
          );
        }
      } catch {
        if (live) {
          saved.set([]);
          failed.set(true);
        }
      }
    }
    void load();
  });
  return { saved, failed };
}

/** Offline there is no local Host to issue a new SSH grant. */
export function SavedHosts(props: {
  onSelect: (address: HostAddress) => void;
}): JSX.Element {
  const { saved } = createSavedHosts();
  const available = (): SavedPair[] =>
    saved().filter(
      ({ relay }) => relay.url !== "" && selectDialCredential(relay) !== null,
    );
  return (
    <If when={available().length > 0}>
      <SmoothScroll style={{ flexShrink: 1, maxHeight: control.touch * 3 }}>
        <Each of={available()} key={(item) => item.relay.relayHostId}>
          {(item) => (
            <Button
              label={`${uiText(item().sshHostId !== undefined ? "devboxRelay" : "devboxOpen")} · ${item().relay.hostName} · ${item().relay.relayHostId.slice(-8)}`}
              size={control.touch}
              onPress={() => {
                props.onSelect(item());
              }}
            />
          )}
        </Each>
      </SmoothScroll>
    </If>
  );
}
