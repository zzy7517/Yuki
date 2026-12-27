import type { MachineView, SshHostView } from "@yuki/client-contracts";
import { localizedText, uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import {
  sshProgramDetail,
  sshStatus,
  useSshConnections,
  useSshHosts,
  type SshTone,
} from "../../services/ssh-hosts";

/**
 * A machine a project can be put on, as a host picker lists it (after orca's `Project host`
 * list): this computer first, then its machines, then the SSH hosts, each with the line under
 * its name that says how it stands.
 */
export interface HostChoice {
  /** What names the machine to places, projects and agents: the primary's id for this computer. */
  machineId: string | undefined;
  name: string;
  /** How it stands, and what it is (`studio - Local`, `Connected - SSH`). */
  detail: string;
  tone: SshTone | undefined;
  /** Why it cannot be picked: a machine that is offline. */
  closed: "offline" | undefined;
  /** A folder can be asked of it now: it is up, or reached whenever it is asked. */
  up: boolean;
  /** Its connection is being brought up (signing in, deploying, or trying again after it dropped). */
  settling: boolean;
  /** The SSH host it is, when it is one. */
  ssh: SshHostView | undefined;
}

/** Whether `value` names `choice`: this computer is named by the primary's id, or by nothing yet. */
export const isHostChoice = (
  value: string | undefined,
  choice: HostChoice,
  thisComputer: HostChoice,
): boolean =>
  value === choice.machineId ||
  (choice === thisComputer &&
    (value === undefined || value === thisComputer.machineId));

export function useHostChoices(): () => HostChoice[] {
  const host = useHost();
  const keeps = useSshConnections();
  const sshHosts = useSshHosts();
  follow(() => "machines");
  return () => {
    // An SSH host is a machine of its own kind to the host; a picker lists it by its connection.
    const machines = host
      .list<MachineView>("machines")
      .filter((one) => one.kind !== "ssh" && one.status !== "pending");
    const primary = machines.find((one) => one.kind === "primary");
    const local = uiText("sshHostLocal");
    return [
      {
        machineId: primary?.id,
        name: uiText("sshHostThisComputer"),
        detail: primary ? `${primary.name} - ${local}` : local,
        tone: undefined,
        closed: undefined,
        up: true,
        settling: false,
        ssh: undefined,
      },
      ...machines
        .filter((one) => one.kind !== "primary")
        .map((one): HostChoice => {
          const online = one.status === "online";
          return {
            machineId: one.id,
            name: one.name,
            detail: online
              ? localizedText("Online", "在线")
              : localizedText("Offline", "离线"),
            tone: online ? "green" : undefined,
            closed: online ? undefined : "offline",
            up: online,
            settling: false,
            ssh: undefined,
          };
        }),
      ...sshHosts().map((one): HostChoice => {
        const status = sshStatus(one, keeps());
        return {
          machineId: one.machineId,
          name: one.name,
          // A connected host whose remote program is not running, or waits to be swapped, says so instead.
          detail:
            sshProgramDetail(one) ??
            `${status.word ?? uiText("sshStatusDisconnected")} - ${uiText("sshHostSsh")}`,
          tone: status.tone,
          closed: undefined,
          up: status.ready,
          settling: status.verb === "connecting",
          ssh: one,
        };
      }),
    ];
  };
}
