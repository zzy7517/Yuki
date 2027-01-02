import { cleanup, effect, signal, type Signal, type JSX } from "nsh";
import { uiText } from "../../i18n";
import { useHost, type HostAddress } from "../../services/host";
import type { PairedAddress } from "../../services/paired-connection";
import { pairedHosts, canResumeSsh } from "../../services/remembered-host";
import { selectDialCredential } from "../../services/relay-transport";
import { Button, control, SmoothScroll } from "../../ui";

export function createSavedHosts(): {
  saved: Signal<PairedAddress[]>;
  available: () => PairedAddress[];
  failed: Signal<boolean>;
} {
  const host = useHost();
  const saved = signal<PairedAddress[]>([]);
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
        const { hosts, invalidKeys } = await pairedHosts();
        if (live) {
          failed.set(invalidKeys.length > 0);
          saved.set(
            hosts.filter(
              (item) =>
                item.relay.relayHostId !== current?.relay?.relayHostId &&
                ((local && canResumeSsh(item)) ||
                  (!item.relay.pair && item.relay.url !== "")),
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
  const available = (): PairedAddress[] =>
    saved().filter(
      ({ relay }) =>
        !relay.pair && relay.url !== "" && selectDialCredential(relay) !== null,
    );
  return { saved, available, failed };
}

/** Offline there is no local Host to issue a new SSH grant. */
export function SavedHosts(props: {
  onSelect: (address: HostAddress) => void;
}): JSX.Element {
  const { available } = createSavedHosts();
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
