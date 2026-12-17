import type { Layout } from "../components";
import type { IconName } from "../components/icons";
import type { Page } from "../navigation/routes";
import { View } from "nsh";
import { colors, grow, Header, Icon, Label, row } from "../components";
import { icon, space } from "../components/tokens";
import { useText } from "../i18n";
import { useFeatures } from "../services/features";

const rowHeight = 56;

export function More(props: {
  layout: Layout;
  onNavigate: (page: Page) => void;
  onSettings: () => void;
}) {
  const text = useText();
  const features = useFeatures();
  const c = colors();
  // Plugins and open PRs are listed where the host has them.
  return (
    <View style={{ ...grow, backgroundColor: c().canvas }}>
      <Header title={text("more")} layout={props.layout} />
      <If when={features.pullRequests()}>
        <MoreRow
          title={text("pr")}
          icon="gitBranch"
          onPress={() => props.onNavigate("pr")}
        />
      </If>
      <MoreRow
        title={text("settings")}
        icon="settings"
        onPress={props.onSettings}
      />
    </View>
  );
}
function MoreRow(props: {
  title: string;
  icon: IconName;
  onPress: () => void;
}) {
  const c = colors();
  return (
    <View
      role="button"
      accessibilityLabel={props.title}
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
        }}
      >
        <Icon name={props.icon} size={icon.md} />
      </View>
      <Label style={{ flex: 1 }}>{props.title}</Label>
      <Icon name="right" size={icon.md} />
    </View>
  );
}
