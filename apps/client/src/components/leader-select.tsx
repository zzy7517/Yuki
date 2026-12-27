import {
  colors,
  focusRing,
  fontFamily,
  Fonts,
  row,
  Screen,
  textFaces,
  textStyle,
  Button,
  Icon,
  Label,
  avatar,
  control,
  icon,
  opacity,
  radius,
  shadow,
  space,
} from "../ui";
import type { AgentView, MachineView } from "@yuki/client-contracts";
import { mentionLabel } from "@yuki/client-contracts/composer-target";
import { type ViewStyle, View, type JSX } from "nsh";
import { type SelectItem, Select } from "nsh/base";

import { AgentFace } from "./agent-face";

import { uiText } from "../i18n";
import { useHost } from "../services/host";
import { canLead, leaderCandidates } from "../services/leader";

/** The picker's popup, wide enough for a disambiguated name. */
const popupWidth = 288;
const popupHeight = 312;
const searchHeight = 36;
/** A choice's row in a phone sheet. */
const sheetRowHeight = 52;
/** How much of the screen a phone's sheet may take. */
const sheetMaxHeight = "80%";

/**
 * Who a project's Leader is, chosen among the agents that run on the project's machine: a
 * dropdown (a sheet on a phone) with a search, each agent's face and name, and the chosen one
 * ticked. Where the machine has no agent, it says so and offers the agent creator
 * (`onCreateAgent`). `value` is an agent id; one that cannot run on the machine is not shown as
 * chosen (the host refuses it), so the field reads "No Leader yet" until another is picked.
 *
 * An agent that cannot be a Leader (the host's `canLead`: a Leader session cannot be opened on
 * its runtime) is still listed, after the others and dimmed, saying so: it cannot be picked.
 * Where the machine's agents are all like that, the list says that instead, and still offers
 * the agent creator.
 */
