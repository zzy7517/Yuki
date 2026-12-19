import type { PaletteId } from "../../components/palettes";
import { computed, View } from "nsh";
import { palette, row } from "../../components/theme";
import { border, control, icon, space, weight } from "../../components/tokens";
import {
  captionButton,
  captionStyle,
  classic,
  classicEdge,
  corner,
  inputFace,
  windowEdge,
} from "../../components/window-style";
import { useText } from "../../i18n";
import { Button, Card, Icon, Label } from "../../ui";

const previewHeight = 104;
const tileWidth = "33.333%";
const phoneTileWidth = "50%";
const sidebarWidth = "28%";
const headingWidth = "48%";
const groupWidth = "64%";
const bubbleWidth = "56%";
const replyWidths = ["90%", "68%"] as const;

/** Draw with the candidate's colors and edges, not those of the selected theme. */
function ThemeWindow(props: { id: PaletteId; mode: "light" | "dark" }) {
  const c = computed(() => palette(props.mode, props.id));
  const small = (): 0 | 4 | 6 | 8 | 12 | 999 => corner(props.id, "sm");
  return (
    <View
      testID="theme-preview"
      accessibilityElementsHidden
      style={{
        height: previewHeight,
        overflow: "hidden",
        backgroundColor: c().canvas,
        borderRadius: small(),
        borderWidth: border.hair,
        borderColor: c().border,
        ...windowEdge(props.id, c()),
      }}
    >
      <View
        style={{
          ...row,
          ...captionStyle(props.id, c()),
          height: space[12],
          justifyContent: "flex-end",
          paddingRight: space[2],
          gap: space[1],
        }}
      >
        <If when={classic(props.id)}>
          <Each of={["minimize", "maximize", "close"]}>
            {(action) => (
              <View
                style={{
                  ...captionButton(props.id, action() === "close"),
                  width: space[8],
                  height: space[8],
                  borderRadius: props.id === "xp" ? space[1] : 0,
                }}
              />
            )}
          </Each>
        </If>
      </View>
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
              borderRadius: small(),
            }}
          />
          <View
            style={{
              height: space[12],
              justifyContent: "center",
              ...(classic(props.id)
                ? {
                    ...classicEdge(true),
                    marginHorizontal: space[4],
                    backgroundColor: c().input,
                  }
                : {
                    borderLeftWidth: border.thick,
                    borderLeftColor: c().brand,
                    backgroundColor: c().selected,
                  }),
            }}
          >
            <View
              style={{
                marginHorizontal: space[4],
                height: space[4],
                backgroundColor: c().ink,
                borderRadius: small(),
              }}
            />
          </View>
          <View
            style={{
              width: groupWidth,
              marginLeft: space[4],
              height: space[4],
              backgroundColor: c().strong,
              borderRadius: small(),
            }}
          />
          <If when={classic(props.id)}>
            <View style={{ flex: 1 }} />
            <View
              style={{
                ...classicEdge(true),
                height: space[8],
                marginHorizontal: space[4],
              }}
            />
          </If>
        </View>
        <View style={{ flex: 1, padding: space[8], gap: space[4] }}>
          <View
            style={{
              alignSelf: "flex-end",
              width: bubbleWidth,
              height: space[12],
              marginBottom: space[4],
              backgroundColor: classic(props.id) ? c().input : c().selected,
              ...(classic(props.id)
                ? { borderWidth: border.hair, ...inputFace(props.id, c()) }
                : {}),
              borderRadius: small(),
            }}
          />
          <Each of={replyWidths}>
            {(width) => (
              <View
                style={{
                  width: width(),
                  height: space[4],
                  borderRadius: small(),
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
                bottom: classic(props.id) ? space[8] : 0,
                borderWidth: border.hair,
                borderRadius: small(),
                borderColor: c().strong,
                backgroundColor: c().input,
                ...inputFace(props.id, c()),
              }}
            />
            <View
              style={{
                width: space[12],
                height: classic(props.id) ? space[4] : space[8],
                marginBottom: classic(props.id) ? 0 : space[4],
                marginRight: classic(props.id) ? 0 : space[4],
                borderRadius: small(),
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
}) {
  const text = useText();
  return (
    <View
      style={{
        width: props.phone ? phoneTileWidth : tileWidth,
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
