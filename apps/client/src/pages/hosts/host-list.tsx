import type { SshHostView } from "@eta/client-contracts";
import { effect, signal, View } from "nsh";
import {
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
} from "../../components";
import { canHover } from "../../components/menu";
import { shownWhile } from "../../components/pending";
import { StatusDot } from "../../components/status-dot";
import {
  control,
  icon,
  opacity,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import {
  sshUp,
  useSshConnections,
  useSshHosts,
} from "../../services/ssh-hosts";
import { type HostChoice, isHostChoice, useHostChoices } from "./host-choices";

/** A host's row: two lines and the room around them; a finger's on a phone. */
export const hostRowHeight = { popup: 48, sheet: 52 } as const;

/** The selected row's mark: a dot in the slot every row keeps for it. */
function Mark(props: { chosen: () => boolean }) {
  const c = colors();
  return (
    <View
      accessibilityElementsHidden
      style={{
        width: icon.md,
        height: icon.md,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <If when={props.chosen()}>
        <View
          style={{
            width: space[8],
            height: space[8],
            borderRadius: radius.pill,
            backgroundColor: c().ink,
          }}
        />
      </If>
    </View>
  );
}

/**
 * Bringing an SSH host's connection up from a page that needs it (a host picked for a project,
 * for an agent). The connection is the host's own to keep; what is watched here is the one
 * started from this page, until it is up or has given up, which `onSettled` hears of.
 */
export function useHostConnect(onSettled?: (host: SshHostView) => void): {
  connect: (one: SshHostView) => Promise<void>;
  connecting: (one: SshHostView | undefined) => boolean;
} {
  const host = useHost();
  const keeps = useSshConnections();
  const sshHosts = useSshHosts();
  /** The SSH host whose connection was started here. */
  const watched = signal<string | undefined>(undefined);
  // A status that never moved from "disconnected" is one the host never took up: let it go.
  let sawItMove = false;
  effect(() => {
    const id = watched();
    if (!id) {
      return;
    }
    const one = sshHosts().find((entry) => entry.id === id);
    const status = one?.connection?.status;
    if (status === undefined || status === "disconnected") {
      if (sawItMove) {
        watched.set(undefined);
      }
      return;
    }
    sawItMove = true;
    // Dropped on the way: still the host's to bring back, and still watched here.
    if (status === "reconnecting") {
      return;
    }
    if (status === "connected") {
      // Up: what was started here is done, and the page hears of it (the row stops saying it is
      // being connected).
      watched.set(undefined);
      sawItMove = false;
      onSettled?.(one!);
      return;
    }
    if (status !== "connecting" && status !== "deploying") {
      watched.set(undefined);
      onSettled?.(one!);
    }
  });
  /** Connect `one`; how it goes is read off the host afterwards. */
  async function connect(one: SshHostView): Promise<void> {
    if (!keeps() || !host.can("sshHosts.connect")) {
      return;
    }
    sawItMove = false;
    const result = await host.action(() =>
      host.call("sshHosts", "connect", { hostId: one.id }),
    );
    if (result !== undefined) {
      watched.set(one.id);
    }
  }
  return {
    connect,
    /** Whether `one`'s connection is being brought up from here. */
    connecting: (one: SshHostView | undefined): boolean =>
      one !== undefined && watched() === one.id,
  };
}

/**
 * The hosts a project or an agent can go on (after orca's `Project host` list): this computer,
 * the machines, and the SSH hosts, each with the line under its name that says how it stands;
 * at the foot, a way to add an SSH host without leaving the page. Choosing a row is `onPick`;
 * an SSH host not up is chosen too, and its connection brought up on the spot, so the page
 * that asked for it draws how that goes.
 */
export function HostList(props: {
  /** Rows a finger presses are taller. */
  sheet: boolean;
  value: string | undefined;
  onPick: (machineId: string | undefined) => void;
  connect: ReturnType<typeof useHostConnect>;
  /** "Add remote host" was chosen; the row is drawn when the host adds SSH hosts. */
  onAddHost?: () => void;
}) {
  const host = useHost();
  const c = colors();
  const keeps = useSshConnections();
  const choices = useHostChoices();
  const thisComputer = (): HostChoice => choices()[0];
  function pick(one: HostChoice): void {
    if (one.closed !== undefined) {
      return;
    }
    props.onPick(one.machineId);
    // A host that keeps connections has to be up before a folder is asked of it.
    if (one.ssh && keeps() && !sshUp(one.ssh)) {
      void props.connect.connect(one.ssh);
    }
  }
  return (
    <>
      <Each of={choices()} key={(one) => one.machineId ?? "this"}>
        {(one) => (
          <HostRow
            choice={one()}
            chosen={isHostChoice(props.value, one(), thisComputer())}
            sheet={props.sheet}
            connecting={props.connect.connecting(one().ssh!)}
            onPick={() => pick(one())}
          />
        )}
      </Each>
      <If when={host.can("sshHosts.add")}>
        <View
          accessibilityElementsHidden
          style={{
            height: 1,
            marginVertical: space[4],
            backgroundColor: c().border,
          }}
        />
        <View
          role="button"
          accessibilityLabel={uiText("sshHostAddRemote")}
          onPress={props.onAddHost}
          hoverStyle={canHover ? { backgroundColor: c().selected } : undefined}
          focusVisibleStyle={focusRing(c(), "inset")}
          style={{
            ...row,
            alignItems: "flex-start",
            minHeight: props.sheet ? hostRowHeight.sheet : hostRowHeight.popup,
            paddingHorizontal: space[12],
            paddingVertical: space[8],
            gap: space[8],
            cursor: "pointer",
          }}
        >
          <View
            style={{
              width: icon.md,
              height: icon.md,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="plus" size={icon.sm} tone="muted" />
          </View>
          <View style={{ ...grow, gap: space[2] }}>
            <Label variant="small" lines={1}>
              {uiText("sshHostAddRemote")}
            </Label>
            {/* Two lines: the menu is narrow, and this says what the way is and what it gives. */}
            <Label variant="caption" tone="muted" lines={2}>
              {`${uiText("sshHostAddSsh")} · ${uiText("sshHostAddSshDetail")}`}
            </Label>
          </View>
          <View
            style={{
              width: icon.md,
              height: icon.md,
              alignItems: "center",
              justifyContent: "center",
              alignSelf: "center",
            }}
          >
            <Icon name="right" size={icon.sm} tone="muted" />
          </View>
        </View>
      </If>
    </>
  );
}

/** One host: its name, the line under it, a dot for how it stands, and Connect when it is not up. */
function HostRow(props: {
  choice: HostChoice;
  chosen: boolean;
  sheet: boolean;
  /** Its connection is being brought up from the page that lists it. */
  connecting: boolean;
  onPick: () => void;
}) {
  const c = colors();
  const closed = (): boolean => props.choice.closed !== undefined;
  /** Its connection is being brought up, by the host on its own or from the page that lists it. */
  const busy = (): boolean => props.choice.settling || props.connecting;
  /** Said to be so only once it has lasted a moment (DESIGN §12): until then the row is as it stood, and Connect beside it is not to be pressed. */
  const saying = shownWhile(busy);
  let stood = props.choice;
  effect(() => {
    if (!busy()) {
      stood = props.choice;
    }
  });
  const said = (): HostChoice => (busy() && !saying() ? stood : props.choice);
  /** An SSH host that is not up and not said to be being brought up: Connect beside it does what choosing it does. */
  const notUp = (): boolean => !said().up && !said().settling;
  return (
    <View
      role="menuitemradio"
      accessibilityLabel={props.choice.name}
      accessibilityState={{
        checked: props.chosen,
        disabled: closed(),
      }}
      onPress={closed() ? undefined : props.onPick}
      hoverStyle={closed() ? undefined : { backgroundColor: c().selected }}
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        ...row,
        alignItems: "flex-start",
        minHeight: props.sheet ? hostRowHeight.sheet : hostRowHeight.popup,
        paddingHorizontal: space[12],
        paddingVertical: space[8],
        gap: space[8],
        backgroundColor: props.chosen ? c().selected : undefined,
        cursor: closed() ? "default" : "pointer",
        opacity: closed() ? opacity.disabled : 1,
      }}
    >
      <Mark chosen={() => props.chosen} />
      <View
        style={{
          ...grow,
          gap: space[2],
          opacity: closed() ? opacity.disabled : 1,
        }}
      >
        <Label variant="small" lines={1} weight={weight.strong}>
          {props.choice.name}
        </Label>
        <View style={{ ...row, gap: space[4] }}>
          <If when={said().tone}>
            {(tone) => (
              <StatusDot
                color={c()[tone()]}
                size={space[4]}
                running={said().settling}
                failed={tone() === "red"}
              />
            )}
          </If>
          <Label variant="caption" tone="muted" lines={1}>
            {said().detail}
          </Label>
        </View>
      </View>
      <If when={said().settling}>
        <Button
          label={uiText("sshConnecting")}
          tone="plain"
          size={control.sm}
          busy
          style={{ alignSelf: "center" }}
          onPress={() => {}}
        />
      </If>
      <If when={notUp()}>
        <Button
          label={uiText("connect")}
          tone="plain"
          size={control.sm}
          style={{ alignSelf: "center" }}
          disabled={busy()}
          onPress={props.onPick}
        />
      </If>
    </View>
  );
}
