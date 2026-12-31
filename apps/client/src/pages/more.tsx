import {
  type Layout,
  colors,
  grow,
  PageHeader,
  Icon,
  Label,
  row,
  icon,
  space,
} from "../ui";

import type { IconName } from "../ui/icons";
import { View, type JSX } from "nsh";

import { uiText, useText } from "../i18n";
import { CornerMark } from "../components/corner-mark";
import { useFeatures } from "../services/features";
import { useHost } from "../services/host";

const rowHeight = 56;

export function More(props: {
  layout: Layout;
  phoneStatus?: () => JSX.Element;
  onSettings: () => void;
  onSchedules?: () => void;
  onArtifacts?: () => void;
}): JSX.Element {
  const text = useText();
  const c = colors();
  const host = useHost();
  const features = useFeatures();
  /** An update to bring, as the last check said: the mark on the way to Settings. */
  const updateWaiting = (): boolean => host.upgradeCheck()?.available === true;
  return (
    <View style={{ ...grow, backgroundColor: c().canvas }}>
      <PageHeader
        title={text("more")}
        above={() => false}
        style={{
          height: space[48],
          paddingHorizontal: space[16],
          backgroundColor: c().canvas,
          borderBottomWidth: 1,
          borderColor: c().border,
        }}
      />
      {props.phoneStatus?.()}
      <If when={features.artifacts() && props.onArtifacts !== undefined}>
        <MoreRow
          title={text("artifacts")}
          icon="artifact"
          onPress={() => props.onArtifacts?.()}
        />
      </If>
      <If when={features.schedules() && props.onSchedules !== undefined}>
        <MoreRow
          title={text("schedules")}
          icon="routines"
          onPress={() => props.onSchedules?.()}
        />
      </If>
      <MoreRow
        title={text("settings")}
        icon="settings"
        dot={updateWaiting()}
        onPress={props.onSettings}
      />
    </View>
  );
}
function MoreRow(props: {
  title: string;
  icon: IconName;
  /** Something waits behind this row (an update to bring): a mark on the icon, named for a reader. */
  dot?: boolean;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  return (
    <View
      role="button"
      accessibilityLabel={
        props.dot === true
          ? `${props.title}, ${uiText("updateAvailable")}`
          : props.title
      }
      onPress={props.onPress}
      hoverStyle={{ backgroundColor: c().selected }}
      activeStyle={{ backgroundColor: c().selected }}
      style={{
        ...row,
        height: rowHeight,
        paddingLeft: space[16],
        paddingRight: space[12],
        gap: space[12],
        borderBottomWidth: 1,
        borderColor: c().border,
        cursor: "pointer",
      }}
    >
      <View
        style={{
          width: space[20],
          height: space[20],
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
          position: "relative",
        }}
      >
        <Icon name={props.icon} size={icon.md} />
        <If when={props.dot}>
          <CornerMark color={c().warning} testID="more-settings-dot" />
        </If>
      </View>
      <Label style={{ flex: 1 }}>{props.title}</Label>
      <Icon name="right" size={icon.md} />
    </View>
  );
}
