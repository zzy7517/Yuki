import type { MachineView } from "@yuki/client-contracts";
import { computed, signal, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  colors,
  Icon,
  Label,
  row,
} from "../../components";
import { MenuRow, MenuRule } from "../../components/menu";
import { StatusDot } from "../../components/status-dot";
import { border, control, icon, radius, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useFeatures } from "../../services/features";
import {
  sshAddress,
  sshStatus,
  useSshConnections,
  useSshHosts,
} from "../../services/ssh-hosts";
import type { useSettingsOverview } from "./overview";
import { SshHostForm } from "./ssh/ssh-host-form";
import { machineStatus } from "./machines/machine-detail";

const popupWidth = 288;
const phoneTriggerWidth = 164;

export function useSettingsHostStatus() {
  const hosts = useSshHosts();
  const keeps = useSshConnections();
  const byMachine = computed(
    () => new Map(hosts().map((host) => [host.machineId, host])),
  );
  const c = colors();
  return (machine: MachineView) => {
    const ssh = byMachine().get(machine.id);
    const status = ssh && sshStatus(ssh, keeps());
    const tone =
      status?.tone ?? (machine.status === "online" ? "green" : "strong");
    return {
      ssh,
      label: status?.word ?? machineStatus(machine),
      color: c()[tone],
    };
  };
}

/** Filtering settings must also work offline. Picking a host never starts SSH. */
export function SettingsHostPicker(props: {
  scope: ReturnType<typeof useSettingsOverview>["scope"];
  phone: boolean;
  inline?: boolean;
}) {
  const features = useFeatures();
  const hostStatus = useSettingsHostStatus();
  const c = colors();
  const adding = signal(false);
  const current = props.scope.selected;
  const select = props.scope.select;
  const all = () => uiText("settingsAllHosts");
  return (
    <>
      <ActionMenu
        label={uiText("sshHostLabel")}
        sheetTitle={uiText("sshHostLabel")}
        value={current()?.name ?? all()}
        truncateValue
        leading={
          <Icon
            name={current()?.kind === "primary" ? "monitor" : "hardDrives"}
            tone="mutedInk"
          />
        }
        popupWidth={popupWidth}
        triggerStyle={{
          width: props.inline ? phoneTriggerWidth : undefined,
          height: props.phone ? control.touch : control.lg,
          paddingHorizontal:
            props.phone && !props.inline ? space[16] : space[12],
          borderWidth: props.phone && !props.inline ? 0 : border.hair,
          borderColor: c().border,
          borderRadius: props.phone && !props.inline ? undefined : radius.md,
          backgroundColor:
            props.phone && !props.inline ? undefined : c().canvas,
        }}
      >
        <ActionItem
          label={all()}
          checked={!current()}
          roomy
          onSelect={() => select(undefined)}
        />
        <Each of={props.scope.choices()} key={(machine) => machine.id}>
          {(machine) => {
            const selected = () => machine().id === current()?.id;
            const status = computed(() => hostStatus(machine()));
            const detail = () => {
              const host = status().ssh;
              const source =
                machine().kind === "primary"
                  ? uiText("sshHostLocal")
                  : machine().kind === "ssh"
                    ? uiText("sshHostSsh")
                    : undefined;
              return [source, status().label, host && sshAddress(host)]
                .filter(Boolean)
                .join(" · ");
            };
            return (
              <MenuRow
                label={machine().name}
                description={detail()}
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
                <StatusDot color={status().color} />
                <Icon
                  name={machine().kind === "primary" ? "monitor" : "hardDrives"}
                  tone="muted"
                />
                <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                  <Label lines={1}>{machine().name}</Label>
                  <Label variant="small" tone="muted">
                    {detail()}
                  </Label>
                </View>
                <If when={selected()}>
                  <Icon name="check" size={icon.sm} />
                </If>
              </MenuRow>
            );
          }}
        </Each>
        <If when={features.sshHosts()}>
          <MenuRule
            style={{
              height: 1,
              marginVertical: space[4],
              backgroundColor: c().border,
            }}
          />
          <MenuRow
            label={uiText("sshAddHost")}
            onSelect={() => adding.set(true)}
            style={{
              ...row,
              minHeight: control.touch,
              paddingHorizontal: space[12],
              gap: space[8],
            }}
          >
            <Icon name="plus" tone="muted" />
            <Label>{uiText("sshAddHost")}</Label>
          </MenuRow>
        </If>
      </ActionMenu>
      <If when={adding()}>
        <SshHostForm phone={props.phone} onClose={() => adding.set(false)} />
      </If>
    </>
  );
}
