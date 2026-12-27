import {
  colors,
  focusRing,
  Label,
  row,
  StatusDot,
  border,
  control,
  opacity,
  radius,
  space,
  weight,
} from "../../ui";
import {
  computed,
  Scroll,
  View,
  type ViewRef,
  type ViewStyle,
  type JSX,
} from "nsh";

import { EmptyState } from "../../components/empty-state";
import { ListSkeleton } from "../../components/loading-skeleton";

import { uiText } from "../../i18n";
import { useLoadState } from "../../services/load-status";
import {
  sshAddress,
  sshStatus,
  sshSettling,
  useSshConnections,
} from "../../services/ssh-hosts";
import { createRovingFocus } from "../../ui/behaviors";
import { touchScreen } from "../../ui/pointer";
import { HostSwitchLocks } from "./host-switch";
import { machineStatus } from "./machines/machine-detail";
import type { useSettingsOverview } from "./overview";
import { emptyStyle } from "./section";

type Scope = ReturnType<typeof useSettingsOverview>["scope"];
interface HostTab {
  id: string;
  name: string;
  address?: string;
  detail?: string;
  color?: string;
  failed?: boolean;
  running?: boolean;
  note?: string;
}

/** Machines and SSH log connections have separate IDs and selections. */
export function HostTabs(props: {
  label: string;
  items: readonly HostTab[];
  selected?: string;
  editTabFocus?: Scope["editTabFocus"];
  phone: boolean;
  disabled?: boolean;
  style?: ViewStyle;
  onSelect: (id: string) => void;
}): JSX.Element {
  const c = colors();
  const height = (): number =>
    props.phone || touchScreen ? control.touch : space[32] + space[4];
  // The underline spans exactly the selected tab. Reveal it both when the
  // selection changes and when the scroll viewport shrinks around it.
  let underline: ViewRef | undefined;
  const reveal = (): void =>
    underline?.reveal({ vertical: "nearest", animated: false });
  const select = (id: string): void => {
    if (props.disabled !== true && id !== props.selected) {
      props.onSelect(id);
    }
  };
  const roving = createRovingFocus({
    activeId: () => props.selected,
    items: () => (props.disabled === true ? [] : props.items),
    onFocusChange: (id) => {
      if (props.editTabFocus) {
        props.editTabFocus.restore = true;
      }
      select(id);
    },
  });
  return (
    <View
      role="tablist"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled }}
      captureKeys={roving.captureKeys}
      onKeyDown={roving.onKeyDown}
      onFocusOut={() => {
        if (props.editTabFocus) {
          props.editTabFocus.restore = false;
        }
      }}
      style={{
        marginHorizontal: space[16],
        marginBottom: space[16],
        flexShrink: 0,
        opacity: props.disabled === true ? opacity.disabled : 1,
        ...props.style,
      }}
    >
      <View
        style={{
          position: "absolute",
          bottom: 0,
          left: 0,
          right: 0,
          height: border.hair,
          backgroundColor: c().border,
        }}
      />
      <Scroll
        horizontal
        scrollbar={false}
        onLayout={reveal}
        style={{ height: height(), flexShrink: 0 }}
        contentStyle={{ ...row, gap: props.phone ? space[12] : space[20] }}
      >
        <Each of={props.items} key={(item) => item.id}>
          {(item) => {
            const active = computed(() => props.selected === item().id);
            const name = (): string => {
              const tab = item();
              return tab.address !== undefined &&
                tab.address !== "" &&
                props.items.some(
                  (other) => other.name === tab.name && other.id !== tab.id,
                )
                ? [tab.name, tab.address].join(" · ")
                : tab.name;
            };
            return (
              <View
                ref={(node) => {
                  roving.register(item().id, node);
                  if (active() && props.editTabFocus?.restore === true) {
                    node.focus();
                  }
                }}
                role="tab"
                focusable={
                  props.disabled !== true && roving.isTabStop(item().id)
                }
                accessibilityLabel={item().name}
                accessibilityDescription={item().detail}
                accessibilityState={{
                  selected: active(),
                  disabled: props.disabled,
                }}
                onPress={() => {
                  select(item().id);
                }}
                focusVisibleStyle={focusRing(c(), "inset")}
                style={{
                  ...row,
                  height: height(),
                  minWidth: touchScreen ? control.touch : undefined,
                  gap: props.phone ? space[4] : space[4] + space[2],
                  flexShrink: 0,
                  cursor: props.disabled === true ? "default" : "pointer",
                }}
              >
                <If when={item().color}>
                  {(color) => (
                    <StatusDot
                      color={color()}
                      size={
                        item().failed === true || item().running === true
                          ? space[8]
                          : space[4] + space[2]
                      }
                      running={item().running}
                      failed={item().failed}
                    />
                  )}
                </If>
                <Label
                  lines={1}
                  variant={props.phone ? "small" : "body"}
                  weight={weight.strong}
                  tone={active() ? "ink" : "muted"}
                >
                  {name()}
                </Label>
                <If when={item().note}>
                  <Label variant="caption" tone="muted" lines={1}>
                    {item().note}
                  </Label>
                </If>
                <If when={active()}>
                  <View
                    ref={(node) => {
                      underline = node;
                    }}
                    onLayout={reveal}
                    style={{
                      position: "absolute",
                      bottom: 0,
                      left: 0,
                      right: 0,
                      height: border.thick,
                      borderRadius: radius.pill,
                      backgroundColor: c().ink,
                    }}
                  />
                </If>
              </View>
            );
          }}
        </Each>
      </Scroll>
    </View>
  );
}

