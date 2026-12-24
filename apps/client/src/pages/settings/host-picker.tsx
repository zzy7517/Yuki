import type { MachineView } from "@yuki/client-contracts";
import { computed, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  colors,
  Icon,
  Label,
  row,
} from "../../components";
import { MenuRow } from "../../components/menu";
import { StatusDot } from "../../components/status-dot";
import { border, control, icon, radius, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { EmptyState } from "../../components/empty-state";
import { ListSkeleton } from "../../components/loading-skeleton";
import { useLoadState } from "../../services/load-status";
import { SettingCell, SettingGroup } from "../../ui";
import { emptyStyle, EntityRow } from "./section";
import {
  sshAddress,
  sshStatus,
  sshSettling,
  useSshConnections,
} from "../../services/ssh-hosts";
import type { useSettingsOverview } from "./overview";
import { HostSwitchLocks } from "./host-switch";
import { machineStatus } from "./machines/machine-detail";

const popupWidth = 288;
const phoneTriggerWidth = 168;
const triggerWidth = 200;
const hostListWidth = 512;
type Scope = ReturnType<typeof useSettingsOverview>["scope"];

function useSettingsHostStatus(scope: Scope) {
  const keeps = useSshConnections();
  const c = colors();
  return (machine: MachineView) => {
    const { ssh, online } = scope.machineState(machine);
    const link = ssh && sshStatus(ssh, keeps());
    const status = !online && link?.ready ? undefined : link;
    const failed =
      status?.tone === "red" || ssh?.connection?.program?.status === "failed";
    const tone = status?.tone ?? (online ? "green" : "strong");
    const source =
      machine.kind === "primary"
        ? uiText("sshHostLocal")
        : machine.kind === "ssh"
          ? uiText("sshHostSsh")
          : undefined;
    const address = ssh && sshAddress(ssh);
    const label =
      status?.word ??
      (online ? machineStatus(machine) : uiText("machineOffline"));
    return {
      label,
      online,
      meta: [source, address].filter(Boolean).join(" · "),
      detail: [source, label, address].filter(Boolean).join(" · "),
      color: c()[failed ? "red" : tone],
      failed,
      running: !!ssh && sshSettling(ssh),
    };
  };
}

/** The first edit always requires a concrete machine. An invalid target stays
 * invalid even if only one other machine remains. */
export function HostChoices(props: {
  scope: Scope;
  phone: boolean;
  testID?: string;
}) {
  const hostStatus = useSettingsHostStatus(props.scope);
  const load = useLoadState({ targets: () => ["machines"] });
  return (
    <If
      when={props.scope.choices().length}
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
            title: uiText(
              props.scope.missingTarget()
                ? "settingsMissingHost"
                : "noMachinesYet",
            ),
            description: uiText("noMachinesYetHint"),
          }}
        />
      }
    >
      <View style={{ maxWidth: hostListWidth }}>
        <SettingGroup
          title={uiText(
            props.scope.missingTarget()
              ? "settingsMissingHost"
              : "settingsChooseHost",
          )}
          testID={props.testID}
        >
          <Each of={props.scope.choices()} key={(item) => item.id}>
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
                    meta={status().meta}
                    status={status()}
                    wideMeta={props.phone}
                    caret
                    onPress={() => props.scope.editId.set(machine().id)}
                  />
                </SettingCell>
              );
            }}
          </Each>
        </SettingGroup>
      </View>
    </If>
  );
}

/** Selecting a machine only changes this Settings session. Never start SSH here. */
export function SettingsHostPicker(props: {
  scope: Scope;
  phone: boolean;
  edit: boolean;
}) {
  const hostStatus = useSettingsHostStatus(props.scope);
  const c = colors();
  const locks = HostSwitchLocks();
  const disabled = () => !!locks?.();
  const current = () =>
    props.edit ? props.scope.target() : props.scope.viewed();
  const label = () =>
    uiText(props.edit ? "settingsEditHost" : "settingsViewHosts");
  const all = () => uiText("settingsAllHosts");
  const value = () => {
    const machine = current();
    if (!machine) return props.edit ? uiText("settingsChooseHost") : all();
    const status = hostStatus(machine);
    return status.online
      ? machine.name
      : [machine.name, status.label].join(" · ");
  };
  const select = (id: string) => {
    if (disabled()) return;
    if (props.edit) props.scope.editId.set(id);
    else props.scope.viewId.set(id);
  };
  return (
    <ActionMenu
      label={label()}
      sheetTitle={label()}
      disabled={disabled()}
      value={value()}
      truncateValue
      leading={
        <View style={{ ...row, gap: space[4] }}>
          <Label variant="small" tone="muted">
            {uiText(props.edit ? "settingsEdit" : "settingsView")}
          </Label>
          <If when={current()}>
            {(machine) => <StatusDot {...hostStatus(machine())} />}
          </If>
        </View>
      }
      popupWidth={popupWidth}
      triggerStyle={{
        width: props.phone ? phoneTriggerWidth : triggerWidth,
        maxWidth: "100%",
        height: props.phone ? control.touch : control.lg,
        paddingHorizontal: space[8],
        borderWidth: border.hair,
        borderColor: c().border,
        borderRadius: radius.md,
        backgroundColor: c().canvas,
      }}
    >
      <If when={!props.edit}>
        <ActionItem
          label={all()}
          checked={!current()}
          roomy
          onSelect={() => props.scope.viewId.set(undefined)}
        />
      </If>
      <Each of={props.scope.choices()} key={(machine) => machine.id}>
        {(machine) => {
          const selected = () => machine().id === current()?.id;
          const status = computed(() => hostStatus(machine()));
          return (
            <MenuRow
              label={machine().name}
              description={status().detail}
              role="menuitemradio"
              checked={selected()}
              onSelect={() => select(machine().id)}
              style={{
                ...row,
                paddingHorizontal: space[12],
                paddingVertical: space[8],
                gap: space[8],
              }}
            >
              <StatusDot {...status()} />
              <Icon
                name={machine().kind === "primary" ? "monitor" : "hardDrives"}
                tone="muted"
              />
              <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                <Label lines={1}>{machine().name}</Label>
                <Label variant="small" tone="muted">
                  {status().detail}
                </Label>
              </View>
              <If when={selected()}>
                <Icon name="check" size={icon.sm} />
              </If>
            </MenuRow>
          );
        }}
      </Each>
    </ActionMenu>
  );
}
