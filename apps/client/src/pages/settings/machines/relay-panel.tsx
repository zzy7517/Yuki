import type {
  RelayDeviceView,
  RelayPairingCodeView,
  RelayStatusView,
} from "@yuki/client-contracts";
import { Clipboard, effect, signal, View } from "nsh";
import { Button, colors, Field, Label, row } from "../../../components";
import { showToast } from "../../../components/toast";
import { ToggleSwitch } from "../../../components/toggle-switch";
import { control, space, weight } from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { follow, useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import { StatusDot } from "../../../components/status-dot";

function statusColor(
  status: RelayStatusView["status"] | undefined,
  c: ReturnType<ReturnType<typeof colors>>,
): string {
  switch (status) {
    case "connected":
      return c.green;
    case "connecting":
    case "reconnecting":
      return c.warning;
    case "error":
      return c.red;
    default:
      return c.muted;
  }
}

function statusText(status: RelayStatusView["status"] | undefined): string {
  switch (status) {
    case "connected":
      return uiText("relayStatusConnected");
    case "connecting":
      return uiText("relayStatusConnecting");
    case "reconnecting":
      return uiText("relayStatusReconnecting");
    case "error":
      return uiText("relayStatusError");
    default:
      return uiText("relayStatusDisabled");
  }
}

/**
 * Primary-machine Relay panel: configure a LAN/public single-node Relay, generate a v2 pairing
 * code (`yuki://pair?v=2&code=...`), and revoke individual paired devices.
 */
export function RelayPanel(props: { phone?: boolean }) {
  const host = useHost();
  const c = colors();
  const supported = () => host.can("relay.createPairingCode");
  follow(() => (supported() ? "relay" : undefined));

  const status = () => host.section<RelayStatusView>("relay", "status");
  const devices = () => host.list<RelayDeviceView>("relay", "devices");

  const urlDraft = signal("");
  const relayOnly = signal(true);
  const busy = signal(false);
  const pairing = signal<RelayPairingCodeView | undefined>(undefined);
  const failure = signal("");

  effect(() => {
    const currentUrl = status()?.url;
    if (currentUrl && urlDraft() === "") {
      urlDraft.set(currentUrl);
    }
  });

  async function saveRelay(nextUrl: string | null) {
    if (busy()) return;
    busy.set(true);
    failure.set("");
    try {
      await host.call("relay", "configure", { url: nextUrl });
      if (nextUrl === null) {
        urlDraft.set("");
        pairing.set(undefined);
      }
    } catch (problem) {
      failure.set(problemText(problem, host.names));
    } finally {
      busy.set(false);
    }
  }

  async function generatePairing() {
    if (busy()) return;
    busy.set(true);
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
      busy.set(false);
    }
  }

  async function copyPairingLink() {
    const uri = pairing()?.uri;
    if (!uri) return;
    await Clipboard.writeText(uri).catch(() => {});
    showToast({ title: uiText("copied") });
  }

  async function revoke(deviceId: string) {
    if (busy()) return;
    busy.set(true);
    failure.set("");
    try {
      await host.call("relay", "revokeDevice", { deviceId });
    } catch (problem) {
      failure.set(problemText(problem, host.names));
    } finally {
      busy.set(false);
    }
  }

  return (
    <If when={supported()}>
      <View
        style={{
          padding: space[16],
          gap: space[12],
          borderTopWidth: 1,
          borderColor: c().border,
        }}
      >
        <View
          style={{ ...row, justifyContent: "space-between", gap: space[8] }}
        >
          <Label weight={weight.strong}>{uiText("relayTitle")}</Label>
          <View style={{ ...row, gap: space[4] }}>
            <StatusDot color={statusColor(status()?.status, c())} />
            <Label variant="small" tone="muted">
              {statusText(status()?.status)}
            </Label>
          </View>
        </View>
        <Label variant="small" tone="muted">
          {uiText("relayDescription")}
        </Label>
        <Field
          label={uiText("relayUrlLabel")}
          placeholder={uiText("relayUrlPlaceholder")}
          value={urlDraft()}
          onChange={urlDraft.set}
        />
        <View style={{ ...row, gap: space[8] }}>
          <Button
            label={uiText("relayConnect")}
            tone="primary"
            size={props.phone ? control.md : undefined}
            disabled={busy() || !urlDraft().trim()}
            onPress={() => void saveRelay(urlDraft().trim())}
          />
          <If when={status()?.configured}>
            <Button
              label={uiText("relayDisconnect")}
              size={props.phone ? control.md : undefined}
              disabled={busy()}
              onPress={() => void saveRelay(null)}
            />
          </If>
        </View>
        <If when={status()?.status === "connected"}>
          <View style={{ gap: space[8] }}>
            <View
              style={{
                ...row,
                justifyContent: "space-between",
                gap: space[8],
              }}
            >
              <Label variant="small">{uiText("relayForceModeLabel")}</Label>
              <ToggleSwitch
                label={uiText("relayForceModeLabel")}
                checked={relayOnly()}
                onChange={relayOnly.set}
              />
            </View>
            <View style={{ ...row, gap: space[8] }}>
              <Button
                label={uiText("relayCreatePairCode")}
                size={props.phone ? control.md : undefined}
                disabled={busy()}
                onPress={() => void generatePairing()}
              />
              <If when={pairing()}>
                <Button
                  label={uiText("relayCopyPairCode")}
                  size={props.phone ? control.md : undefined}
                  onPress={() => void copyPairingLink()}
                />
              </If>
            </View>
            <If when={pairing()}>
              {(code) => (
                <Label variant="small" tone="muted" lines={2}>
                  {code().uri}
                </Label>
              )}
            </If>
          </View>
        </If>
        <If when={devices().filter((d) => d.revokedAt === null).length > 0}>
          <View style={{ gap: space[8] }}>
            <Label variant="small" weight={weight.strong}>
              {uiText("relayPairedDevices")}
            </Label>
            <Each
              of={devices().filter((d) => d.revokedAt === null)}
              key={(item) => item.id}
            >
              {(item) => (
                <View
                  style={{
                    ...row,
                    justifyContent: "space-between",
                    gap: space[8],
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Label variant="small" lines={1}>
                      {item().name}
                    </Label>
                    <Label variant="small" tone="muted" lines={1}>
                      {item().connected
                        ? uiText("relayDeviceConnected")
                        : uiText("relayDeviceIdle")}
                    </Label>
                  </View>
                  <Button
                    label={uiText("relayRevokeDevice")}
                    size={props.phone ? control.md : undefined}
                    disabled={busy()}
                    onPress={() => void revoke(item().id)}
                  />
                </View>
              )}
            </Each>
          </View>
        </If>
        <If when={failure() || status()?.error}>
          <Label variant="small" tone="red">
            {failure() || status()?.error || ""}
          </Label>
        </If>
      </View>
    </If>
  );
}
