import type { MachineView, SshHostView } from "@yuki/client-contracts";

import { computed, signal, View, type JSX } from "nsh";

import { EmptyState } from "../../../components/empty-state";
import { ListSkeleton } from "../../../components/loading-skeleton";

import { uiText, useText } from "../../../i18n";
import { useFeatures } from "../../../services/features";
import { relativeTime, useHost } from "../../../services/host";
import { useLoadState } from "../../../services/load-status";
import { useSshHosts } from "../../../services/ssh-hosts";
import {
  SettingCell,
  SettingGroup,
  type Layout,
  ActionItem,
  colors,
  grow,
  Header,
  Icon,
  Label,
  SmoothScroll,
  icon,
  space,
} from "../../../ui";
import { SettingsPageContainer, SettingsPageHeader } from "../layout";
import { emptyStyle, EntityRow } from "../section";
import { SshDetailsDialog } from "../ssh/ssh-details-dialog";
import { SshHostsSection } from "../ssh/ssh-hosts";
import { DesktopBrowserNodeCard } from "./desktop-browser-node";
import {
  MachineDetail,
  machineStatus,
  machineStatusTone,
  machineSystem,
} from "./machine-detail";
import { canRemoveMachine, RemoveMachine } from "./machine-dialogs";
import { MachineResourceSummary } from "./machine-resources";

function MachineRow(props: {
  item: MachineView;
  phone: boolean;
  open: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const removing = signal(false);
  const primary = (): boolean => props.item.kind === "primary";
  const removable = (): boolean => canRemoveMachine(host, props.item);
  const metadata = (): string =>
    [
      primary() && uiText("machinePrimary"),
      props.item.status === "offline" &&
        props.item.lastSeenAt &&
        uiText("machineLastSeen", {
          time: relativeTime(props.item.lastSeenAt),
        }),
      machineSystem(props.item.os) ?? props.item.platform,
      props.item.home,
    ]
      .filter(Boolean)
      .join(" · ");
  const statusColor = (): string => {
    const tone = machineStatusTone(props.item);
    return tone === "muted"
      ? c().strong
      : tone === "warning"
        ? c().warning
        : c().green;
  };
  return (
    <>
      <SettingCell>
        <EntityRow
          grouped
          title={props.item.name}
          titleTone={props.item.status === "offline" ? "muted" : "ink"}
          leading={<Icon name="monitor" size={icon.md} tone="muted" />}
          meta={
            props.item.resources ? (
              <View style={{ gap: space[4] }}>
                <If when={metadata() !== ""}>
                  <Label variant="small" tone="muted">
                    {metadata()}
                  </Label>
                </If>
                <If when={props.item.resources}>
                  {(resources) => (
                    <MachineResourceSummary
                      resources={resources()}
                      testID={`machine-summary-${props.item.id}`}
                    />
                  )}
                </If>
              </View>
            ) : (
              metadata()
            )
          }
          status={{ label: machineStatus(props.item), color: statusColor() }}
          wideMeta={props.phone}
          caret={!removable()}
          menuLabel={uiText("machineActions", { name: props.item.name })}
          menu={
            removable() ? (
              <ActionItem
                label={uiText("machineMenuRemove")}
                onSelect={() => {
                  removing.set(true);
                }}
              />
            ) : undefined
          }
          onPress={props.open}
        />
      </SettingCell>
      <If when={removing() && removable()}>
        <RemoveMachine
          item={props.item}
          phone={props.phone}
          onClose={() => {
            removing.set(false);
          }}
        />
      </If>
    </>
  );
}

export function Machines(props: {
  machines: MachineView[];
  layout: Layout;
  onTask: (id: string, returnToPage?: boolean) => void;
  onBack: () => void;
}): JSX.Element {
  const features = useFeatures();
  const sshHosts = useSshHosts();
  const text = useText();
  const machineId = signal("");
  const sshId = signal("");
  const phone = (): boolean => props.layout === "phone";
  // SSH machines have their own rows, keyed by the host that manages the connection.
  const visible = computed(() =>
    props.machines
      .filter((item) => item.kind !== "ssh")
      .sort(
        (a, b) => Number(b.kind === "primary") - Number(a.kind === "primary"),
      ),
  );
  const total = (): number =>
    visible().length + (features.sshHosts() ? sshHosts().length : 0);
  const machine = (): MachineView | undefined =>
    visible().find((item) => item.id === machineId());
  const sshHost = (): SshHostView | undefined =>
    features.sshHosts()
      ? sshHosts().find((item) => item.id === sshId())
      : undefined;
  const load = useLoadState({ targets: () => ["machines"] });
  return (
    <>
      <If when={phone()}>
        <Header
          title={text("settings")}
          layout="phone"
          onBack={props.onBack}
          backIconSize={icon.md}
        />
      </If>
      <SmoothScroll style={grow} scrollbar={false}>
        <SettingsPageContainer phone={phone()}>
          <SettingsPageHeader
            title={text("machines")}
            count={total()}
            description={uiText("machinesSettingsHint")}
            phone={phone()}
          />
          <If
            when={
              !visible().length &&
              (load.shown() !== "empty" || !features.sshHosts())
            }
          >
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
          </If>
          <If when={visible().length > 0}>
            <SettingGroup title={uiText("machinesLocalGroup")}>
              <Each of={visible()} key={(item) => item.id}>
                {(item) => (
                  <MachineRow
                    item={item()}
                    phone={phone()}
                    open={() => {
                      machineId.set(item().id);
                    }}
                  />
                )}
              </Each>
            </SettingGroup>
          </If>
          <If when={features.sshHosts()}>
            <SshHostsSection
              onDetails={sshId.set}
              hosts={sshHosts()}
              layout={props.layout}
            />
          </If>
          <DesktopBrowserNodeCard phone={phone()} />
        </SettingsPageContainer>
      </SmoothScroll>
      {/* Keep the details outside the list so wheel events at either end cannot scroll Machines. */}
      <If when={sshHost()}>
        {(item) => (
          <SshDetailsDialog
            item={item()}
            phone={phone()}
            onTask={props.onTask}
            onClose={() => {
              sshId.set("");
            }}
          />
        )}
      </If>
      <If when={machine()}>
        {(item) => (
          <MachineDetail
            item={item()}
            phone={phone()}
            onTask={props.onTask}
            onClose={() => {
              machineId.set("");
            }}
          />
        )}
      </If>
    </>
  );
}
