import { cleanup, effect, platform, signal, type JSX } from "nsh";
import { uiText } from "../../i18n";
import { type HostAddress, useHost } from "../../services/host";
import { openDevbox } from "../../services/devbox";
import {
  forgetPair,
  pairedHosts,
  type SavedPair,
} from "../../services/remembered-host";
import {
  Button,
  Callout,
  ConfirmDialog,
  SettingGroup,
  SettingRow,
} from "../../ui";
import { startLocalHost } from "../connection/local-host";

/** Stored pairings belong to the device, not to the currently selected Host. */
export function PairedHosts(props: { phone: boolean }): JSX.Element {
  const host = useHost();
  const saved = signal<SavedPair[]>([]);
  const failed = signal(false);
  const forgetting = signal<SavedPair | undefined>();
  const desktop = ["macos", "linux", "windows"].includes(platform.os);
  effect(() => {
    const current = host.address();
    let live = true;
    cleanup(() => {
      live = false;
    });
    const local = current?.local === true && host.can("relay.devbox");
    async function load(): Promise<void> {
      try {
        const items = await pairedHosts();
        if (!live) {
          return;
        }
        failed.set(false);
        saved.set(
          items.filter(
            (item) =>
              item.relay.pair === undefined &&
              item.relay.relayHostId !== current?.relay?.relayHostId &&
              (item.relay.url !== "" ||
                (local && item.sshHostId !== undefined)),
          ),
        );
      } catch {
        if (live) {
          failed.set(true);
        }
      }
    }
    void load();
  });

  async function back(): Promise<void> {
    const current = host.address();
    const local = await startLocalHost();
    if (host.address() === current) {
      host.start({ ...local, local: true });
    }
  }

  async function forget(target: SavedPair): Promise<void> {
    try {
      await forgetPair(target.relay.relayHostId);
      saved.set(
        saved().filter(
          (item) => item.relay.relayHostId !== target.relay.relayHostId,
        ),
      );
    } catch {
      failed.set(true);
    } finally {
      forgetting.set(undefined);
    }
  }

  function select(item: HostAddress): void {
    const hostId = item.sshHostId;
    if (
      hostId !== undefined &&
      host.address()?.local === true &&
      host.can("relay.devbox")
    ) {
      void host.action(async () => {
        await openDevbox(host, hostId, true);
      });
    } else if (item.relay && item.relay.url !== "") {
      host.start(item);
    }
  }

  return (
    <If
      when={
        saved().length > 0 || failed() || (desktop && host.address()?.relay)
      }
    >
      <SettingGroup title={uiText("devboxHosts")}>
        <If when={desktop && host.address()?.relay}>
          <SettingRow
            name={host.address()?.relay?.hostName ?? ""}
            hint={uiText("devboxConnected")}
          >
            <Button
              label={uiText("devboxLocal")}
              onPress={() => {
                void host.action(back);
              }}
            />
          </SettingRow>
        </If>
        <If when={failed()}>
          <Callout tone="danger" title={uiText("devboxStorageError")} />
        </If>
        <Each of={saved()} key={(item) => item.relay.relayHostId}>
          {(item) => (
            <SettingRow
              name={item().relay.hostName}
              hint={item().relay.relayHostId}
            >
              <Button
                label={uiText("devboxForget")}
                onPress={() => {
                  forgetting.set(item());
                }}
              />
              <If
                when={
                  item().sshHostId !== undefined &&
                  item().relay.url !== "" &&
                  item().relay.resumeBundle.current &&
                  host.address()?.local === true &&
                  host.can("relay.devbox")
                }
              >
                <Button
                  label={uiText("devboxRelay")}
                  onPress={() => {
                    host.start(item());
                  }}
                />
              </If>
              <Button
                label={uiText("devboxOpen")}
                onPress={() => {
                  select(item());
                }}
              />
            </SettingRow>
          )}
        </Each>
        <If when={forgetting()}>
          {(target) => (
            <ConfirmDialog
              title={uiText("devboxForget")}
              description={uiText("devboxForgetHint")}
              confirmLabel={uiText("devboxForget")}
              tone="danger"
              phone={props.phone}
              onConfirm={() => void forget(target())}
              onClose={() => {
                forgetting.set(undefined);
              }}
            />
          )}
        </If>
      </SettingGroup>
    </If>
  );
}
