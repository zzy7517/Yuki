import { captionStyle } from "../../ui/window-caption";
import type { PaletteId } from "../../components/palettes";
import { computed, View, type JSX } from "nsh";
import { palette } from "../../components/theme";

import { useText } from "../../i18n";
import {
  Button,
  Card,
  Icon,
  Label,
  row,
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../ui";

const minTileWidth = 168;
const maxTileWidth = 224;
const tileWidth = "33.333%";
const phoneTileWidth = "50%";
const sidebarWidth = "28%";
const headingWidth = "48%";
const groupWidth = "64%";
const bubbleWidth = "56%";
const replyWidths = ["90%", "68%"] as const;

/** Draw with the candidate's colors and edges, not those of the selected theme. */
function ThemeWindow(props: {
  id: PaletteId;
  mode: "light" | "dark";
}): JSX.Element {
  const c = computed(() => palette(props.mode, props.id));
  return (
    <View
      testID="theme-preview"
      accessibilityElementsHidden
      style={{
        width: "100%",
        aspectRatio: "16 / 10",
        overflow: "hidden",
        backgroundColor: c().canvas,
        borderRadius: radius.sm,
        borderWidth: border.hair,
        borderColor: c().border,
      }}
    >
      <View
        style={{
          ...captionStyle(c()),
          height: space[12],
        }}
      />
      <View style={{ flex: 1, flexDirection: "row" }}>
        <View
          style={{
            width: sidebarWidth,
            paddingVertical: space[8],
            gap: space[8],
            backgroundColor: c().surface,
            borderRightWidth: border.hair,
            borderColor: c().border,
          }}
        >
          <View
            style={{
              width: headingWidth,
              marginLeft: space[4],
              height: space[4],
              backgroundColor: c().muted,
              borderRadius: radius.sm,
            }}
          />
          <View
            style={{
              height: space[12],
              justifyContent: "center",
              borderLeftWidth: border.thick,
              borderLeftColor: c().brand,
              backgroundColor: c().selected,
            }}
          >
            <View
              style={{
                marginHorizontal: space[4],
                height: space[4],
                backgroundColor: c().ink,
                borderRadius: radius.sm,
              }}
            />
          </View>
          <View
            style={{
              width: groupWidth,
              marginLeft: space[4],
              height: space[4],
              backgroundColor: c().strong,
              borderRadius: radius.sm,
            }}
          />
        </View>
        <View style={{ flex: 1, padding: space[8], gap: space[4] }}>
          <View
            style={{
              alignSelf: "flex-end",
              width: bubbleWidth,
              height: space[12],
              marginBottom: space[4],
              backgroundColor: c().selected,
              borderRadius: radius.sm,
            }}
          />
          <Each of={replyWidths}>
            {(width) => (
              <View
                style={{
                  width: width(),
                  height: space[4],
                  borderRadius: radius.sm,
                  backgroundColor: c().muted,
                }}
              />
            )}
          </Each>
          <View style={{ flex: 1 }} />
          <View
            style={{
              height: space[16],
              alignItems: "flex-end",
              justifyContent: "flex-end",
            }}
          >
            <View
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                borderWidth: border.hair,
                borderRadius: radius.sm,
                borderColor: c().strong,
                backgroundColor: c().input,
              }}
            />
            <View
              style={{
                width: space[12],
                height: space[8],
                marginBottom: space[4],
                marginRight: space[4],
                borderRadius: radius.sm,
                backgroundColor: c().brand,
              }}
            />
          </View>
        </View>
      </View>
    </View>
  );
}

export function ThemeTile(props: {
  id: PaletteId;
  mode: "light" | "dark";
  label: string;
  selected: boolean;
  phone: boolean;
  note?: string;
  onPress: () => void;
  onRemove?: () => void;
}): JSX.Element {
  const text = useText();
  return (
    <View
      style={{
        width: props.phone ? phoneTileWidth : tileWidth,
        minWidth: props.phone ? undefined : minTileWidth,
        maxWidth: maxTileWidth,
        padding: space[4],
      }}
    >
      <Card
        padding={space[4]}
        gap={space[4]}
        selected={props.selected}
        accessibilityLabel={props.label}
        onPress={props.onPress}
      >
        <ThemeWindow id={props.id} mode={props.mode} />
        <View
          style={{
            ...row,
            paddingHorizontal: space[4],
            minHeight: control.sm,
            gap: space[4],
          }}
        >
          <Label
            variant="small"
            lines={1}
            style={{ flex: 1 }}
            weight={props.selected ? weight.strong : weight.regular}
          >
            {props.label}
          </Label>
          <If when={props.selected}>
            <Icon name="check" size={icon.md} />
          </If>
          <If when={props.onRemove}>
            {(remove) => (
              <Button
                label={text("themeRemove")}
                icon="close"
                iconOnly
                tone="ghost"
                size={control.sm}
                iconSize={icon.sm}
                labelTone="muted"
                onPress={remove()}
              />
            )}
          </If>
        </View>
        <If when={props.note}>
          {(note) => (
            <Label
              variant="caption"
              tone="muted"
              lines={1}
              style={{ paddingHorizontal: space[4] }}
            >
              {note()}
            </Label>
          )}
        </If>
      </Card>
    </View>
  );
}
