import type { PairedAddress } from "../../services/paired-connection";
import { platform, signal, type JSX } from "nsh";
import { uiText } from "../../i18n";
import { defaultAddress, type HostAddress, useHost } from "../../services/host";
import { openDevbox } from "../../services/devbox";
import { canPairHere, forgetPair } from "../../services/remembered-host";
import {
  Button,
  Field,
  settingFieldStyle,
  Callout,
  ConfirmDialog,
  SettingGroup,
  SettingRow,
} from "../../ui";
import { createSavedHosts } from "../connection/saved-hosts";
import { createPairingInput } from "../connection/pairing-input";
import { connectionMode } from "../connection/mode";
import { startLocalHost } from "../connection/local-host";

/** Stored pairings belong to the device, not to the currently selected Host. */
export function PairedHosts(props: { phone: boolean }): JSX.Element {
  const host = useHost();
  const { saved, failed } = createSavedHosts();
  const forgetting = signal<PairedAddress | undefined>();
  const mode = connectionMode(platform.os);
  const canReturn = mode !== "mobile-pair";
  const pairing = createPairingInput((target) => {
    host.start(target);
  });
  const add = (): boolean => host.can("relay.status") && canPairHere();
  const submit = (): void => {
    if (add() && pairing.pairingLink().trim()) {
      void pairing.pair(pairing.pairingLink().trim(), false);
    }
  };
  async function back(): Promise<void> {
    const current = host.address();
    if (mode === "web") {
      const site = defaultAddress();
      if (site) {
        host.start(site);
      }
      return;
    }
    const local = await startLocalHost();
    if (host.address() === current) {
      host.start({ ...local, local: true });
    }
  }

  async function forget(target: PairedAddress): Promise<void> {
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
    <If when={add() || saved().length > 0 || failed() || host.address()?.relay}>
      <SettingGroup title={uiText("devboxHosts")}>
        <If when={host.address()?.relay}>
          <SettingRow
            name={host.address()?.relay?.hostName ?? ""}
            hint={uiText("devboxConnected")}
          >
            <If when={canReturn}>
              <Button
                label={uiText(mode === "web" ? "devboxSite" : "devboxLocal")}
                onPress={() => {
                  void host.action(back);
                }}
              />
            </If>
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
        <If when={add()}>
          <SettingRow wide name={uiText("connectPairingLink")}>
            <If
              when={pairing.pasteOpen()}
              else={
                <Button
                  label={uiText("connectPastePairingLink")}
                  onPress={() => {
                    pairing.pasteOpen.set(true);
                  }}
                />
              }
            >
              <Field
                label={uiText("connectPairingLink")}
                placeholder={uiText("connectPairingLinkPlaceholder")}
                value={pairing.pairingLink()}
                onChange={pairing.editPairingLink}
                onSubmit={submit}
                style={settingFieldStyle()}
              />
              <Button
                label={uiText("connect")}
                onPress={submit}
                disabled={!pairing.pairingLink().trim() || pairing.preparing()}
                busy={pairing.preparing()}
              />
            </If>
          </SettingRow>
          <If when={pairing.formError()}>
            <Callout tone="danger" title={pairing.formError()} />
          </If>
        </If>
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
