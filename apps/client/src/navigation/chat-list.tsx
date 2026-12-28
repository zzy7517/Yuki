import { type JSX, View } from "nsh";
import { chromeBackdrop, chromeSurface } from "../ui/desktop-frame";
import { colors, Compact, grow, sizes } from "../ui";
import { type ChatPanelProps } from "./chat-list-props";
import { useChatListState } from "./chat-list-state";
import { createChatRows, ChatLeader } from "./chat-rows";
import { ChatToolbar } from "./chat-toolbar";
import { ChatListContent } from "./chat-list-content";
import { ChatDialogs } from "./chat-actions";

export function ChatList(props: ChatPanelProps): JSX.Element {
  const c = colors();
  const state = useChatListState(props);
  const rows = createChatRows(state);
  const { catalog, actions } = state;
  const { phone } = catalog;
  const leaderFirst = (): boolean =>
    props.inSidebar === true && props.collapsed !== true;
  const background = (): string => {
    if (phone()) {
      return c().canvas;
    }
    return props.layout === "desktop" ? "transparent" : chromeSurface(c());
  };
  return (
    <Compact when={!phone()}>
      <View
        {...chromeBackdrop(props.layout === "tablet")}
        style={{
          ...(phone() || props.layout === "desktop"
            ? grow
            : {
                width: props.width ?? sizes.tabletList,
                height: "100%",
                flexShrink: 0,
              }),
          backgroundColor: background(),
          borderRightWidth: props.layout === "tablet" ? 1 : 0,
          borderColor: c().border,
        }}
      >
        <If when={leaderFirst()}>
          <ChatLeader state={state} rows={rows} />
        </If>
        <ChatToolbar state={state} />
        <If when={!leaderFirst()}>
          <ChatLeader state={state} rows={rows} />
        </If>
        <ChatListContent state={state} rows={rows} />
        <ChatDialogs catalog={catalog} actions={actions} workspaceMenus />
      </View>
    </Compact>
  );
}
