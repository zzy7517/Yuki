import {
  Field,
  FieldContent,
  FieldLabel,
  FieldDescription,
} from "shadcn-nsh/field";
import { Switch } from "shadcn-nsh/switch";
import { type JSX, type TextStyle, type ViewStyle, View } from "nsh";

import { colors, row, Screen, textFaces, textStyle } from "./theme";
import { border, control, space, weight } from "./tokens";
import { touchScreen } from "./pointer";
import { Card } from "./surface";
import { Selectable } from "./selectable";
import { Label } from "./text";

/** A setting's row off a phone: a 24px control with 8 over it and under. */
const settingRowHeight = 40;
/** A group's title off a phone: 24, as a list's section header; 28 on a phone, with its buttons. */
const groupTitleHeight = 24;

/**
 * A group's title in Settings: outside the group's card, above it, with what the group offers
 * at the title's right end.
 */
export function SettingTitle(props: {
  title: string;
  /** Let the title be selected and copied (e.g. a host address or app version). */
  selectableTitle?: boolean;
  /** What the group offers at its title's right end. */
  actions?: JSX.Element;
}): JSX.Element {
  const layout = Screen();
  return (
    <View
      style={{
        paddingHorizontal: space[16],
        paddingTop: space[8],
        paddingBottom: space[4],
      }}
    >
      <View
        style={{
          ...row,
          height: layout() === "phone" ? control.md : groupTitleHeight,
          gap: space[8],
        }}
      >
        <If
          when={props.selectableTitle}
          else={
            <Label
              variant="small"
              tone="mutedInk"
              weight={weight.medium}
              lines={1}
              style={{ flex: 1 }}
            >
              {props.title}
            </Label>
          }
        >
          <Selectable style={{ flex: 1, minWidth: 0 }}>
            <Label
              variant="small"
              tone="mutedInk"
              weight={weight.medium}
              lines={1}
            >
              {props.title}
            </Label>
          </Selectable>
        </If>
        <If when={props.actions}>
          <View style={{ ...row, gap: space[8] }}>{props.actions}</View>
        </If>
      </View>
    </View>
  );
}

/**
 * A group of settings as Settings draws them (`docs/DESIGN.md` §10): one card holding the
 * group's cells, a hairline between two of them and none under the last, and the group's title
 * (`SettingTitle`) outside the card, above it. A cell is a `SettingRow`, or anything else of the
 * group's (a list of entries, a row of previews) in a `SettingCell`. A cell that is not always
 * there may come and go: one that is not drawn takes its rule with it.
 */
export function SettingGroup(props: {
  title?: string;
  /** Let the title be selected and copied (e.g. a host address or app version). */
  selectableTitle?: boolean;
  /** What the group offers at its title's right end. */
  actions?: JSX.Element;
  style?: ViewStyle;
  /** The card's, for a test. */
  testID?: string;
  children?: JSX.Element;
}): JSX.Element {
  return (
    <>
      <If when={props.title}>
        {(title) => (
          <SettingTitle
            title={title()}
            selectableTitle={props.selectableTitle}
            actions={props.actions}
          />
        )}
      </If>
      <Card
        testID={props.testID}
        style={{
          marginHorizontal: space[16],
          marginBottom: space[12],
          overflow: "hidden",
          ...props.style,
        }}
      >
        {/* Every cell rules itself off from the one above it, the first one too: the cells start
            a hairline up, under the card's own top border, which is that rule, and the card clips
            what lies under its border. */}
        <View style={{ marginTop: -border.hair }}>{props.children}</View>
      </Card>
    </>
  );
}

/**
 * One cell of a settings card: what it holds, ruled off from the cell above it by a hairline.
 */
