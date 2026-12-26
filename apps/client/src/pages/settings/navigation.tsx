import { computed, View } from "nsh";
import {
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  Screen,
  SmoothScroll,
} from "../../components";
import { hoverFade } from "../../components/motion";
import { StatusDot } from "../../components/status-dot";
import { icon, radius, space, weight } from "../../components/tokens";
import { useHost } from "../../services/host";
import { uiText, useText } from "../../i18n";
import {
  sectionDescriptor,
  type SettingsSection,
  type useSettingsOverview,
} from "./overview";

export function settingsGroup(name: SettingsSection) {
  return uiText(sectionDescriptor(name).group);
}

export function useSectionTitle() {
  const host = useHost();
  const text = useText();
  return (name: SettingsSection) =>
    name === "Agents" && host.can("agents.resolveRuntime")
      ? uiText("leader")
      : text(sectionDescriptor(name).title);
}

export const settingsNavWidth = 220;
const tabletNavWidth = 192;
const navRow = 32;
const phoneNavRow = 48;
export function SettingsNavigation(props: {
  current?: SettingsSection;
  phone: boolean;
  available: ReturnType<typeof useSettingsOverview>["available"];
  summary: ReturnType<typeof useSettingsOverview>["summary"];
  onSelect: (section: SettingsSection) => void;
}) {
  const c = colors();
  const layout = Screen();
  const sectionTitle = useSectionTitle();
  const groups = computed(() => {
    const items = props.available();
    return [...new Set(items.map((item) => item.group))].map((group) => ({
      group,
      entries: items.filter((item) => item.group === group),
    }));
  });
  // The design writes warnings in the warning ink and errors in muted ink
  // next to a red square: red is only for the mark.
  const summaryTone = (section: SettingsSection) => {
    const tone = props.summary(section).tone;
    return tone === "red" ? "mutedInk" : (tone ?? "muted");
  };
  // Beside a section on a computer it is the page's column in the page's sizes (regular: a 16
  // icon, body text); on a phone it is the page.
  return (
    <SmoothScroll
      style={
        props.phone
          ? grow
          : {
              width: layout() === "tablet" ? tabletNavWidth : settingsNavWidth,
              backgroundColor: c().surface,
              flexShrink: 0,
              borderRightWidth: 1,
              borderColor: c().border,
            }
      }
      scrollbar={false}
    >
      <View
        style={{
          paddingHorizontal: props.phone ? 0 : space[8],
          paddingTop: props.phone ? 0 : space[8],
          paddingBottom: props.phone ? space[24] : space[24],
          gap: props.phone ? 0 : space[2],
        }}
      >
        <Each of={groups()} key={(entry) => entry.group}>
          {(group, index) => (
            <>
              <View
                style={{
                  paddingHorizontal: props.phone ? space[16] : space[12],
                  paddingTop:
                    index() === 0
                      ? props.phone
                        ? space[12]
                        : space[4]
                      : space[16],
                  paddingBottom: space[4],
                }}
              >
                <Label variant="caption" tone="muted" weight={weight.medium}>
                  {uiText(group().group)}
                </Label>
              </View>
              <Each of={group().entries} key={(item) => item.name}>
                {(item) => {
                  const selected = () => props.current === item().name;
                  const itemSummary = () => props.summary(item().name);
                  return (
                    <View
                      role="button"
                      accessibilityLabel={sectionTitle(item().name)}
                      accessibilityState={{
                        selected: selected(),
                      }}
                      onPress={() => props.onSelect(item().name)}
                      focusVisibleStyle={focusRing(c(), "inset")}
                      hoverStyle={{
                        backgroundColor: selected()
                          ? c().navCurrent
                          : c().navHover,
                      }}
                      style={{
                        ...row,
                        ...hoverFade(),
                        height: props.phone ? phoneNavRow : navRow,
                        paddingHorizontal: props.phone ? space[16] : space[12],
                        gap: props.phone ? space[12] : space[8],
                        // Inset in its column off a phone, so it has a corner; a phone's rows run edge to edge.
                        borderRadius: props.phone ? 0 : radius.md,
                        borderBottomWidth: props.phone ? 1 : 0,
                        borderColor: c().border,
                        backgroundColor: selected()
                          ? c().navCurrent
                          : undefined,
                        cursor: "pointer",
                      }}
                    >
                      <Icon
                        name={item().icon}
                        size={icon.md}
                        tone={!props.phone && selected() ? "ink" : "muted"}
                      />
                      <Label
                        variant={props.phone ? "body" : "small"}
                        weight={selected() ? weight.strong : weight.regular}
                        lines={1}
                        style={{ flex: 1, minWidth: 0 }}
                        tone={props.phone || selected() ? "ink" : "mutedInk"}
                      >
                        {sectionTitle(item().name)}
                      </Label>
                      <If
                        when={
                          !props.phone &&
                          (itemSummary().tone === "warning" ||
                            itemSummary().tone === "red")
                        }
                      >
                        <StatusDot
                          color={c()[itemSummary().tone!]}
                          failed={itemSummary().tone === "red"}
                        />
                      </If>
                      <If when={props.phone}>
                        <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
                          <If when={itemSummary().tone}>
                            <StatusDot
                              color={c()[itemSummary().tone!]}
                              failed={itemSummary().tone === "red"}
                            />
                          </If>
                          <Label
                            variant="small"
                            tone={summaryTone(item().name)}
                          >
                            {itemSummary().text}
                          </Label>
                        </View>
                        <Icon name="right" tone="muted" size={icon.md} />
                      </If>
                    </View>
                  );
                }}
              </Each>
            </>
          )}
        </Each>
      </View>
    </SmoothScroll>
  );
}
