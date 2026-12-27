import {
  type Layout,
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
  menuMotion,
  screenInsets,
  control,
  icon,
  radius,
  shadow,
  space,
  weight,
} from "../../ui";
import type { SshHostView } from "@yuki/client-contracts";
import {
  type ViewStyle,
  reduceMotion,
  safeArea,
  signal,
  View,
  type JSX,
} from "nsh";

import { Popover, Sheet } from "nsh/base";

import { canHover } from "../../ui/pointer";

import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { SshHostForm } from "../settings/ssh/ssh-host-form";
import { isHostChoice, useHostChoices, type HostChoice } from "./host-choices";
import { HostList, useHostConnect } from "./host-list";

/** The popup's width: a name, the line under it (a status word and what it is), and Connect beside them. */
const popupWidth = 304;
/** How far the popup's list grows before it scrolls within. */
const popupMaxHeight = 360;
/** How much of the screen a phone's sheet may take. */
const sheetMaxHeight = "80%";

/**
 * The host a project or an agent goes on (after orca's `Project host` submenu): this computer,
 * the machines, and the SSH hosts with how their connections stand. Choosing an SSH host that
 * is not up brings its connection up on the spot; what that comes to is a toast here, unless
 * the page it is on draws it itself (`onSettled`). At the foot, an SSH host can be added
 * without leaving the page the picker is on.
 */
export function HostSelector(props: {
  layout: Layout;
  /** The machine chosen: the primary's id is this computer; nothing is this computer too. */
  value: string | undefined;
  onChange: (machineId: string | undefined) => void;
  triggerStyle?: ViewStyle;
  /** Hears of a connection brought up from here once it is up or has given up; a failure is a toast without it. */
  onSettled?: (host: SshHostView) => void;
}): JSX.Element {
  const c = colors();
  const choices = useHostChoices();
  const open = signal(false);
  const adding = signal(false);
  const phone = (): boolean => props.layout === "phone";
  const thisComputer = (): HostChoice => choices()[0];
  const chosen = (): HostChoice | undefined =>
    choices().find((one) => isHostChoice(props.value, one, thisComputer()));
  const rise = () => menuMotion("start", reduceMotion());
  const connect = useHostConnect((one) => {
    if (props.onSettled) {
      props.onSettled(one);
      return;
    }
    const failure = one.connection?.failure;
    if (failure) {
      showToast({ title: failure.text, body: failure.next, tone: "red" });
    }
  });
  function pick(machineId: string | undefined): void {
    props.onChange(machineId);
    open.set(false);
  }
  const list = (sheet: boolean): JSX.Element => (
    <HostList
      sheet={sheet}
      value={props.value}
      onPick={pick}
      connect={connect}
      onAddHost={() => {
        open.set(false);
        adding.set(true);
      }}
    />
  );

  const surfaceInsets = screenInsets();
  const bottomInset = (): number =>
    Math.max(safeArea().bottom, surfaceInsets().bottom);
  /** The picker's trigger. A popup's is the pressable and names itself; a sheet's sits nameless in a pressable of its own. */
  const trigger = (pressable: boolean): JSX.Element => (
    <View
      role={pressable ? "button" : undefined}
      accessibilityLabel={pressable ? uiText("sshHostLabel") : undefined}
      accessibilityState={{ expanded: pressable ? open() : undefined }}
      accessibilityValue={
        pressable ? { text: chosen()?.name ?? "" } : undefined
      }
      hoverStyle={canHover ? { borderColor: c().ink } : undefined}
      focusVisibleStyle={focusRing(c())}
      style={{
        ...row,
        // As wide as its name, not as wide as the room it is in.
        alignSelf: "flex-start",
        height: control.lg,
        minWidth: control.lg,
        gap: space[8],
        paddingHorizontal: space[8],
        borderWidth: 1,
        borderColor: c().strong,
        backgroundColor: c().canvas,
        cursor: "pointer",
        ...props.triggerStyle,
      }}
    >
      <Icon name="monitor" size={icon.sm} tone="muted" />
      <Label variant="small" lines={1} style={{ flex: 1, minWidth: 0 }}>
        {chosen()?.name ?? uiText("sshHostThisComputer")}
      </Label>
      <Icon name="down" size={icon.sm} tone="muted" />
    </View>
  );
  const title = (): string => chosen()?.name ?? uiText("sshHostThisComputer");
  return (
    <>
      <If
        when={phone()}
        else={
          <Popover
            placement="bottom"
            align="start"
            offset={3}
            margin={8}
            open={open()}
            onOpenChange={(event) => {
              open.set(event.open);
            }}
            popupStyle={{
              width: popupWidth,
              borderWidth: 1,
              borderColor: c().strong,
              borderRadius: radius.lg,
              overflow: "hidden",
              backgroundColor: c().canvas,
              boxShadow: shadow().popover,
              ...rise().style,
            }}
            popupStartingStyle={rise().starting}
            popupEndingStyle={rise().ending}
            trigger={trigger(true)}
          >
            <View
              style={{
                height: space[32],
                justifyContent: "center",
                paddingHorizontal: space[12],
                borderBottomWidth: 1,
                borderColor: c().border,
              }}
            >
              <Label variant="caption" tone="muted">
                {uiText("sshHostProjectHost")}
              </Label>
            </View>
            <SmoothScroll
              role="menu"
              style={{ maxHeight: popupMaxHeight }}
              scrollbar={false}
            >
              {list(false)}
            </SmoothScroll>
          </Popover>
        }
      >
        {/* A sheet's trigger is the pressable itself (as `MenuFrame`'s is), so it names itself. */}
        <View
          role="button"
          accessibilityLabel={uiText("sshHostLabel")}
          accessibilityState={{ expanded: open() }}
          accessibilityValue={{ text: chosen()?.name ?? "" }}
          onPress={() => {
            open.set(!open());
          }}
          focusVisibleStyle={focusRing(c())}
          style={{ minWidth: 0, cursor: "pointer" }}
        >
          {trigger(false)}
        </View>
        <Sheet
          side="bottom"
          open={open()}
          onOpenChange={(event) => {
            open.set(event.open);
          }}
          popupStyle={{
            width: "100%",
            borderTopWidth: 1,
            borderColor: c().strong,
            backgroundColor: c().canvas,
            maxHeight: sheetMaxHeight,
            paddingBottom: space[8] + bottomInset(),
          }}
          backdropStyle={{ backgroundColor: c().sheetScrim }}
        >
          <View
            style={{
              alignItems: "center",
              paddingTop: space[8],
              paddingBottom: space[4],
            }}
          >
            <View
              style={{
                width: space[40] - space[4],
                height: space[4],
                backgroundColor: c().strong,
              }}
            />
          </View>
          <View
            style={{
              ...row,
              height: control.touch,
              paddingLeft: space[16],
              paddingRight: space[8],
            }}
          >
            <Label weight={weight.strong} lines={1} style={grow}>
              {title()}
            </Label>
            <Button
              label={uiText("close")}
              exit
              icon="close"
              iconOnly
              iconSize={icon.md}
              tone="ghost"
              size={control.lg}
              onPress={() => {
                open.set(false);
              }}
            />
          </View>
          <SmoothScroll role="menu" style={{ flexShrink: 1 }} scrollbar={false}>
            {list(true)}
          </SmoothScroll>
        </Sheet>
      </If>
      <If when={adding()}>
        <SshHostForm
          phone={phone()}
          onClose={() => {
            adding.set(false);
          }}
        />
      </If>
    </>
  );
}