export function LeaderSelect(props: {
  value: string | undefined;
  /** The project's machine; this computer where left out. */
  machineId: string | undefined;
  onChange: (agentId: string) => void;
  triggerStyle?: ViewStyle;
  disabled?: boolean;
  /** Opens the agent creator on the machine, where there is nobody to choose from. */
  onCreateAgent?: () => void;
  /** The name it is announced by; "Leader" where left out. */
  accessibilityLabel?: string;
  /** The agents to list, where the caller already has them; else those on the machine. */
  candidates?: () => AgentView[];
}): JSX.Element {
  const c = colors();
  const type = textFaces();
  const fonts = Fonts();
  const layout = Screen();
  const host = useHost();
  const phone = (): boolean => layout() === "phone";
  const candidates =
    props.candidates ??
    ((): AgentView[] =>
      leaderCandidates(
        host.people(),
        props.machineId,
        host.list<MachineView>("machines").find((one) => one.kind === "primary")
          ?.id,
      ));
  const chosen = (): AgentView | undefined =>
    candidates().find((agent) => agent.id === props.value);
  /** The rows in the order drawn: those that can be a Leader by name, then the rest. */
  const rows = (): AgentView[] => {
    const all = candidates();
    return [
      ...all.filter((agent) => canLead(agent)),
      ...all.filter((agent) => !canLead(agent)),
    ];
  };
  /** The machine has agents, and not one of them can be a Leader. */
  const noneCanLead = (): boolean =>
    rows().length > 0 && !rows().some((agent) => canLead(agent));
  // Two agents of one name are told apart as `@` tells them: by the start of their id.
  const items = () =>
    noneCanLead()
      ? []
      : rows().map(
          (agent): SelectItem => ({
            value: agent.id,
            title: mentionLabel(agent, candidates()),
            disabled: !canLead(agent),
          }),
        );
  /**
   * What the empty list says: the machine's name, as a person knows it, for "no agent on it yet";
   * a project with no folder yet is on no machine, and says to link one.
   */
  const machine = (): string => {
    if (props.machineId === "") {
      return uiText("noFolderTitle");
    }
    return props.machineId !== undefined && props.machineId !== ""
      ? (host
          .list<MachineView>("machines")
          .find((one) => one.id === props.machineId)?.name ?? props.machineId)
      : uiText("sshHostThisComputer");
  };
  const item = (id: string, title: string): JSX.Element => {
    // Dimmed and saying so: the agent is on the machine, and is no Leader.
    const noLeader = !canLead(candidates().find((agent) => agent.id === id));
    return (
      <View
        style={{
          ...row,
          flex: 1,
          height: phone() ? sheetRowHeight : control.md,
          gap: phone() ? space[12] : space[8],
          paddingHorizontal: phone() ? space[16] : space[12],
          ...(phone() ? { borderTopWidth: 1, borderColor: c().border } : {}),
          backgroundColor: id === chosen()?.id ? c().selected : "transparent",
          opacity: noLeader ? opacity.disabled : undefined,
        }}
      >
        <AgentFace id={id} size={avatar.sm} />
        <Label
          variant="small"
          lines={1}
          tone={noLeader ? "muted" : "ink"}
          style={{ flex: 1 }}
        >
          {title}
        </Label>
        <If when={noLeader}>
          <Label
            variant="caption"
            lines={1}
            tone="muted"
            style={{ flexShrink: 0 }}
          >
            {uiText("leaderCantLead")}
          </Label>
        </If>
        <View style={{ width: space[12], height: space[12], flexShrink: 0 }}>
          <If when={id === chosen()?.id}>
            <Icon name="check" size={icon.sm} />
          </If>
        </View>
      </View>
    );
  };
  return (
    <Select
      accessibilityLabel={props.accessibilityLabel ?? uiText("leaderPick")}
      disabled={props.disabled}
      items={items()}
      value={chosen()?.id ?? null}
      searchable
      searchPlaceholder={uiText("leaderPickSearch")}
      searchAccessibilityLabel={uiText("leaderPickSearch")}
      cover={false}
      offset={2}
      backdropStyle={phone() ? { backgroundColor: c().sheetScrim } : undefined}
      popupStyle={
        phone()
          ? {
              width: "100%",
              borderWidth: 0,
              borderTopWidth: 1,
              borderColor: c().strong,
              backgroundColor: c().canvas,
              maxHeight: sheetMaxHeight,
            }
          : {
              minWidth: popupWidth,
              borderWidth: 1,
              borderColor: c().strong,
              borderRadius: radius.lg,
              overflow: "hidden",
              backgroundColor: c().canvas,
              boxShadow: shadow().popover,
              maxHeight: popupHeight,
            }
      }
      searchStyle={{
        color: c().ink,
        placeholderColor: c().muted,
        fontFamily: fontFamily(fonts().interface),
        ...textStyle(type("small")),
        paddingHorizontal: phone() ? space[16] : space[12],
        height: phone() ? control.touch : searchHeight,
        backgroundColor: "transparent",
        borderBottomWidth: 1,
        borderColor: c().border,
      }}
      itemStyle={{
        minHeight: phone() ? sheetRowHeight : control.md,
        paddingHorizontal: 0,
        color: c().ink,
        fontFamily: fontFamily(fonts().interface),
        fontSize: type("small").size,
      }}
      empty={
        <View
          style={{
            alignItems: "center",
            gap: space[8],
            paddingVertical: space[16],
            paddingHorizontal: space[12],
          }}
        >
          <Label variant="small" tone="muted">
            {props.machineId === ""
              ? machine()
              : noneCanLead()
                ? uiText("leaderNoneCapable", { machine: machine() })
                : uiText("leaderNoneOnMachine", { machine: machine() })}
          </Label>
          <If when={props.onCreateAgent}>
            <Button
              label={uiText("leaderNewAgent")}
              icon="plus"
              tone="primary"
              size={phone() ? control.touch : control.md}
              onPress={() => props.onCreateAgent?.()}
            />
          </If>
        </View>
      }
      renderItem={(entry) => item(entry.value, entry.title)}
      trigger={
        <View
          hoverStyle={{ borderColor: c().strong }}
          focusVisibleStyle={focusRing(c())}
          style={{
            ...row,
            height: control.md,
            gap: space[8],
            paddingHorizontal: space[8],
            borderWidth: 1,
            borderColor: c().border,
            borderRadius: radius.md,
            backgroundColor: c().input,
            cursor: props.disabled === true ? "default" : "pointer",
            opacity: props.disabled === true ? opacity.disabled : undefined,
            ...props.triggerStyle,
          }}
        >
          <If when={chosen()}>
            {(agent) => <AgentFace id={agent().id} size={avatar.sm} />}
          </If>
          <Label
            variant="small"
            lines={1}
            tone={chosen() ? "ink" : "muted"}
            style={{ flex: 1 }}
          >
            {(chosen() && mentionLabel(chosen()!, candidates())) ??
              uiText("leaderUnset")}
          </Label>
          <Icon name="down" size={icon.sm} tone="muted" />
        </View>
      }
      onChange={({ value }) => {
        if (value !== null && value !== "") {
          props.onChange(value);
        }
      }}
    />
  );
}
