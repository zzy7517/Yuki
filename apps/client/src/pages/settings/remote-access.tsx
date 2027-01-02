import { sshUp, useSshHosts } from "../../services/ssh-hosts";
import { DevboxPairRow } from "./ssh/devbox-pairing";
import { PairedHosts } from "./paired-hosts";
import type {
  RelayDeviceView,
  RelayPairingCodeView,
  RelayStatusView,
} from "@yuki/client-contracts";
import { PairingQr } from "./pairing-qr";
import { cleanup, computed, effect, signal, View, type JSX } from "nsh";

import { EmptyState } from "../../components/empty-state";

import { uiText } from "../../i18n";
import { follow, relativeTime, useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import { pairingExpiry } from "../../services/relay-transport";
import {
  Callout,
  ConfirmDialog,
  CopyButton,
  SettingCell,
  SettingGroup,
  SettingRow,
  settingFieldStyle,
  StatusDot,
  ToggleSwitch,
  Button,
  colors,
  Field,
  grow,
  Label,
  row,
  Selectable,
  Segmented,
  SmoothScroll,
  control,
  space,
} from "../../ui";
import { SettingsPageContainer } from "./layout";
import { emptyStyle } from "./section";
import { relayStatusText, relayStatusTone } from "./overview";

/** Width of the Relay WebSocket URL field off phones. */
const relayUrlFieldWidth = 264;

type Route = "local" | "external";
type RelayAction = "configure" | "disconnect" | "local" | "pair" | "revoke";

/**
 * Settings › Remote access: configure the host's single-node Yuki Relay connection, generate
 * end-to-end encrypted v2 pairing QR codes / links (`yuki://pair?v=2&code=...`), and manage
 * paired mobile devices.
 */
export function RemoteAccessSettings(props: {
  phone: boolean;
  header?: JSX.Element;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const sshHosts = useSshHosts();
  const remotes = computed(() =>
    host.address()?.local === true && host.can("relay.devboxPair")
      ? sshHosts().filter((item) => sshUp(item))
      : [],
  );
  const canConfigure = (): boolean => host.can("relay.configure");
  const canStartLocal = (): boolean => host.can("relay.startLocal");
  const canPair = (): boolean => host.can("relay.createPairingCode");
  const canRevoke = (): boolean => host.can("relay.revokeDevice");
  const supported = (): boolean =>
    canConfigure() || canStartLocal() || canPair();
  follow(() => (supported() ? "relay" : undefined));

  const status = (): RelayStatusView | undefined =>
    host.section<RelayStatusView>("relay", "status");
  const devices = (): RelayDeviceView[] =>
    host.list<RelayDeviceView>("relay", "devices");
  const activeDevices = (): RelayDeviceView[] =>
    devices().filter((d) => d.revokedAt === null);

  const urlDraft = signal("");
  const preferLan = signal(false);
  const pendingAction = signal<RelayAction | undefined>();
  const pairing = signal<RelayPairingCodeView | undefined>();
  const failure = signal("");
  const revoking = signal<RelayDeviceView | undefined>();
  const revokeError = signal("");

  const buttonSize = (): 28 | undefined =>
    props.phone ? control.md : undefined;
  const busy = (): boolean => pendingAction() !== undefined;
  const connected = (): boolean => status()?.status === "connected";
  const selected = signal<Route>();
  const editing = signal(false);
  const activeRoute = (): Route | undefined => {
    const current = status();
    if (current?.configured !== true) {
      return undefined;
    }
    return current.managedLocal === true ? "local" : "external";
  };
  const route = (): Route =>
    selected() ?? activeRoute() ?? (canStartLocal() ? "local" : "external");
  const local = (): boolean => route() === "local";
  const ready = (): boolean => connected() && route() === activeRoute();
  const canConnect = (): boolean =>
    !busy() &&
    Boolean(urlDraft().trim()) &&
    (urlDraft().trim() !== status()?.url || status()?.status === "error");
  const showAddress = (): boolean =>
    !local() && canConfigure() && (!ready() || editing());

  function chooseRoute(next: Route): void {
    if (busy() || next === route()) {
      return;
    }
    selected.set(next);
    editing.set(false);
    failure.set("");
    pairing.set(undefined);
  }

  let lastSyncedUrl: string | undefined;
  effect(() => {
    const current = status();
    const url = current?.managedLocal === true ? "" : (current?.url ?? "");
    if (url !== lastSyncedUrl) {
      lastSyncedUrl = url;
      urlDraft.set(url);
    }
  });

  // The call can finish before the relay subscription catches up.
  const visiblePairing = (): RelayPairingCodeView | undefined => {
    const code = pairing();
    return ready() && code?.offer.relay.url === status()?.url
      ? code
      : undefined;
  };
  effect(() => {
    const code = pairing();
    if (!code) {
      return;
    }
    const remaining =
      Math.min(code.expiresAt, pairingExpiry(code.offer)) - Date.now();
    if (remaining <= 0) {
      pairing.set(undefined);
      return;
    }
    let displayed = false;
    effect(() => {
      if (visiblePairing() === code) {
        displayed = true;
      } else if (displayed && pairing() === code) {
        pairing.set(undefined);
      }
    });
    const timer = setTimeout(() => {
      if (pairing() === code) {
        pairing.set(undefined);
      }
    }, remaining);
    cleanup(() => {
      clearTimeout(timer);
    });
  });

  // Dismiss revoke dialog if the device disappears externally while idle.
  effect(() => {
    const target = revoking();
    if (!target || pendingAction() === "revoke") {
      return;
    }
    if (!activeDevices().some((item) => item.id === target.id)) {
      revoking.set(undefined);
      revokeError.set("");
    }
  });

  async function saveRelay(nextUrl: string | null): Promise<void> {
    if (busy() || !canConfigure() || (nextUrl !== null && !canConnect())) {
      return;
    }
    pendingAction.set(nextUrl === null ? "disconnect" : "configure");
    failure.set("");
    try {
      await host.call("relay", "configure", { url: nextUrl });
      pairing.set(undefined);
      editing.set(false);
      selected.set(undefined);
    } catch (problem) {
      failure.set(problemText(problem, host.names));
    } finally {
      pendingAction.set(undefined);
    }
  }

  async function generatePairing(): Promise<void> {
    const start = local() && !ready();
    if (busy() || !canPair() || (start ? !canStartLocal() : !ready())) {
      return;
    }
    pendingAction.set(start ? "local" : "pair");
    failure.set("");
    try {
      if (start) {
        await host.call("relay", "startLocal", {});
      }
      const result = await host.call<RelayPairingCodeView>(
        "relay",
        "createPairingCode",
        { mode: local() || !preferLan() ? "relay-only" : "auto" },
      );
      pairing.set(result);
    } catch (problem) {
      failure.set(problemText(problem, host.names));
    } finally {
      pendingAction.set(undefined);
    }
  }

  async function confirmRevoke(deviceId: string): Promise<void> {
    if (busy() || !canRevoke()) {
      return;
    }
    pendingAction.set("revoke");
    revokeError.set("");
    try {
      await host.call("relay", "revokeDevice", { deviceId });
      revoking.set(undefined);
    } catch (problem) {
      revokeError.set(problemText(problem, host.names));
    } finally {
      pendingAction.set(undefined);
    }
  }

  const connectionHint = (): string => {
    const current = status();
    if (
      current?.status === "connected" &&
      current.url !== null &&
      current.url !== ""
    ) {
      const parts = [
        current.managedLocal === true ? uiText("relayLocalBadge") : undefined,
        current.url,
        current.activeClients > 0
          ? uiText("relayActiveClientsCount", {
              count: current.activeClients,
            })
          : undefined,
      ].filter(Boolean);
      return parts.join(" · ");
    }
    if (
      current?.url !== undefined &&
      current.url !== null &&
      current.url !== ""
    ) {
      return current.url;
    }
    return uiText("relayNotConfigured");
  };

  const deviceMeta = (item: RelayDeviceView): string => {
    if (item.connected) {
      return uiText("relayDeviceConnected");
    }
    if (item.lastSeenAt !== null) {
      return `${uiText("relayDeviceIdle")} · ${uiText("machineLastSeen", {
        time: relativeTime(item.lastSeenAt),
      })}`;
    }
    return uiText("relayDeviceIdle");
  };

  const shownError = (): string =>
    failure() || (route() === activeRoute() ? (status()?.error ?? "") : "");

  return (
    <View style={grow}>
      <If when={!supported()}>
        <SmoothScroll style={grow} scrollbar={false}>
          <SettingsPageContainer phone={props.phone}>
            {props.header}
            <PairedHosts phone={props.phone} />
            <EmptyState
              size="page"
              width="narrow"
              style={emptyStyle}
              status={host.state().ops.length ? "error" : "loading"}
              loading={uiText("loadingEllipsis")}
              error={{
                title: uiText("relayUnsupported"),
                description: uiText("loadFailedUnsupported"),
              }}
              empty={{ title: uiText("relayUnsupported") }}
            />
          </SettingsPageContainer>
        </SmoothScroll>
      </If>
      <If when={supported()}>
        <SmoothScroll
          style={grow}
          scrollbar={false}
          testID="remote-access-settings"
        >
          <SettingsPageContainer phone={props.phone}>
            {props.header}
            <If when={props.phone}>
              <PairedHosts phone={props.phone} />
            </If>
            <If when={remotes().length > 0}>
              <SettingGroup title={uiText("devboxRemoteHosts")}>
                <Each of={remotes()} key={(item) => item.id}>
                  {(item) => <DevboxPairRow item={item()} />}
                </Each>
              </SettingGroup>
            </If>
            <SettingGroup
              title={uiText(
                remotes().length > 0
                  ? "sshHostThisComputer"
                  : "relayPairingGroup",
              )}
              testID="relay-connection-group"
            >
              <If when={canStartLocal() && canConfigure() && canPair()}>
                <SettingRow
                  wide
                  name={uiText("relayConnectionGroup")}
                  hint={uiText(
                    local() ? "relayLocalReadyHint" : "relayPublicHint",
                  )}
                >
                  <Segmented
                    subtle
                    height={props.phone ? control.lg : control.md}
                    value={route()}
                    options={[
                      {
                        value: "local",
                        label: uiText("relayUseLocal"),
                        disabled: busy(),
                      },
                      {
                        value: "external",
                        label: uiText("relayPublic"),
                        disabled: busy(),
                      },
                    ]}
                    onChange={chooseRoute}
                  />
                </SettingRow>
              </If>
              <If when={status()?.configured}>
                <SettingRow
                  testID="relay-status-row"
                  name={uiText("relayConnectionStatus")}
                  hint={connectionHint()}
                  selectable
                >
                  <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
                    <StatusDot
                      color={c()[relayStatusTone(status()?.status)]}
                      running={
                        status()?.status === "connecting" ||
                        status()?.status === "reconnecting"
                      }
                      failed={status()?.status === "error"}
                    />
                    <Label variant="small" tone="mutedInk" lines={1}>
                      {relayStatusText(status()?.status)}
                    </Label>
                  </View>
                </SettingRow>
              </If>
              <If when={showAddress()}>
                <SettingRow
                  wide
                  name={uiText("relayUrlLabel")}
                  hint={uiText("relayUrlHint")}
                >
                  <Field
                    label={uiText("relayUrlLabel")}
                    placeholder={uiText("relayUrlPlaceholder")}
                    value={urlDraft()}
                    onChange={urlDraft.set}
                    onSubmit={() => {
                      void saveRelay(urlDraft().trim());
                    }}
                    style={settingFieldStyle(relayUrlFieldWidth)}
                  />
                </SettingRow>
              </If>
              <If when={ready() && !local() && canPair() && !editing()}>
                <SettingRow
                  name={uiText("relayForceModeLabel")}
                  hint={uiText("relayForceModeHint")}
                >
                  <ToggleSwitch
                    label={uiText("relayForceModeLabel")}
                    checked={preferLan()}
                    disabled={busy()}
                    onChange={(checked) => {
                      preferLan.set(checked);
                      pairing.set(undefined);
                    }}
                  />
                </SettingRow>
              </If>
              <SettingCell
                style={{
                  ...row,
                  gap: space[8],
                  paddingHorizontal: space[16],
                  paddingVertical: space[12],
                  justifyContent: props.phone ? "flex-start" : "flex-end",
                  flexWrap: "wrap",
                }}
              >
                <If when={canConfigure() && status()?.configured}>
                  <Button
                    label={uiText("relayDisconnect")}
                    tone="plain"
                    size={buttonSize()}
                    busy={pendingAction() === "disconnect"}
                    disabled={busy()}
                    onPress={() => void saveRelay(null)}
                  />
                </If>
                <If when={ready() && !local() && canConfigure()}>
                  <Button
                    label={
                      editing() ? uiText("cancel") : uiText("relayEditAddress")
                    }
                    tone="plain"
                    size={buttonSize()}
                    disabled={busy()}
                    onPress={() => {
                      editing.set(!editing());
                      urlDraft.set(status()?.url ?? "");
                      failure.set("");
                      pairing.set(undefined);
                    }}
                  />
                </If>
                <If when={showAddress()}>
                  <Button
                    label={
                      status()?.status === "error"
                        ? uiText("reconnect")
                        : uiText("relayConnect")
                    }
                    tone="primary"
                    size={buttonSize()}
                    busy={pendingAction() === "configure"}
                    disabled={!canConnect()}
                    onPress={() => void saveRelay(urlDraft().trim())}
                  />
                </If>
                <If when={!ready() && !local() && !canConfigure()}>
                  <Label variant="small" tone="muted">
                    {uiText("relayPairRequiresConnection")}
                  </Label>
                </If>
                <If when={visiblePairing()}>
                  <CopyButton
                    value={() => pairing()?.uri ?? ""}
                    label={uiText("relayCopyPairCode")}
                    tone="plain"
                    size={buttonSize()}
                    onError={(problem) => {
                      failure.set(problemText(problem, host.names));
                    }}
                  />
                </If>
                <If
                  when={
                    canPair() &&
                    !editing() &&
                    (ready() || (local() && canStartLocal()))
                  }
                >
                  <Button
                    label={uiText(
                      ready()
                        ? "relayCreatePairCode"
                        : "relayStartLocalAndPair",
                    )}
                    tone="primary"
                    size={buttonSize()}
                    busy={
                      pendingAction() === "local" || pendingAction() === "pair"
                    }
                    disabled={busy()}
                    onPress={() => void generatePairing()}
                  />
                </If>
              </SettingCell>
              <If when={shownError()}>
                {(message) => (
                  <SettingCell
                    testID="relay-error"
                    style={{
                      paddingHorizontal: space[16],
                      paddingVertical: space[12],
                    }}
                  >
                    <Callout tone="danger" title={message()} />
                  </SettingCell>
                )}
              </If>
              <If when={visiblePairing()}>
                {(code) => (
                  <SettingCell
                    testID="relay-pairing-code"
                    style={{
                      alignItems: "center",
                      gap: space[8],
                      paddingHorizontal: space[16],
                      paddingVertical: space[16],
                    }}
                  >
                    <PairingQr uri={code().uri} />
                  </SettingCell>
                )}
              </If>
            </SettingGroup>

            <SettingGroup
              title={uiText("relayPairedDevices")}
              testID="relay-devices-group"
            >
              <If
                when={activeDevices().length > 0}
                else={
                  <SettingCell
                    testID="relay-devices-empty"
                    style={{
                      paddingHorizontal: space[16],
                      paddingVertical: space[12],
                    }}
                  >
                    <Label variant="small" tone="muted">
                      {uiText("relayNoPairedDevices")}
                    </Label>
                  </SettingCell>
                }
              >
                <Each of={activeDevices()} key={(item) => item.id}>
                  {(item) => (
                    <SettingCell
                      testID={`relay-device-${item().id}`}
                      style={{
                        ...row,
                        gap: space[12],
                        paddingHorizontal: space[16],
                        paddingVertical: space[12],
                      }}
                    >
                      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                        <Selectable>
                          <Label lines={1}>{item().name}</Label>
                        </Selectable>
                        <View style={{ ...row, gap: space[4] }}>
                          <StatusDot
                            color={item().connected ? c().green : c().faint}
                          />
                          <Label variant="small" tone="muted" lines={1}>
                            {deviceMeta(item())}
                          </Label>
                        </View>
                      </View>
                      <If when={canRevoke()}>
                        <Button
                          label={uiText("relayRevokeDevice")}
                          accessibilityLabel={`${uiText("relayRevokeDevice")} ${item().name}`}
                          tone="plain"
                          size={buttonSize()}
                          disabled={busy()}
                          onPress={() => {
                            revokeError.set("");
                            revoking.set(item());
                          }}
                        />
                      </If>
                    </SettingCell>
                  )}
                </Each>
              </If>
            </SettingGroup>
            <If when={!props.phone}>
              <PairedHosts phone={props.phone} />
            </If>
          </SettingsPageContainer>
        </SmoothScroll>
      </If>
      <If when={revoking()}>
        {(target) => (
          <ConfirmDialog
            title={uiText("relayRevokeConfirmTitle", { name: target().name })}
            description={uiText("relayRevokeConfirmDescription")}
            confirmLabel={uiText("relayRevokeConfirmAction")}
            tone="danger"
            phone={props.phone}
            busy={pendingAction() === "revoke"}
            error={revokeError() || undefined}
            onConfirm={() => void confirmRevoke(target().id)}
            onClose={() => {
              revoking.set(undefined);
              revokeError.set("");
            }}
          />
        )}
      </If>
    </View>
  );
}
