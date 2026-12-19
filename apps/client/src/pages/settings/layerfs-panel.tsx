import type { LayerAction, LayerStatus } from "@eta/client-contracts";
import { cleanup, effect, signal, View } from "nsh";
import { Button, colors, Label, row } from "../../components";
import { control, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";

const descriptions = {
  automatic: "layerAutomatic",
  enabled: "layerEnabled",
  disabled: "layerDisabled",
  available: "layerAvailable",
  installable: "layerInstallable",
  installing: "layerInstalling",
  unsupported: "layerUnsupported",
  needsFuse: "layerNeedsFuse",
  noPackage: "layerNoPackage",
  locked: "layerLocked",
  verifyFailed: "layerVerifyFailed",
  checksumFailed: "layerChecksumFailed",
  downloadFailed: "layerDownloadFailed",
  offline: "layerOffline",
  upgrade: "layerUpgrade",
  failed: "layerFailed",
} as const satisfies Record<LayerStatus, Parameters<typeof uiText>[0]>;

export function LayerPanel(props: {
  machineId: string;
  online: boolean;
  phone: boolean;
}) {
  const host = useHost();
  const c = colors();
  const status = signal<LayerStatus>();
  const busy = signal<LayerAction>();
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const shown = () => host.can("layerfs.status");
  const working = () => busy() !== undefined || status() === "installing";
  const active = () => status() === "enabled" || status() === "automatic";
  const enable = () =>
    status() === "available" ||
    status() === "disabled" ||
    status() === "automatic" ||
    status() === "installable";
  const error = () =>
    ["failed", "verifyFailed", "checksumFailed", "downloadFailed"].includes(
      status() ?? "",
    );
  async function request(action: LayerAction, machineId: string) {
    const current = ++generation;
    busy.set(action);
    try {
      const result = await host.call<LayerStatus>(
        "layerfs",
        action,
        { machineId },
        { timeoutMs: action === "install" ? 31 * 60_000 : 20_000 },
      );
      if (current !== generation) return;
      status.set(result);
      if (result === "installing")
        timer = setTimeout(() => void request("status", machineId), 2000);
    } catch {
      if (current === generation) status.set("failed");
    } finally {
      if (current === generation) busy.set(undefined);
    }
  }
  effect(() => {
    const machineId = props.machineId;
    const online = props.online;
    status.set(online ? undefined : "offline");
    busy.set(undefined);
    if (shown() && online) void request("status", machineId);
    cleanup(() => {
      generation++;
      clearTimeout(timer);
    });
  });
  const run = (action: LayerAction) => {
    if (!working() && props.online && host.can(`layerfs.${action}`))
      void request(action, props.machineId);
  };
  const description = () => {
    if (busy() === "install") return uiText("layerInstalling");
    if (busy() === "disable") return uiText("layerDisabling");
    const value = status();
    return value ? uiText(descriptions[value]) : uiText("layerChecking");
  };
  return (
    <If when={shown()}>
      <View
        testID={`layerfs-${props.machineId}`}
        style={{
          padding: space[16],
          gap: space[8],
          borderTopWidth: 1,
          borderColor: c().border,
        }}
      >
        <View style={{ ...(props.phone ? {} : row), gap: space[8] }}>
          <View
            style={{
              gap: space[4],
              flex: props.phone ? undefined : 1,
              minWidth: 0,
            }}
          >
            <Label weight={weight.strong}>{uiText("layerTitle")}</Label>
            <Label variant="small" tone={error() ? "red" : "mutedInk"}>
              {description()}
            </Label>
          </View>
          <If when={props.online}>
            <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
              <If when={enable() && host.can("layerfs.install")}>
                <Button
                  label={uiText(
                    status() === "installable"
                      ? "layerInstall"
                      : status() === "automatic"
                        ? "layerVerify"
                        : "layerEnable",
                  )}
                  size={control.md}
                  disabled={working()}
                  busy={busy() === "install"}
                  onPress={() => run("install")}
                />
              </If>
              <If when={active() && host.can("layerfs.disable")}>
                <Button
                  label={uiText("layerDisable")}
                  tone="plain"
                  size={control.md}
                  disabled={working()}
                  busy={busy() === "disable"}
                  onPress={() => run("disable")}
                />
              </If>
              <If when={!!status() && !working() && !enable() && !active()}>
                <Button
                  label={uiText("layerRecheck")}
                  tone="plain"
                  size={control.md}
                  onPress={() => run("status")}
                />
              </If>
            </View>
          </If>
        </View>
        <If when={active() || enable()}>
          <Label variant="small" tone="muted">
            {uiText("layerScope")}
          </Label>
        </If>
      </View>
    </If>
  );
}
