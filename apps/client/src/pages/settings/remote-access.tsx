import { PairedHosts } from "./paired-hosts";
import type {
  RelayDeviceView,
  RelayPairingCodeView,
  RelayStatusView,
} from "@yuki/client-contracts";
import qrcode from "qrcode-generator";
import { cleanup, effect, Image, signal, View, type JSX } from "nsh";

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
  SmoothScroll,
  border,
  control,
  radius,
  space,
} from "../../ui";
import { SettingsPageContainer } from "./layout";
import { emptyStyle } from "./section";
import { relayStatusText, relayStatusTone } from "./overview";

/** Rendered QR image dimensions on desktop, tablet, and phone. */
const qrImageSize = 200;

/** Width of the Relay WebSocket URL field off phones. */
const relayUrlFieldWidth = 264;

type RelayAction = "configure" | "disconnect" | "local" | "pair" | "revoke";

/** Encode a pairing URI as a high-contrast QR code data URL for `<Image>`, or null if too long. */
export function pairingQrDataUrl(uri: string): string | null {
  for (const level of ["M", "L"] as const) {
    try {
      const qr = qrcode(0, level);
      qr.addData(uri);
      qr.make();
      return qr.createDataURL(4, 16);
    } catch {
      // Retry with lower error correction or fall back to copyable URI text.
    }
  }
  return null;
}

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
  const relayOnly = signal(true);
  const pendingAction = signal<RelayAction | undefined>();
  const pairing = signal<RelayPairingCodeView | undefined>();
  const failure = signal("");
  const revoking = signal<RelayDeviceView | undefined>();
  const revokeError = signal("");

  const busy = (): boolean => pendingAction() !== undefined;
  const connected = (): boolean => status()?.status === "connected";
  const urlDirty = (): boolean => {
    const trimmed = urlDraft().trim();
    return Boolean(trimmed) && trimmed !== (status()?.url ?? "");
  };
  // At most one primary button on screen at a time (DESIGN §3): once connected to the entered
  // relay and pairing is supported, generating a QR code becomes the primary action; when not
  // connected and built-in local relay is supported, one-click start + QR is the primary action.
  const primaryIsPairing = (): boolean =>
    connected() && canPair() && !urlDirty();
  const primaryIsLocalPair = (): boolean =>
    !connected() && canStartLocal() && canPair() && !urlDirty();
  const buttonSize = (): 28 | undefined =>
    props.phone ? control.md : undefined;

  let lastSyncedUrl: string | undefined;
  effect(() => {
    const currentUrl = status()?.url ?? "";
    if (currentUrl !== lastSyncedUrl) {
      lastSyncedUrl = currentUrl;
      urlDraft.set(currentUrl);
    }
  });

  // The invite and the host nonce must both still be valid.
  effect(() => {
    const code = pairing();
    if (!code) {
      return;
    }
    const current = status();
    const remaining =
      Math.min(code.expiresAt, pairingExpiry(code.offer)) - Date.now();
    if (
      current?.status !== "connected" ||
      current.url !== code.offer.relay.url ||
      remaining <= 0
    ) {
      pairing.set(undefined);
      return;
    }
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
    if (busy() || !canConfigure()) {
      return;
    }
    pendingAction.set(nextUrl === null ? "disconnect" : "configure");
    failure.set("");
    try {
      await host.call("relay", "configure", { url: nextUrl });
      if (nextUrl === null) {
        urlDraft.set("");
        pairing.set(undefined);
      } else if (nextUrl !== status()?.url) {
        pairing.set(undefined);
      }
    } catch (problem) {
      failure.set(problemText(problem, host.names));
    } finally {
      pendingAction.set(undefined);
    }
  }

  async function startLocalRelay(andPair: boolean): Promise<void> {
    if (busy() || !canStartLocal()) {
      return;
    }
    pendingAction.set("local");
    failure.set("");
    try {
      await host.call("relay", "startLocal", {});
      if (andPair && canPair()) {
        const result = await host.call<RelayPairingCodeView>(
          "relay",
          "createPairingCode",
          { mode: relayOnly() ? "relay-only" : "auto" },
        );
        pairing.set(result);
      } else {
        pairing.set(undefined);
      }
    } catch (problem) {
      failure.set(problemText(problem, host.names));
    } finally {
      pendingAction.set(undefined);
    }
  }

  async function generatePairing(): Promise<void> {
    if (busy() || !canPair()) {
      return;
    }
    pendingAction.set("pair");
    failure.set("");
    try {
      const result = await host.call<RelayPairingCodeView>(
        "relay",
        "createPairingCode",
        { mode: relayOnly() ? "relay-only" : "auto" },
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

  const shownError = (): string => failure() || (status()?.error ?? "") || "";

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
            <PairedHosts phone={props.phone} />
            <SettingGroup
              title={uiText("relayConnectionGroup")}
              testID="relay-connection-group"
            >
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
              <If when={canConfigure()}>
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
                      const trimmed = urlDraft().trim();
                      if (trimmed && !busy()) {
                        void saveRelay(trimmed);
                      }
                    }}
                    style={settingFieldStyle(relayUrlFieldWidth)}
                  />
                </SettingRow>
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
                  <If
                    when={
                      canStartLocal() &&
                      status()?.configured &&
                      status()?.managedLocal !== true
                    }
                  >
                    <Button
                      label={uiText("relayUseLocal")}
                      tone="plain"
                      size={buttonSize()}
                      busy={pendingAction() === "local"}
                      disabled={busy()}
                      onPress={() => void startLocalRelay(false)}
                    />
                  </If>
                  <If when={status()?.configured}>
                    <Button
                      label={uiText("relayDisconnect")}
                      tone="plain"
                      size={buttonSize()}
                      busy={pendingAction() === "disconnect"}
                      disabled={busy()}
                      onPress={() => void saveRelay(null)}
                    />
                  </If>
                  <Button
                    label={
                      status()?.status === "error"
                        ? uiText("reconnect")
                        : uiText("relayConnect")
                    }
                    tone={
                      primaryIsPairing() || primaryIsLocalPair()
                        ? "plain"
                        : "primary"
                    }
                    size={buttonSize()}
                    busy={pendingAction() === "configure"}
                    disabled={busy() || !urlDraft().trim()}
                    onPress={() => void saveRelay(urlDraft().trim())}
                  />
                </SettingCell>
              </If>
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
            </SettingGroup>

            <If when={canPair()}>
              <SettingGroup
                title={uiText("relayPairingGroup")}
                testID="relay-pairing-group"
              >
                <If
                  when={connected()}
                  else={
                    <If
                      when={canStartLocal()}
                      else={
                        <SettingCell
                          testID="relay-pairing-disabled"
                          style={{
                            paddingHorizontal: space[16],
                            paddingVertical: space[12],
                          }}
                        >
                          <Label variant="small" tone="muted">
                            {uiText("relayPairRequiresConnection")}
                          </Label>
                        </SettingCell>
                      }
                    >
                      <SettingCell
                        testID="relay-pairing-local-start"
                        style={{
                          ...row,
                          gap: space[12],
                          paddingHorizontal: space[16],
                          paddingVertical: space[12],
                          justifyContent: "space-between",
                          flexWrap: "wrap",
                        }}
                      >
                        <Label
                          variant="small"
                          tone="muted"
                          style={{ flex: 1, minWidth: 0 }}
                        >
                          {uiText("relayLocalReadyHint")}
                        </Label>
                        <Button
                          label={uiText("relayStartLocalAndPair")}
                          tone={primaryIsLocalPair() ? "primary" : "plain"}
                          size={buttonSize()}
                          busy={pendingAction() === "local"}
                          disabled={busy()}
                          onPress={() => void startLocalRelay(true)}
                        />
                      </SettingCell>
                    </If>
                  }
                >
                  <SettingRow
                    name={uiText("relayForceModeLabel")}
                    hint={uiText("relayForceModeHint")}
                  >
                    <ToggleSwitch
                      label={uiText("relayForceModeLabel")}
                      checked={relayOnly()}
                      disabled={busy()}
                      onChange={relayOnly.set}
                    />
                  </SettingRow>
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
                    <If when={pairing()}>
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
                    <Button
                      label={uiText("relayCreatePairCode")}
                      tone={primaryIsPairing() ? "primary" : "plain"}
                      size={buttonSize()}
                      busy={pendingAction() === "pair"}
                      disabled={busy()}
                      onPress={() => void generatePairing()}
                    />
                  </SettingCell>
                  <If when={pairing()}>
                    {(code) => {
                      const qrSrc = (): string | null =>
                        pairingQrDataUrl(code().uri);
                      return (
                        <SettingCell
                          testID="relay-pairing-code"
                          style={{
                            alignItems: "center",
                            gap: space[8],
                            paddingHorizontal: space[16],
                            paddingVertical: space[16],
                          }}
                        >
                          <If
                            when={qrSrc()}
                            else={
                              <Label variant="small" tone="muted">
                                {uiText("relayQrTooLong")}
                              </Label>
                            }
                          >
                            {(src) => (
                              <View
                                style={{
                                  padding: space[8],
                                  borderRadius: radius.md,
                                  borderWidth: border.hair,
                                  borderColor: c().border,
                                  backgroundColor: c().surface,
                                }}
                              >
                                <Image
                                  testID="relay-pairing-qr"
                                  src={src()}
                                  fadeDuration={0}
                                  style={{
                                    width: qrImageSize,
                                    height: qrImageSize,
                                    borderRadius: radius.sm,
                                  }}
                                />
                              </View>
                            )}
                          </If>
                          <Label variant="small" tone="muted">
                            {uiText("relayScanHint")}
                          </Label>
                          <Selectable style={{ maxWidth: "100%" }}>
                            <Label variant="small" tone="muted" mono>
                              {code().uri}
                            </Label>
                          </Selectable>
                        </SettingCell>
                      );
                    }}
                  </If>
                </If>
              </SettingGroup>
            </If>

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
