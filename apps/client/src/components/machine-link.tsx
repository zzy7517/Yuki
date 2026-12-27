import { Banner, Button, control } from "../ui";
import type { JSX } from "nsh";
import type { SshHostView } from "@yuki/client-contracts";

import { uiText } from "../i18n";
import { useHost } from "../services/host";
import { sshNeverUp, sshUp, useSshHosts } from "../services/ssh-hosts";

/** The link to an SSH machine, for what runs there: down, and getting back or not. */
interface MachineLink {
  host: SshHostView;
  /** The host is bringing the connection back by itself (its ladder of retries). */
  reconnecting: boolean;
}

/**
 * The link to `machineId` where it is not up: undefined for this computer, for a machine that is
 * not an SSH host's, and for one whose connection stands. What runs on that machine goes on
 * either way (a disconnect interrupts nothing); the page says so where it shows the work.
 */
export function machineLinkOf(
  hosts: readonly SshHostView[],
  machineId: string | null | undefined,
): MachineLink | undefined {
  const one =
    machineId !== undefined && machineId !== null && machineId !== ""
      ? hosts.find((host) => host.machineId === machineId)
      : undefined;
  if (!one || sshUp(one)) {
    return undefined;
  }
  // A first connection being tried again is not a link that dropped and is coming back: the way
  // to connect it is offered, as for one that is not connected.
  return {
    host: one,
    reconnecting: one.connection?.status === "reconnecting" && !sshNeverUp(one),
  };
}

/** What is said of the link, by what waits on it: a task's run under way, one that has not begun, or a conversation's agents. */
type MachineLinkWhat = "run" | "wait" | "talk" | "work" | "form";

/** What is said of the link, by what goes on there: a task's run, one waiting to begin, or a conversation's agents. */
function machineLinkText(link: MachineLink, what: MachineLinkWhat): string {
  const machine = link.host.name;
  if (what === "wait") {
    return link.reconnecting
      ? uiText("linkReconnectingWait", { machine })
      : uiText("linkDownWait", { machine });
  }
  if (what === "work") {
    return link.reconnecting
      ? uiText("linkReconnectingWork", { machine })
      : uiText("linkDownWork", { machine });
  }
  if (what === "form") {
    return link.reconnecting
      ? uiText("linkReconnectingForm", { machine })
      : uiText("linkDownForm", { machine });
  }
  if (link.reconnecting) {
    return what === "run"
      ? uiText("linkReconnectingRun", { machine })
      : uiText("linkReconnectingTalk", { machine });
  }
  return what === "run"
    ? uiText("linkDownRun", { machine })
    : uiText("linkDownTalk", { machine });
}

/**
 * The banner over work that goes on behind a link that is down: the machine is named, the work
 * is said to go on, and where the host is not bringing the link back itself there is the way to
 * connect it (the word ssh waits for is asked over the page, as from the host's row).
 */
export function MachineLinkNote(props: {
  link: MachineLink;
  what: MachineLinkWhat;
}): JSX.Element {
  const host = useHost();
  const link = (): MachineLink => props.link;
  return (
    <Banner
      tone="warning"
      text={machineLinkText(link(), props.what)}
      action={
        <If when={!link().reconnecting && host.can("sshHosts.connect")}>
          <Button
            label={uiText("connect")}
            tone="plain"
            size={control.sm}
            onPress={() =>
              void host.action(() =>
                host.call("sshHosts", "connect", { hostId: link().host.id }),
              )
            }
          />
        </If>
      }
    />
  );
}

/**
 * The way to a machine that refused something because it is not connected: the machine's host
 * connected from here, where the host keeps connections and brings one up when asked. Nothing
 * where the host is bringing the link back itself, or where it is not an SSH host's machine.
 */
export function ConnectMachineButton(props: {
  machineId: string | null | undefined;
  /** The failure it answered is put away, as connecting answers it. */
  onConnect?: () => void;
}): JSX.Element {
  const host = useHost();
  const sshHosts = useSshHosts();
  const link = (): MachineLink | undefined => {
    if (
      props.machineId === undefined ||
      props.machineId === null ||
      props.machineId === ""
    ) {
      return undefined;
    }
    const one = machineLinkOf(sshHosts(), props.machineId);
    return one && !one.reconnecting && host.can("sshHosts.connect")
      ? one
      : undefined;
  };
  return (
    <If when={link()}>
      {(one) => (
        <Button
          label={uiText("connect")}
          tone="plain"
          size={control.sm}
          onPress={() => {
            // Read before the failure is put away: that may take this button off the page.
            const hostId = one().host.id;
            props.onConnect?.();
            void host.action(() =>
              host.call("sshHosts", "connect", { hostId }),
            );
          }}
        />
      )}
    </If>
  );
}
