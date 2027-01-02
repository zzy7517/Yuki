import { platform, signal, type JSX } from "nsh";
import { uiText } from "../../i18n";
import { defaultAddress, type HostAddress, useHost } from "../../services/host";
import { openDevbox } from "../../services/devbox";
import { canPairHere, forgetPair } from "../../services/remembered-host";
import {
  Button,
  control,
  SmoothScroll,
  space,
  Field,
  settingFieldStyle,
  Callout,
  ConfirmDialog,
  Modal,
  SettingGroup,
  SettingRow,
} from "../../ui";
import { createSavedHosts } from "../connection/saved-hosts";
import { createPairingInput } from "../connection/pairing-input";
import { Scanner } from "../connection/scanner";
import { connectionMode } from "../connection/mode";
import { startLocalHost } from "../connection/local-host";

export function PhoneHostSwitcher(): JSX.Element {
  const host = useHost();
  const open = signal(false);
  const close = (): void => {
    open.set(false);
  };
  const name = (): string => host.address()?.relay?.hostName ?? "";
  return (
    <>
      <Button
        label={name()}
        accessibilityLabel={`${uiText("devboxOpen")} · ${name()}`}
        end="down"
        labelVariant="body"
        tone="ghost"
        size={control.touch}
        style={{ marginLeft: -space[8], minWidth: 0 }}
        onPress={() => {
          open.set(true);
        }}
      />
      <If when={open()}>
        <Modal
          phone
          sheet
          overPhoneNavigation
          title={uiText("devboxOpen")}
          onClose={close}
        >
          <SmoothScroll
            style={{ flexShrink: 1 }}
            contentStyle={{ padding: space[16] }}
          >
            <PairedHosts phone onSwitch={close} />
          </SmoothScroll>
        </Modal>
      </If>
    </>
  );
}

/** Stored pairings belong to the device, not to the currently selected Host. */
export function PairedHosts(props: {
  phone: boolean;
  onSwitch?: () => void;
}): JSX.Element {
  const host = useHost();
  const { saved, available, failed } = createSavedHosts();
  const forgetting = signal<string>();
  const mode = connectionMode(platform.os);
  const canReturn = mode !== "mobile-pair";
  const quick = props.onSwitch !== undefined;
  function connect(target: HostAddress): void {
    props.onSwitch?.();
    host.start(target);
  }
  const pairing = createPairingInput(connect);
  const closeScanner = (): void => {
    pairing.scanned.set(false);
  };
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

  async function forget(hostId: string): Promise<void> {
    try {
      await forgetPair(hostId);
      saved.set(saved().filter((item) => item.relay.relayHostId !== hostId));
    } catch {
      failed.set(true);
    } finally {
      forgetting.set(undefined);
    }
  }

  function choiceName(name: string, id: string): string {
    const duplicate =
      host.address()?.relay?.hostName === name ||
      saved().some(
        ({ relay }) => relay.hostName === name && relay.relayHostId !== id,
      );
    return duplicate ? `${name} · ${id.slice(-8)}` : name;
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
      connect(item);
    }
  }

  return (
    <If when={add() || saved().length > 0 || failed() || host.address()?.relay}>
      <SettingGroup title={quick ? undefined : uiText("devboxHosts")}>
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
        <Each
          of={quick ? available() : saved()}
          key={(item) => item.relay.relayHostId}
        >
          {(item) => {
            if (quick) {
              return (
                <Button
                  label={choiceName(
                    item().relay.hostName,
                    item().relay.relayHostId,
                  )}
                  tone="ghost"
                  size={control.touch}
                  labelVariant="body"
                  disabled={pairing.preparing()}
                  onPress={() => {
                    connect(item());
                  }}
                />
              );
            }
            return (
              <SettingRow
                name={item().relay.hostName}
                hint={item().relay.relayHostId}
              >
                <Button
                  label={uiText("devboxForget")}
                  onPress={() => {
                    forgetting.set(item().relay.relayHostId);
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
            );
          }}
        </Each>
        <If when={add()}>
          <If when={mode === "mobile-pair"}>
            <If when={pairing.scanned()}>
              <Modal
                title={uiText("connectScanComputerCode")}
                hideHeader
                phone
                phonePage
                overPhoneNavigation
                height="100%"
                onClose={closeScanner}
              >
                <Scanner
                  onCode={pairing.code}
                  onClose={closeScanner}
                  onUnavailable={pairing.unavailable}
                />
              </Modal>
            </If>
            <If when={pairing.scanFailure()}>
              <Callout tone="danger" title={pairing.scanNotice()} />
            </If>
          </If>
          <SettingRow
            wide
            name={uiText(
              mode === "mobile-pair" ? "connectAddHost" : "connectPairingLink",
            )}
          >
            <If when={mode === "mobile-pair"}>
              <Button
                label={uiText("connectScanComputerCode")}
                tone="primary"
                size={control.touch}
                disabled={pairing.preparing()}
                onPress={pairing.scan}
              />
            </If>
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
          {(hostId) => (
            <ConfirmDialog
              title={uiText("devboxForget")}
              description={uiText("devboxForgetHint")}
              confirmLabel={uiText("devboxForget")}
              tone="danger"
              phone={props.phone}
              onConfirm={() => void forget(hostId())}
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
