import type { AgentView, MachineView } from "@eta/client-contracts";
import { mentionLabel } from "@eta/client-contracts/composer-target";
import type { ViewStyle } from "nsh";
import type { SelectItem } from "nsh/base";
import { Select } from "nsh/base";
import { View } from "nsh";
import { inputFace, corner, Skin } from "./window-style";
import { AgentFace } from "./agent-face";
import {
  colors,
  focusRing,
  fontFamily,
  Fonts,
  row,
  Screen,
  textFaces,
  textStyle,
} from "./theme";
import { Button } from "../ui/button";
import { Icon, Label } from "./text";
import { avatar, control, icon, opacity, shadow, space } from "./tokens";
import { uiText } from "../i18n";
import { useHost } from "../services/host";
import { leaderCandidates } from "../services/leader";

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
}) {
  const c = colors();
  const skin = Skin();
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
    candidates().find((agent): boolean => agent.id === props.value);
  // Two agents of one name are told apart as `@` tells them: by the start of their id.
  const items = (): SelectItem[] =>
    candidates().map(
      (agent): SelectItem => ({
        value: agent.id,
        title: mentionLabel(agent, candidates()),
      }),
    );
  /**
   * What the empty list says: the machine's name, as a person knows it, for "no agent on it yet";
   * a project with no folder yet is on no machine, and says to link one.
   */
  const machine = (): string =>
    props.machineId === ""
      ? uiText("noFolderTitle")
      : props.machineId
        ? (host
            .list<MachineView>("machines")
            .find((one) => one.id === props.machineId)?.name ?? props.machineId)
        : uiText("sshHostThisComputer");
  const item = (id: string, title: string) => (
    <View
      style={{
        ...row,
        flex: 1,
        height: phone() ? sheetRowHeight : control.md,
        gap: phone() ? space[12] : space[8],
        paddingHorizontal: phone() ? space[16] : space[12],
        ...(phone() ? { borderTopWidth: 1, borderColor: c().border } : {}),
        backgroundColor: id === chosen()?.id ? c().selected : "transparent",
      }}
    >
      <AgentFace id={id} size={avatar.sm} />
      <Label variant="small" lines={1} tone="ink" style={{ flex: 1 }}>
        {title}
      </Label>
      <View style={{ width: space[12], height: space[12], flexShrink: 0 }}>
        <If when={id === chosen()?.id}>
          <Icon name="check" size={icon.sm} />
        </If>
      </View>
    </View>
  );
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
              borderRadius: corner(skin(), "lg"),
              overflow: "hidden",
              backgroundColor: c().canvas,
              boxShadow: skin() === "win98" ? undefined : shadow().popover,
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
            borderRadius: corner(skin(), "md"),
            backgroundColor: c().input,
            ...inputFace(skin(), c()),
            cursor: props.disabled ? "default" : "pointer",
            opacity: props.disabled ? opacity.disabled : undefined,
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
        if (value) {
          props.onChange(value);
        }
      }}
    />
  );
}