export function SettingCell(props: {
  style?: ViewStyle;
  testID?: string;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  return (
    <View
      testID={props.testID}
      style={{
        borderTopWidth: border.hair,
        borderColor: c().border,
        ...props.style,
      }}
    >
      {props.children}
    </View>
  );
}

/** Use for synchronous preferences. */
export function SettingSwitch(props: {
  name: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
}): JSX.Element {
  // Keep the switch's focus and accessibility bounds on the track. The
  // description may wrap or extend below the viewport while the track is visible.
  return (
    <SettingCell
      style={{
        minHeight: touchScreen ? control.touch : settingRowHeight,
        paddingHorizontal: space[16],
        paddingVertical: space[8],
        justifyContent: "center",
      }}
    >
      <Field
        orientation="horizontal"
        disabled={props.disabled}
        style={{ ...row, gap: space[16] }}
      >
        <FieldContent style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <FieldLabel>{props.name}</FieldLabel>
          <If when={props.hint}>
            {(hint) => <FieldDescription>{hint()}</FieldDescription>}
          </If>
        </FieldContent>
        <Switch
          accessibilityLabel={props.name}
          checked={props.checked}
          disabled={props.disabled}
          onCheckedChange={props.onChange}
        />
      </Field>
    </SettingCell>
  );
}

/**
 * One setting: its name, and where the name alone does not say it, one line under the name
 * (§13: what it is, its range, its conditions and what follows from it, never how it is stored
 * or how it works); its control at the row's end, or across the row under the name on a phone
 * where the control is wide (`wide`).
 */
export function SettingRow(props: {
  name: string;
  /** At most one line; none where the name is enough. */
  hint?: string;
  /** Said in the hint's place, in red, while what was entered is refused. */
  error?: string;
  /** The control is wide, a menu or a field: on a phone it stands across the row under the
   * name, where a finger gets its whole width. A switch stays at the row's end. */
  wide?: boolean;
  /** Let the row's text (name and hint) be selected and copied when it carries data like a commit or error. */
  selectable?: boolean;
  /** The cell's, for a test. */
  testID?: string;
  children: JSX.Element;
}): JSX.Element {
  const layout = Screen();
  const stacked = (): boolean => props.wide === true && layout() === "phone";
  const textContent = (): JSX.Element => (
    <>
      <Label weight={weight.medium}>{props.name}</Label>
      <If when={props.error}>
        {(error) => (
          <If
            when={props.selectable !== true}
            else={
              <Label variant="small" tone="red">
                {error()}
              </Label>
            }
          >
            <Selectable>
              <Label variant="small" tone="red">
                {error()}
              </Label>
            </Selectable>
          </If>
        )}
      </If>
      <If
        when={(props.error === undefined || props.error === "") && props.hint}
      >
        {(hint) => (
          <Label variant="small" tone="muted">
            {hint()}
          </Label>
        )}
      </If>
    </>
  );
  return (
    <SettingCell
      testID={props.testID}
      style={{
        ...(stacked()
          ? {
              flexDirection: "column",
              alignItems: "stretch",
              gap: space[8],
            }
          : { ...row, gap: space[16] }),
        paddingHorizontal: space[16],
        minHeight: stacked() ? control.touch : settingRowHeight,
        paddingVertical: space[8],
        flexShrink: 0,
      }}
    >
      <If
        when={props.selectable}
        else={
          <View
            style={
              stacked() ? undefined : { flex: 1, minWidth: 0, gap: space[2] }
            }
          >
            {textContent()}
          </View>
        }
      >
        <Selectable
          style={
            stacked() ? undefined : { flex: 1, minWidth: 0, gap: space[2] }
          }
        >
          {textContent()}
        </Selectable>
      </If>
      {props.children}
    </SettingCell>
  );
}

/** How wide a setting's choice is off a phone: as wide as its longest name, and no wider. */
export const settingChoiceWidth = 160;

/** The box a setting's wide control stands in (a `SettingRow wide`): `width` off a phone and
 * the row's full width on a phone, where a finger gets `control.lg`; 24 tall off a phone, as
 * the editor's selects. */
function settingControl(width: number | undefined): ViewStyle {
  const layout = Screen();
  return layout() === "phone"
    ? { width: "100%", height: control.lg }
    : { width: width ?? settingChoiceWidth, height: control.sm };
}

/** A menu's trigger at a setting's end (an `ActionMenu`'s `triggerStyle`). */
export function settingTriggerStyle(width?: number): ViewStyle {
  return {
    ...settingControl(width),
    paddingLeft: space[12],
    paddingRight: space[8],
  };
}

/** A typed value at a setting's end (a `Field`'s `style`), in the box a trigger stands in: the
 * trigger's text and its resting line, the line red while `invalid`. */
export function settingFieldStyle(width?: number, invalid = false): TextStyle {
  const c = colors();
  const type = textFaces();
  return {
    ...settingControl(width),
    ...textStyle(type("small")),
    paddingHorizontal: space[12],
    borderColor: invalid ? c().red : c().strong,
  };
}