/** Selecting a machine only changes this Settings session. Never start SSH here. */
export function SettingsHostTabs(props: {
  scope: Scope;
  phone: boolean;
  edit: boolean;
  style?: ViewStyle;
}): JSX.Element {
  const keeps = useSshConnections();
  const c = colors();
  const locks = HostSwitchLocks();
  const items = computed(() => {
    const tabs: HostTab[] = [];
    if (!props.edit) {
      tabs.push({ id: "", name: uiText("settingsAllHosts") });
    }
    for (const machine of props.scope.choices()) {
      const { ssh, online } = props.scope.machineState(machine);
      const link = ssh && sshStatus(ssh, keeps());
      const status = !online && link?.ready === true ? undefined : link;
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
      tabs.push({
        id: machine.id,
        name: machine.name,
        address,
        detail: [source, label, address].filter(Boolean).join(" · "),
        note: online ? undefined : label,
        color: c()[failed ? "red" : tone],
        failed,
        running: !!ssh && sshSettling(ssh),
      });
    }
    return tabs;
  });
  return (
    <HostTabs
      label={uiText(props.edit ? "settingsEditHost" : "settingsViewHosts")}
      items={items()}
      editTabFocus={props.edit ? props.scope.editTabFocus : undefined}
      selected={
        props.edit ? props.scope.target()?.id : (props.scope.viewId() ?? "")
      }
      disabled={Boolean(locks?.())}
      phone={props.phone}
      style={props.style}
      onSelect={(id) => {
        if (props.edit) {
          props.scope.editId.set(id);
        } else {
          props.scope.viewId.set(id || undefined);
        }
      }}
    />
  );
}

/** Wait for an explicit edit target, even if removal left only one other machine. */
export function HostChoices(props: {
  scope: Scope;
  phone: boolean;
  testID?: string;
}): JSX.Element {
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
      <View testID={props.testID}>
        <SettingsHostTabs scope={props.scope} edit phone={props.phone} />
        <Label tone="muted" style={{ paddingHorizontal: space[16] }}>
          {uiText(
            props.scope.missingTarget()
              ? "settingsMissingHost"
              : "settingsChooseHost",
          )}
        </Label>
      </View>
    </If>
  );
}
