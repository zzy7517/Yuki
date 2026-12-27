import { View, type JSX } from "nsh";
import { AgentFace } from "../../components/agent-face";
import { canHover } from "../../ui/pointer";
import { uiText } from "../../i18n";
import { useAgentRow, type AgentRowInput } from "./agents/row-model";
import {
  settingTriggerStyle,
  ActionItem,
  Button,
  colors,
  focusRing,
  Icon,
  Label,
  row,
  hoverFade,
  StatusDot,
  avatar,
  control,
  icon,
  space,
  weight,
} from "../../ui";
import { ModelSelect } from "../../components/host-model-picker";
import { EntityRow, leadingBoxWidth, StatusLine } from "./section";

/** The model menu's width on an agent's row: as wide as a model's name, and no wider. */
const rowModelWidth = 160;

/**
 * One agent in Settings' list. Where the host says what models the agent's runtime can run, the
 * row offers them: a model menu at the row's end (across the row under the name on a phone),
 * the agent's state as a dot beside it, and the way into the editor, where the rest is set,
 * as a pencil beside the menu and as the row itself. A runtime whose model is typed in the
 * editor keeps the row it had: its name, its state and a menu with the way in.
 */
export function AgentSetting(
  props: AgentRowInput & {
    /** Whether this row sits inside a `SettingGroup` card (so its bottom rule is omitted). */
    grouped?: boolean;
    /** The avatar's side: the tablet draws it at 28, the dialog at 24. */
    avatar?: number;
    onPress: () => void;
  },
): JSX.Element {
  const c = colors();
  const { chosen, saving, choose, items, hasModels, menuLabel, meta } =
    useAgentRow(props);
  const status = (): { label: string; color: string; running: boolean } => ({
    label:
      props.agent.status === "idle"
        ? uiText("idle")
        : props.agent.status === "working"
          ? uiText("working2")
          : uiText("waitingForInput"),
    color: props.agent.status === "working" ? c().blue : c().faint,
    running: props.agent.status === "working",
  });
  const metaLine = (): JSX.Element => (
    <Label variant="small" tone="muted" lines={1}>
      {meta()}
    </Label>
  );
  /** The row as it was, for an agent whose model is chosen in the editor. */
  const rowAsItWas = (): JSX.Element => (
    <EntityRow
      grouped={props.grouped}
      title={props.agent.name}
      leading={
        <AgentFace id={props.agent.id} size={props.avatar ?? avatar.md} />
      }
      leadingSize={props.phone === true ? leadingBoxWidth : props.avatar}
      stacked={props.phone}
      caret={props.phone}
      meta={metaLine()}
      status={status()}
      menuLabel={menuLabel()}
      menu={
        <ActionItem label={uiText("settingsEdit")} onSelect={props.onPress} />
      }
      onPress={props.onPress}
    />
  );
  const side = props.avatar ?? avatar.md;
  /** The row with its model menu. */
  const rowWithMenu = (): JSX.Element => (
    <View
      style={{
        flexShrink: 0,
        borderBottomWidth: props.grouped === true ? 0 : 1,
        borderColor: c().border,
      }}
    >
      {/* The row's pressable part is the name and what is under it; the controls sit beside it,
          over the row's right padding, so a press on the model menu does not open the editor. */}
      <View
        role="button"
        accessibilityLabel={`${props.agent.name}, ${status().label}`}
        onPress={props.onPress}
        hoverStyle={
          canHover ? { backgroundColor: c().selectedSoft } : undefined
        }
        focusVisibleStyle={focusRing(c(), "inset")}
        style={{
          ...row,
          alignItems: "flex-start",
          minHeight:
            props.phone === true
              ? control.touch
              : space[8] + control.sm + space[8],
          gap: space[8],
          paddingLeft: space[16],
          paddingRight:
            props.phone === true
              ? space[16]
              : space[16] + rowModelWidth + space[8] + control.sm + space[8],
          paddingVertical: space[8],
          cursor: "pointer",
          ...hoverFade(),
        }}
      >
        <View
          style={{
            width: props.phone === true ? leadingBoxWidth : side,
            height: props.phone === true ? leadingBoxWidth : side,
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <AgentFace id={props.agent.id} size={side} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <Label weight={weight.regular}>{props.agent.name}</Label>
          <If when={props.phone}>
            <StatusLine status={status()} />
          </If>
          {metaLine()}
        </View>
        <If when={props.phone}>
          <Icon name="right" size={icon.md} tone="mutedInk" />
        </If>
      </View>
      <If
        when={props.phone}
        else={
          <View
            style={{
              position: "absolute",
              top: space[8],
              right: space[16],
              height: control.sm,
              ...row,
              gap: space[8],
            }}
          >
            <StatusDot color={status().color} />
            <ModelSelect
              value={chosen() ?? props.agent.model ?? ""}
              items={items()}
              placeholder={uiText("runtimeDefault")}
              disabled={saving()}
              onChange={(next) => void choose(next)}
              triggerStyle={settingTriggerStyle(rowModelWidth)}
            />
            <Button
              label={uiText("agentEdit")}
              icon="pencil"
              iconOnly
              tone="ghost"
              size={control.sm}
              tooltip={uiText("agentEdit")}
              onPress={props.onPress}
            />
          </View>
        }
      >
        <View style={{ paddingHorizontal: space[16], paddingBottom: space[8] }}>
          <ModelSelect
            value={chosen() ?? props.agent.model ?? ""}
            items={items()}
            placeholder={uiText("runtimeDefault")}
            disabled={saving()}
            onChange={(next) => void choose(next)}
            triggerStyle={settingTriggerStyle()}
          />
        </View>
      </If>
    </View>
  );
  // Which row it is follows what the host has said: a runtime's models may arrive after the list.
  return (
    <>
      <If when={!hasModels()}>{rowAsItWas()}</If>
      <If when={hasModels()}>{rowWithMenu()}</If>
    </>
  );
}
