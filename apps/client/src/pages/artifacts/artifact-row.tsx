/**
 * Shared artifact list row rendered by both `ArtifactListPanel` and `ArtifactsPage`.
 */
import type { ArtifactSummary } from "@yuki/client-contracts";
import type { JSX } from "nsh";
import { View } from "nsh";
import { colors, focusRing, Icon, Label, row } from "../../components";
import { canHover } from "../../components/menu";
import { hoverFade } from "../../components/motion";
import { border, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { Badge } from "../../ui";

const defaultRowMinHeight = space[48];

export function ArtifactRow(props: {
  item: ArtifactSummary;
  first: boolean;
  selected: boolean;
  testID: string;
  meta: string;
  minHeight?: number;
  showPinnedBadge?: boolean;
  trailing?: JSX.Element;
  onPress: () => void;
}) {
  const c = colors();
  return (
    <View
      testID={props.testID}
      style={{
        ...row,
        alignItems: "center",
        gap: space[8],
        minHeight: props.minHeight ?? defaultRowMinHeight,
        paddingHorizontal: space[12],
        paddingVertical: space[8],
        borderTopWidth: props.first ? 0 : border.hair,
        borderColor: c().border,
        backgroundColor: props.selected ? c().selected : "transparent",
      }}
    >
      <View
        role="button"
        accessibilityLabel={`${props.item.title} ${uiText("artifactVersionTag", { version: props.item.currentVersion })}`}
        accessibilityState={{ selected: props.selected }}
        onPress={props.onPress}
        hoverStyle={
          canHover && !props.selected
            ? { backgroundColor: c().selectedSoft }
            : undefined
        }
        focusVisibleStyle={focusRing(c(), "inset")}
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          flex: 1,
          minWidth: 0,
          cursor: "pointer",
          ...hoverFade(),
        }}
      >
        <Icon
          name="artifact"
          size={icon.md}
          tone={props.selected ? "ink" : "muted"}
        />
        <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <View
            style={{
              ...row,
              alignItems: "center",
              gap: space[4],
              minWidth: 0,
            }}
          >
            <Label
              variant="small"
              weight={weight.medium}
              lines={1}
              style={{ flex: 1, minWidth: 0 }}
            >
              {props.item.title}
            </Label>
            <Badge
              size="caption"
              tone="neutral"
              label={uiText("artifactVersionTag", {
                version: props.item.currentVersion,
              })}
            />
            <If when={Boolean(props.showPinnedBadge && props.item.pinned)}>
              <Badge
                size="caption"
                tone="neutral"
                label={uiText("artifactPinned")}
              />
            </If>
          </View>
          <Label variant="caption" tone="muted" lines={1}>
            {props.meta}
          </Label>
        </View>
      </View>
      {props.trailing}
    </View>
  );
}
