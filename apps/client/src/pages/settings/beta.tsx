import type { MachineView } from "@yuki/client-contracts";
import type { JSX } from "nsh";
import { computed } from "nsh";
import { grow, Icon, SmoothScroll } from "../../components";
import { EmptyState } from "../../components/empty-state";
import { ListSkeleton } from "../../components/loading-skeleton";
import { icon } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";
import { sshAddress, sshUp, useSshHosts } from "../../services/ssh-hosts";
import { SettingCell, SettingGroup } from "../../ui";
import { useSettingsHostStatus } from "./host-picker";
import { LayerPanel } from "./layerfs-panel";
import { SettingsPageContainer } from "./layout";
import type { useSettingsOverview } from "./overview";
import { RustAccelerationPanel } from "./rust-acceleration-panel";
import { emptyStyle, EntityRow } from "./section";

/**
 * Settings › Beta: per-host experimental features (LayerFS workspaces and Rust build
 * acceleration). Single-host setups open straight into that machine; multi-host setups
 * reuse Settings' `HostPicker` scope and present an explicit host chooser when set to
 * "All hosts" so no offline machine is ever probed or connected implicitly.
 */
export function BetaSettings(props: {
  scope: ReturnType<typeof useSettingsOverview>["scope"];
  phone: boolean;
  header?: JSX.Element;
  onTask: (id: string, returnToPage?: boolean) => void;
  onConversation?: (id: string) => void;
}) {
  const host = useHost();
  const sshHosts = useSshHosts();
  const hostStatus = useSettingsHostStatus();
  const load = useLoadState({ targets: () => ["machines"] });

  const hasLayerFs = () => host.can("layerfs.status");
  const hasRustAccel = () => host.can("rustAcceleration.status");
  const supported = () => hasLayerFs() || hasRustAccel();

  const sshByMachine = computed(
    () => new Map(sshHosts().map((item) => [item.machineId, item])),
  );

  const isOnline = (machine: MachineView): boolean => {
    if (machine.kind === "ssh") {
      const ssh = sshByMachine().get(machine.id);
      if (ssh) return sshUp(ssh);
    }
    return machine.status === "online";
  };

  const choices = () => props.scope.choices();
  const active = computed<MachineView | undefined>(() => {
    const chosen = props.scope.selected();
    if (chosen) return chosen;
    const list = choices();
    return list.length === 1 ? list[0] : undefined;
  });

  const machineMeta = (machine: MachineView) => {
    const ssh = sshByMachine().get(machine.id);
    const kind =
      machine.kind === "primary"
        ? uiText("sshHostLocal")
        : machine.kind === "ssh"
          ? uiText("sshHostSsh")
          : undefined;
    return [kind, ssh && sshAddress(ssh)].filter(Boolean).join(" · ");
  };

  return (
    <SmoothScroll style={grow} scrollbar={false} testID="beta-settings-scroll">
      <SettingsPageContainer phone={props.phone}>
        {props.header}
        <If
          when={supported()}
          else={
            <EmptyState
              size="page"
              width="narrow"
              style={emptyStyle}
              status={
                host.state().status === "open" || host.state().ops.length > 0
                  ? "error"
                  : "loading"
              }
              loading={<ListSkeleton label={uiText("beta")} />}
              error={{
                title: uiText("betaUnsupported"),
                description: uiText("loadFailedUnsupported"),
              }}
              empty={{ title: uiText("betaUnsupported") }}
            />
          }
        >
          <If
            when={choices().length > 0}
            else={
              <EmptyState
                size="page"
                width="narrow"
                style={emptyStyle}
                status={load.shown()}
                loading={<ListSkeleton label={uiText("loadingMachines")} />}
                error={{
                  title: uiText("machinesDidNotLoad"),
                  description: load.why(),
                  retry: load.retry,
                  retrying: load.retrying(),
                }}
                empty={{
                  title: uiText("noMachinesYet"),
                  description: uiText("noMachinesYetHint"),
                }}
              />
            }
          >
            <If
              when={active()}
              else={
                <SettingGroup
                  title={uiText("settingsChooseHost")}
                  testID="beta-host-chooser"
                >
                  <Each of={choices()} key={(machine) => machine.id}>
                    {(machine) => {
                      const status = computed(() => hostStatus(machine()));
                      return (
                        <SettingCell>
                          <EntityRow
                            grouped
                            title={machine().name}
                            leading={
                              <Icon
                                name={
                                  machine().kind === "primary"
                                    ? "monitor"
                                    : "hardDrives"
                                }
                                size={icon.md}
                                tone="muted"
                              />
                            }
                            meta={machineMeta(machine())}
                            status={{
                              label: status().label,
                              color: status().color,
                            }}
                            wideMeta={props.phone}
                            caret
                            onPress={() => props.scope.select(machine().id)}
                          />
                        </SettingCell>
                      );
                    }}
                  </Each>
                </SettingGroup>
              }
            >
              {(selected) => (
                <Each of={[selected()]} key={(machine) => machine.id}>
                  {(machine) => (
                    <>
                      <If when={hasLayerFs()}>
                        <SettingGroup
                          title={uiText("layerTitle")}
                          testID={`beta-layerfs-group-${machine().id}`}
                        >
                          <SettingCell>
                            <LayerPanel
                              grouped
                              phone={props.phone}
                              onTask={(id) => props.onTask(id, true)}
                              onConversation={props.onConversation}
                              machineName={machine().name}
                              machineId={machine().id}
                              online={isOnline(machine())}
                            />
                          </SettingCell>
                        </SettingGroup>
                      </If>
                      <If when={hasRustAccel()}>
                        <SettingGroup
                          title={uiText("rustAccelTitle")}
                          testID={`beta-rust-group-${machine().id}`}
                        >
                          <SettingCell>
                            <RustAccelerationPanel
                              grouped
                              machineId={machine().id}
                              machineName={machine().name}
                              online={isOnline(machine())}
                              phone={props.phone}
                            />
                          </SettingCell>
                        </SettingGroup>
                      </If>
                    </>
                  )}
                </Each>
              )}
            </If>
          </If>
        </If>
      </SettingsPageContainer>
    </SmoothScroll>
  );
}
