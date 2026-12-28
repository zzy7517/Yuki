import { type ScrollRef, signal, type Signal } from "nsh";
import { sizes } from "../ui";
import { codexLeaderCaption } from "../components/runtime-mark";
import { sidebarMode } from "./group-sort-preference";
import type { ChatPanelProps } from "./chat-list-props";
import { useChatCatalog, type ChatCatalog } from "./chat-catalog";
import { useChatFolders, type ChatFolders } from "./chat-folders";
import { useChatWork, type ChatWork } from "./chat-work";
import { useChatSections, type ChatSections } from "./chat-sections";
import { useChatActions, type ChatActions } from "./chat-actions";

export interface ChatListState {
  props: ChatPanelProps;
  catalog: ChatCatalog;
  tree: ChatFolders;
  tasks: ChatWork;
  sections: ChatSections;
  actions: ChatActions;
  searching: Signal<boolean>;
  query: Signal<string>;
  switchMode: (mode: "classic" | "tasks") => void;
  attach: (node: ScrollRef | undefined) => void;
  rememberOffset: (y: number) => void;
  leaderWidth: () => number | undefined;
  leaderCaption: () => { mark: "codex" | undefined; text: string } | undefined;
  create: () => void;
}

/** One owner for the list's subscriptions, selection and scroll position in each mode. */
export function useChatListState(props: ChatPanelProps): ChatListState {
  const catalog = useChatCatalog(props);
  const { host, globalLeader } = catalog;
  const tree = useChatFolders(props, catalog);
  const tasks = useChatWork(props, catalog, tree);
  const actions = useChatActions(props);
  const searching = signal(false);
  const query = signal("");
  const sections = useChatSections(catalog, props, query, tasks.work.byTask);
  const leaderWidth = (): number | undefined =>
    props.layout === "desktop" ||
    host.can("inbox.review") ||
    host.can("conversations.setLeaderProfile")
      ? (props.width ?? sizes.sidebar)
      : undefined;
  const leaderCaption = ():
    | { mark: "codex" | undefined; text: string }
    | undefined => {
    const one = host.agent(globalLeader()?.agentId);
    return one ? codexLeaderCaption(one) : undefined;
  };
  /** New chat: a free chat with the default agent; a topic, where a project is named. */
  const create = (): void => {
    props.onCreate();
  };
  let scroll: ScrollRef | undefined = undefined;
  const offsets = { classic: 0, tasks: 0 };
  function switchMode(mode: "classic" | "tasks"): void {
    if (sidebarMode.get() === mode) {
      return;
    }
    const y = offsets[mode];
    queueMicrotask(() => scroll?.scrollTo({ y, animated: false }));
    sidebarMode.set(mode);
  }
  const attach = (node: ScrollRef | undefined): void => {
    scroll = node;
  };
  const rememberOffset = (y: number): void => {
    offsets[tasks.work.byTask() ? "tasks" : "classic"] = y;
  };
  return {
    props,
    catalog,
    tree,
    tasks,
    sections,
    actions,
    searching,
    query,
    switchMode,
    attach,
    rememberOffset,
    leaderWidth,
    leaderCaption,
    create,
  };
}
