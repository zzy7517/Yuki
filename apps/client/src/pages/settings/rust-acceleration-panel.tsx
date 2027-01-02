import { holdHostWhile } from "./host-switch";
import type {
  RustAccelerationResults,
  RustHostStatusView,
  RustHostProbe,
} from "@yuki/client-contracts";
import { cleanup, computed, effect, signal, View, type JSX } from "nsh";

import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { formatBytes } from "../../services/format-bytes";
import { follow, useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import { problemText } from "../../services/problem-text";
import {
  Callout,
  ConfirmDialog,
  Descriptions,
  StatusDot,
  Button,
  colors,
  Label,
  row,
  ToggleSwitch,
  control,
  space,
  weight,
} from "../../ui";

export { formatBytes };

function statusMeta(
  view: RustHostStatusView | undefined,
  online: boolean,
): {
  label: string;
  tone: "green" | "warning" | "muted" | "red";
} {
  if (!online || view?.effectiveStatus === "offline") {
    return { label: uiText("rustAccelStatusOffline"), tone: "muted" };
  }
  switch (view?.effectiveStatus) {
    case "active":
      return { label: uiText("rustAccelStatusActive"), tone: "green" };
    case "disabled":
      return { label: uiText("rustAccelStatusDisabled"), tone: "muted" };
    case "not_installed":
      return { label: uiText("rustAccelStatusNotInstalled"), tone: "muted" };
    case "unsupported":
      return { label: uiText("rustAccelStatusUnsupported"), tone: "warning" };
    default:
      return { label: uiText("rustAccelChecking"), tone: "muted" };
  }
}

/**
 * Per-host management panel for optional Rust build acceleration (huacnlee/cargo).
 * Rendered in Settings › Beta (grouped inside a `SettingGroup`), keeping each
 * host strictly isolated.
 */
export function RustAccelerationPanel(props: {
  machineId: string;
  machineName: string;
  online: boolean;
  grouped?: boolean;
  phone?: boolean;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const busy = signal<
    "" | "detect" | "toggle" | "install" | "update" | "rollback" | "uninstall"
  >("");
  holdHostWhile(() => busy() !== "" && busy() !== "detect");
  const localView = signal<RustHostStatusView | undefined>();
  const failure = signal<string | undefined>();
  const confirmUninstall = signal(false);

  const supportedByHost = (): boolean => host.can("rustAcceleration.status");
  const hostKey = computed(() => hostIdentity(host.address()) ?? "");
  follow(() => (supportedByHost() ? "rustAcceleration" : undefined));

  const view = (): RustHostStatusView | undefined => {
    const hosts = host.section<Record<string, RustHostStatusView>>(
      "rustAcceleration",
      "hosts",
    );
    const local = localView();
    return (
      hosts?.[props.machineId] ??
      (local?.machineId === props.machineId ? local : undefined)
    );
  };

  let generation = 0;
  let alive = true;
  cleanup(() => {
    alive = false;
    generation += 1;
  });

  async function refresh(checkLatest = false): Promise<void> {
    if (!supportedByHost() || busy() !== "") {
      return;
    }
    const current = ++generation;
    const machineId = props.machineId;
    busy.set("detect");
    failure.set(undefined);
    try {
      const result = await host.call<RustAccelerationResults["status"]>(
        "rustAcceleration",
        "status",
        { machineId, checkLatest },
      );
      if (alive && current === generation) {
        localView.set(result.host);
      }
    } catch (problem) {
      if (alive && current === generation) {
        failure.set(problemText(problem, host.names));
      }
    } finally {
      if (alive && current === generation) {
        busy.set("");
      }
    }
  }

  async function probeInitial(
    machineId: string,
    current: number,
  ): Promise<void> {
    try {
      const result = await host.call<RustAccelerationResults["status"]>(
        "rustAcceleration",
        "status",
        { machineId, checkLatest: false },
      );
      if (current === generation && alive) {
        localView.set(result.host);
      }
    } catch (error) {
      if (current === generation && alive) {
        failure.set(problemText(error, host.names));
      }
    }
  }

  // Probe once when mounted, when switching hosts, or when the host comes online.
  effect(() => {
    const machineId = props.machineId;
    const online = props.online;
    hostKey(); // Switching services must clear localView and re-probe even when machineId ("local") is unchanged.
    const current = ++generation;
    localView.set(undefined);
    failure.set(undefined);
    busy.set("");
    confirmUninstall.set(false);
    cleanup(() => {
      generation += 1;
    });
    if (!supportedByHost() || !online) {
      return;
    }
    void probeInitial(machineId, current);
  });

  async function toggle(enabled: boolean): Promise<void> {
    if (busy() !== "") {
      return;
    }
    const current = ++generation;
    const machineId = props.machineId;
    busy.set("toggle");
    failure.set(undefined);
    try {
      const result = await host.call<RustAccelerationResults["setEnabled"]>(
        "rustAcceleration",
        "setEnabled",
        { machineId, enabled },
      );
      if (alive && current === generation) {
        localView.set(result.host);
      }
    } catch (problem) {
      if (alive && current === generation) {
        failure.set(problemText(problem, host.names));
      }
    } finally {
      if (alive && current === generation) {
        busy.set("");
      }
    }
  }

  async function install(): Promise<void> {
    if (busy() !== "") {
      return;
    }
    const current = ++generation;
    const machineId = props.machineId;
    busy.set("install");
    failure.set(undefined);
    try {
      const result = await host.call<RustAccelerationResults["install"]>(
        "rustAcceleration",
        "install",
        { machineId },
      );
      if (!alive || current !== generation) {
        return;
      }
      localView.set(result.host);
      if (
        result.host.probe?.activeVersion !== undefined &&
        result.host.probe.activeVersion !== null &&
        result.host.probe.activeVersion !== ""
      ) {
        showToast({
          title: uiText("rustAccelInstalledToast", {
            version: result.host.probe.activeVersion,
          }),
          tone: "green",
        });
      }
    } catch (problem) {
      if (alive && current === generation) {
        failure.set(problemText(problem, host.names));
      }
    } finally {
      if (alive && current === generation) {
        busy.set("");
      }
    }
  }

  async function update(): Promise<void> {
    if (busy() !== "") {
      return;
    }
    const current = ++generation;
    const machineId = props.machineId;
    busy.set("update");
    failure.set(undefined);
    try {
      const result = await host.call<RustAccelerationResults["update"]>(
        "rustAcceleration",
        "update",
        { machineId },
      );
      if (!alive || current !== generation) {
        return;
      }
      localView.set(result.host);
      showToast({
        title: result.changed
          ? uiText("rustAccelUpdatedToast", {
              version: result.host.probe?.activeVersion ?? "",
            })
          : uiText("rustAccelAlreadyLatestToast"),
        tone: result.changed ? "green" : "blue",
      });
    } catch (problem) {
      if (alive && current === generation) {
        failure.set(problemText(problem, host.names));
      }
    } finally {
      if (alive && current === generation) {
        busy.set("");
      }
    }
  }

  async function rollback(): Promise<void> {
    if (busy() !== "") {
      return;
    }
    const current = ++generation;
    const machineId = props.machineId;
    busy.set("rollback");
    failure.set(undefined);
    try {
      const result = await host.call<RustAccelerationResults["rollback"]>(
        "rustAcceleration",
        "rollback",
        { machineId },
      );
      if (!alive || current !== generation) {
        return;
      }
      localView.set(result.host);
      if (
        result.host.probe?.activeVersion !== undefined &&
        result.host.probe.activeVersion !== null &&
        result.host.probe.activeVersion !== ""
      ) {
        showToast({
          title: uiText("rustAccelRolledBackToast", {
            version: result.host.probe.activeVersion,
          }),
          tone: "blue",
        });
      }
    } catch (problem) {
      if (alive && current === generation) {
        failure.set(problemText(problem, host.names));
      }
    } finally {
      if (alive && current === generation) {
        busy.set("");
      }
    }
  }

  async function uninstall(): Promise<void> {
    if (busy() !== "") {
      return;
    }
    const current = ++generation;
    const machineId = props.machineId;
    busy.set("uninstall");
    failure.set(undefined);
    try {
      const result = await host.call<RustAccelerationResults["uninstall"]>(
        "rustAcceleration",
        "uninstall",
        { machineId },
      );
      if (!alive || current !== generation) {
        return;
      }
      localView.set(result.host);
      confirmUninstall.set(false);
      showToast({
        title: uiText("rustAccelUninstalledToast"),
        tone: "blue",
      });
    } catch (problem) {
      if (alive && current === generation) {
        failure.set(problemText(problem, host.names));
      }
    } finally {
      if (alive && current === generation) {
        busy.set("");
      }
    }
  }

  const probe = (): RustHostProbe | null => view()?.probe ?? null;
  const unsupportedProbe = (): RustHostProbe | undefined => {
    const current = probe();
    return current !== null && !current.supported ? current : undefined;
  };
  const meta = (): {
    label: string;
    tone: "green" | "warning" | "muted" | "red";
  } => statusMeta(view(), props.online);
  const canToggle = (): boolean =>
    props.online &&
    busy() === "" &&
    Boolean(probe()?.supported) &&
    (view()?.enabled === true || Boolean(probe()?.installed));

  const managedText = (): string => {
    const p = probe();
    if (!p) {
      return "—";
    }
    if (!p.installed || p.activeVersion === null || p.activeVersion === "") {
      return uiText("rustAccelStatusNotInstalled");
    }
    const parts = [`v${p.activeVersion}`];
    if (
      p.updateAvailable &&
      p.latestVersion !== null &&
      p.latestVersion !== ""
    ) {
      parts.push(
        uiText("rustAccelUpdateAvailable", { version: p.latestVersion }),
      );
    } else if (p.latestVersion !== null && p.latestVersion !== "") {
      parts.push(uiText("rustAccelUpToDate"));
    }
    if (p.previousVersion !== null && p.previousVersion !== "") {
      parts.push(
        uiText("rustAccelPreviousVersion", { version: p.previousVersion }),
      );
    }
    return parts.join(" · ");
  };

  const officialText = (): string => {
    const off = probe()?.official;
    if (!off) {
      return "—";
    }
    if (
      (off.cargoVersion === null || off.cargoVersion === "") &&
      (off.rustupVersion === null || off.rustupVersion === "")
    ) {
      return uiText("rustAccelOfficialMissing");
    }
    return [off.cargoVersion, off.rustupVersion].filter(Boolean).join(" · ");
  };

  const cacheText = (): string => {
    const cache = probe()?.cache;
    if (!cache) {
      return "—";
    }
    if (!cache.exists || cache.totalBytes === 0) {
      return uiText("rustAccelCacheEmpty");
    }
    return uiText("rustAccelCacheBreakdown", {
      total: formatBytes(cache.totalBytes),
      shared: formatBytes(cache.sharedDepsBytes),
      count: cache.projectCount,
      projects: formatBytes(cache.projectsBytes),
    });
  };

  return (
    <If when={supportedByHost()}>
      <View
        testID={`rust-accel-panel-${props.machineId}`}
        style={{
          padding: space[16],
          gap: space[12],
          borderTopWidth: props.grouped === true ? 0 : 1,
          borderColor: c().border,
        }}
      >
        <If
          when={props.grouped}
          else={
            <View style={{ ...row, alignItems: "center", gap: space[8] }}>
              <Label weight={weight.strong} style={{ flex: 1 }}>
                {uiText("rustAccelTitle")}
              </Label>
              <View style={{ ...row, alignItems: "center", gap: space[4] }}>
                <StatusDot color={c()[meta().tone]} />
                <Label variant="small" tone="mutedInk">
                  {meta().label}
                </Label>
              </View>
            </View>
          }
        >
          <View style={{ ...row, alignItems: "center", gap: space[8] }}>
            <StatusDot color={c()[meta().tone]} />
            <Label
              variant="small"
              weight={weight.strong}
              style={{ flexShrink: 1 }}
            >
              {props.machineName}
            </Label>
            <Label variant="small" tone="mutedInk" style={{ flexShrink: 1 }}>
              {meta().label}
            </Label>
          </View>
        </If>
        <Label variant="small" tone="muted">
          {uiText("rustAccelSubtitle")}
        </Label>

        <If
          when={props.online}
          else={
            <Callout
              tone="neutral"
              inline
              title={uiText("rustAccelStatusOffline")}
              description={uiText("rustAccelOfflineHint")}
            />
          }
        >
          <View
            style={{
              ...row,
              alignItems: "center",
              gap: space[12],
              paddingVertical: space[4],
            }}
          >
            <View style={{ flex: 1, gap: space[2] }}>
              <Label variant="small" weight={weight.medium}>
                {uiText("rustAccelEnable")}
              </Label>
              <Label variant="caption" tone="muted">
                {uiText("rustAccelEnableHint")}
              </Label>
            </View>
            <ToggleSwitch
              label={uiText("rustAccelEnable")}
              checked={view()?.enabled === true}
              disabled={!canToggle()}
              onChange={(checked) => void toggle(checked)}
            />
          </View>

          <If when={probe()}>
            <Descriptions
              layout={props.phone === true ? "vertical" : "horizontal"}
              items={[
                {
                  label: uiText("rustAccelManagedVersion"),
                  value: managedText(),
                },
                {
                  label: uiText("rustAccelOfficialToolchain"),
                  value: officialText(),
                },
                {
                  label: uiText("rustAccelCacheUsage"),
                  value: cacheText(),
                },
              ]}
            />
          </If>

          <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
            <Button
              label={
                busy() === "detect"
                  ? uiText("rustAccelChecking")
                  : uiText("rustAccelDetect")
              }
              size={control.sm}
              tone="plain"
              disabled={busy() !== ""}
              onPress={() => void refresh(true)}
            />
            <If
              when={probe()?.supported === true && probe()?.installed !== true}
            >
              <Button
                label={
                  busy() === "install"
                    ? uiText("rustAccelInstalling")
                    : uiText("rustAccelInstall")
                }
                size={control.sm}
                tone="primary"
                disabled={busy() !== ""}
                onPress={() => void install()}
              />
            </If>
            <If when={probe()?.supported && probe()?.installed}>
              <Button
                label={
                  busy() === "update"
                    ? uiText("rustAccelUpdating")
                    : uiText("rustAccelUpdate")
                }
                size={control.sm}
                tone={probe()?.updateAvailable === true ? "primary" : "plain"}
                disabled={busy() !== ""}
                onPress={() => void update()}
              />
            </If>
            <If when={probe()?.previousVersion}>
              {(prev) => (
                <Button
                  label={
                    busy() === "rollback"
                      ? uiText("rustAccelRollingBack")
                      : uiText("rustAccelRollback", { version: prev() })
                  }
                  size={control.sm}
                  tone="plain"
                  disabled={busy() !== ""}
                  onPress={() => void rollback()}
                />
              )}
            </If>
            <If when={probe()?.installed}>
              <Button
                label={
                  busy() === "uninstall"
                    ? uiText("rustAccelUninstalling")
                    : uiText("rustAccelUninstall")
                }
                size={control.sm}
                tone="ghost"
                disabled={busy() !== ""}
                onPress={() => {
                  confirmUninstall.set(true);
                }}
              />
            </If>
          </View>

          <If when={unsupportedProbe()}>
            {(current) => (
              <Callout
                tone="warning"
                inline
                title={uiText("rustAccelStatusUnsupported")}
                description={current().unsupportedReason ?? undefined}
              />
            )}
          </If>

          <If when={probe()?.pathShadowed}>
            <Callout
              tone="warning"
              inline
              title={uiText("rustAccelPathShadowTitle")}
              description={uiText("rustAccelPathShadowDesc", {
                path: probe()?.loginShellCargoPath ?? "cargo",
              })}
            />
          </If>

          <If when={failure() ?? view()?.error ?? undefined}>
            {(text) => (
              <Callout
                tone="danger"
                inline
                title={uiText("rustAccelActionFailed")}
                description={text()}
              />
            )}
          </If>

          <Label variant="caption" tone="muted">
            {uiText("rustAccelCaveatNote")}
          </Label>
        </If>

        <If when={confirmUninstall()}>
          <ConfirmDialog
            title={uiText("rustAccelUninstallTitle", {
              name: props.machineName,
            })}
            description={uiText("rustAccelUninstallDesc")}
            confirmLabel={uiText("rustAccelUninstall")}
            tone="danger"
            phone={props.phone === true}
            busy={busy() === "uninstall"}
            onConfirm={() => void uninstall()}
            onClose={() => {
              confirmUninstall.set(false);
            }}
          />
        </If>
      </View>
    </If>
  );
}
