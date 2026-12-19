import type { InboxItemView } from "@eta/client-contracts";
import type { Navigation } from "./routes";
import { Image, View } from "nsh";
import { colors, Label, row, sizes } from "../components";
import { pickerTarget } from "../components/element-picker";
import { chosenFade, hoverFade } from "../components/motion";
import { phoneTabPaths } from "../components/icons";
import { border, icon, space, weight } from "../components/tokens";
import { useText } from "../i18n";
import { useFeatures } from "../services/features";
import { useHost } from "../services/host";
import { inboxOpenUnread } from "../services/inbox-trail";
import { chatUnreadTotal } from "../services/unread";
import { UnreadPill } from "../ui";

export const phoneTabs = [
  ["chat", "chat"],
  ["pending", "pending"],
  ["projects", "projects"],
  ["tasks", "tasks"],
  ["more", "more"],
] as const;

type PhoneTab = (typeof phoneTabs)[number];

export function PhoneTabItem(props: {
  tab: PhoneTab;
  selected: boolean;
  count: number;
  onPress: () => void;
}) {
  const c = colors();
  const text = useText();
  const picker = pickerTarget(
    "PhoneTabItem",
    "apps/client/src/navigation/phone-tabs.tsx",
  );
  const page = (): "more" | "chat" | "projects" | "tasks" | "pending" =>
    props.tab[0];
  const glyph = (): string => {
    const paths = phoneTabPaths[page()][props.selected ? "selected" : "idle"];
    const color = props.selected ? c().ink : c().muted;
    const markup = paths
      .map(
        (path) =>
          `<path d="${path.d}" fill="${color}" opacity="${"opacity" in path ? path.opacity : 1}"/>`,
      )
      .join("");
    return `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">${markup}</svg>`,
    )}`;
  };
  return (
    <View
      {...picker}
      role="button"
      accessibilityLabel={text(props.tab[1])}
      accessibilityState={{ selected: props.selected }}
      onPress={() => props.onPress()}
      style={{
        flex: 1,
        height: sizes.phoneNav - border.hair,
        alignItems: "center",
        justifyContent: "center",
        gap: space[4],
        position: "relative",
        cursor: "pointer",
        ...hoverFade(),
      }}
    >
      <Image
        src={glyph()}
        fadeDuration={0}
        style={{ width: icon.lg, height: icon.lg, flexShrink: 0 }}
      />
      <Label
        variant="caption"
        weight={props.selected ? weight.strong : weight.regular}
        tone={props.selected ? "ink" : "muted"}
        style={chosenFade(props.selected)}
      >
        {text(props.tab[1])}
      </Label>
      <If when={props.count > 0}>
        <UnreadPill
          count={props.count}
          style={{
            position: "absolute",
            top: 8,
            left: "50%",
            marginLeft: space[4],
            paddingHorizontal: space[4],
          }}
        />
      </If>
    </View>
  );
}

export function PhoneNavigation(props: Navigation) {
  const c = colors();
  const host = useHost();
  // A phone's tabs are those the host has something to show in: the chats and More always.
  const features = useFeatures();
  const tabs = (): (
    | readonly ["chat", "chat"]
    | readonly ["pending", "pending"]
    | readonly ["projects", "projects"]
    | readonly ["tasks", "tasks"]
    | readonly ["more", "more"]
  )[] =>
    phoneTabs.filter(
      ([page]) =>
        page === "chat" ||
        page === "more" ||
        (page === "projects" && features.projects()) ||
        (page === "tasks" && features.tasks()) ||
        (page === "pending" && features.pending()),
    );
  const chats = (): number => chatUnreadTotal(host.conversations());
  const waiting = (): number =>
    inboxOpenUnread(host.list<InboxItemView>("inbox", "items"));
  return (
    <View
      web={{ element: "nav" }}
      style={{
        ...row,
        height: sizes.phoneNav,
        flexShrink: 0,
        borderTopWidth: 1,
        borderColor: c().border,
        backgroundColor: c().canvas,
      }}
    >
      <Each of={tabs()}>
        {(tab) => (
          <PhoneTabItem
            tab={tab()}
            selected={
              props.page === tab()[0] ||
              (tab()[0] === "more" && props.page === "settings")
            }
            count={
              tab()[0] === "pending"
                ? waiting()
                : tab()[0] === "chat"
                  ? chats()
                  : 0
            }
            onPress={() => props.onNavigate(tab()[0])}
          />
        )}
      </Each>
    </View>
  );
}
