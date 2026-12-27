import {
  ActionItem,
  ActionMenu,
  colors,
  grow,
  Label,
  row,
  CheckControl,
  StatusDot,
  control,
  icon,
  space,
  weight,
} from "../../../ui";
import type { SshHostView } from "@yuki/client-contracts";
import type { AgentForm } from "./form";
import { type JSX, View } from "nsh";

import { localizedText, uiText } from "../../../i18n";
import { sshStatus, sshUp, useSshHosts } from "../../../services/ssh-hosts";
import {
  MachineLinkNote,
  machineLinkOf,
} from "../../../components/machine-link";

import { EditorRow } from "./editor-row";

/** A machine to pick: its name and the line under it. */
const optionRow = 56;
/** A machine in the editor’s Runs on block. */
interface MachineRow {
  id: string;
  title: string;
  detail: string;
  online: boolean;
}

export function MachineField(props: { form: AgentForm }): JSX.Element {
  const { machineId, machines, creating, stacked, selectStyle, saved } =
    props.form;
  const c = colors();
  const sshHosts = useSshHosts();
  /** The SSH host a machine is, where it is one; what it says of its connection is the row's. */
  const hostOf = (id: string): SshHostView | undefined =>
    sshHosts().find((one) => one.machineId === id);
  const stateOf = (id: string): string => {
    const one = hostOf(id);
    if (!one) {
      return uiText("sshStatusDisconnected");
    }
    const { word, ready } = sshStatus(one, true);
    return ready
      ? `${word} - ${uiText("sshHostSsh")}`
      : (word ?? uiText("sshStatusDisconnected"));
  };
  /** The link to the machine chosen, where it is an SSH host's and down: said under the choice. */
  const link = () =>
    (machineId() ?? "") !== ""
      ? machineLinkOf(sshHosts(), machineId())
      : undefined;
  // The editor lists where the agent runs as rows (the design's Runs on block); the creator
  // keeps a select.
  if (!creating) {
    const items = (): MachineRow[] =>
      machines().map((item) => ({
        id: item.id,
        title:
          item.kind === "primary"
            ? localizedText(`${item.name} (primary)`, `${item.name}（主机）`)
            : item.name,
        // An SSH host's machine says how its connection stands, as the host's row does: connected
        // over ssh, or not connected, connecting, refused.
        detail:
          item.kind === "ssh"
            ? stateOf(item.id)
            : item.status === "online"
              ? localizedText("Online", "在线")
              : localizedText("Offline", "离线"),
        online:
          item.kind === "ssh"
            ? Boolean(hostOf(item.id) && sshUp(hostOf(item.id)!))
            : item.status === "online",
      }));
    const block = (rows: JSX.Element, note?: JSX.Element): JSX.Element => (
      <View role="radiogroup" accessibilityLabel={uiText("runsOn")}>
        <View
          style={{
            paddingHorizontal: space[16],
            height: control.touch,
            justifyContent: "center",
            borderBottomWidth: 1,
            borderColor: c().border,
          }}
        >
          <Label weight={weight.strong}>{uiText("runsOn")}</Label>
        </View>
        {rows}
        <If when={note}>
          {(text) => (
            <View
              style={{
                paddingHorizontal: space[16],
                paddingVertical: space[8],
                borderBottomWidth: 1,
                borderColor: c().border,
              }}
            >
              <Label variant="small" tone="muted">
                {text()}
              </Label>
            </View>
          )}
        </If>
      </View>
    );
    const rowOf = (item: MachineRow, change?: () => void): JSX.Element => (
      <CheckControl
        role="radio"
        label={item.title}
        checked={change ? machineId() === item.id : true}
        disabled={change === undefined}
        onChange={change ?? ((): void => {})}
        size={icon.md}
        style={{
          ...row,
          minHeight: optionRow,
          paddingHorizontal: space[24],
          gap: space[16],
          borderBottomWidth: 1,
          borderColor: c().border,
          ...(change ? { cursor: "pointer" } : {}),
        }}
      >
        <View style={{ ...grow, gap: space[2] }}>
          <Label weight={weight.regular} lines={1}>
            {item.title}
          </Label>
          <View style={{ ...row, gap: space[4] }}>
            <StatusDot color={item.online ? c().green : c().strong} />
            <Label variant="small" tone="muted">
              {item.detail}
            </Label>
          </View>
        </View>
      </CheckControl>
    );
    // A saved external agent that says no machine is not as the host makes them: it may be
    // pinned, to this computer, where the host counts it anyway.
    if (saved && (saved.machineId === null || saved.machineId === "")) {
      return block(
        <Each of={items()} key={(item) => item.id}>
          {(item) =>
            rowOf(item(), () => {
              machineId.set(item().id);
            })
          }
        </Each>,
      );
    }
    // An agent keeps the machine it was made on: its folder, its conversations and its sessions are
    // there, and the host refuses a change (`machine_fixed`). Where it runs is said, not chosen;
    // another machine means another agent.
    const kept = (): MachineRow | undefined =>
      items().find((item) => item.id === machineId()) ??
      ((machineId() ?? "") !== ""
        ? {
            id: machineId()!,
            title: localizedText("Unavailable machine", "机器不可用"),
            detail: localizedText("Not connected", "未连接"),
            online: false,
          }
        : undefined);
    return (
      <>
        {block(
          <If when={kept()}>{(item) => rowOf(item())}</If>,
          <Label variant="small" tone="muted">
            {uiText("machineFixedNote")}
          </Label>,
        )}
        {/* Its machine's link is down: the agent is whole, the machine is away; the way to it is here. */}
        <If when={link()}>
          {(one) => <MachineLinkNote link={one()} what="form" />}
        </If>
      </>
    );
  }
  return (
    <>
      <EditorRow label={uiText("runsOn")} stack={stacked()}>
        <ActionMenu
          label={uiText("runsOn")}
          disabled={props.form.busy()}
          value={
            machines().find((item) => item.id === machineId())?.name ??
            ((machineId() ?? "") !== ""
              ? localizedText("Unavailable machine", "机器不可用")
              : localizedText("Choose a machine", "选择机器"))
          }
          triggerStyle={selectStyle()}
        >
          <Each of={machines()} key={(item) => item.id}>
            {(item) => (
              <ActionItem
                label={item().name}
                // An SSH host's machine that is not up is a choice still, said as such (after orca).
                detail={
                  item().kind === "ssh" &&
                  !(hostOf(item().id) && sshUp(hostOf(item().id)!))
                    ? uiText("sshStatusDisconnected")
                    : undefined
                }
                checked={machineId() === item().id}
                onSelect={() => {
                  machineId.set(item().id);
                }}
              />
            )}
          </Each>
        </ActionMenu>
      </EditorRow>
      <If when={link()}>
        {(one) => <MachineLinkNote link={one()} what="form" />}
      </If>
    </>
  );
}
