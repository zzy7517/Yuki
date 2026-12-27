import {
  type ConversationSummary,
  type MemberView,
  type MemberStatus,
} from "@yuki/client-contracts";
import {
  type JSX,
  type PanEvent,
  type Point,
  type PressEvent,
  type ViewRef,
} from "nsh";
import { relativeTime } from "../services/host";
import { formatUnread } from "../services/unread";
import { activityOf } from "./group-sort";
import { type Layout, weight } from "../ui";

export interface GroupRowProps {
  testID?: string;
  group: ConversationSummary;
  /** Optional second-line context shown inside unified pickers (project name or #N task title). */
  subtitle?: { text: string; badge?: string | undefined } | undefined;
  /** Only the pinned desktop row uses the sidebar's full width. */
  leaderWidth?: number;
  history?: boolean;
  /** A phone has no tree to show a topic's parent. */
  project?:
    | { topicOf: string; folder?: never }
    | { folder: true; topicOf?: never }
    | undefined;
  selected: boolean;
  layout: Layout;
  collapsed?: boolean;
  running?: boolean;
  activityAt?: number;
  linkedProjects?: string;
  locate?: { id: string };
  /** A row inside a project or archived section. */
  branch?: boolean;
  /** What the chat is besides its name (the global Leader's door), said quietly after it. */
  note?: string;
  /** Codex runtime configuration on the pinned Leader row: the mark replaces the runtime word. */
  leaderMark?: string;
  leaderText?: string;
  onPress: () => void;
  /**
   * An archived group's row: it opens nothing, its name is quiet, and "Restore group" stands at
   * its end (always, as that is what the row is for).
   */
  restore?: { label: string; onPress: () => void };
  /** A right click, or a long press on a touch screen, asked for its menu here (in the row). */
  onMenu?: (at: Point) => void;
  /** The row can be dragged up or down the list; the handlers come from `groupRowsDrag`. */
  drag?: {
    /** It is the row being held now. */
    active: () => boolean;
    /** Whether the list is arranged by hand now: a sorted list takes no drag. */
    enabled: () => boolean;
    /** Where the drop measures this row. */
    register: (view: ViewRef | null) => void;
    gesture: {
      onPressDown: (event: PressEvent) => void;
      onPanStart: () => void;
      onPanEnd: (event: PanEvent) => void;
    };
  };
  /** Drawn over the row, such as its menu. */
  children?: JSX.Element;
}

interface GroupPresentation {
  phone: () => boolean;
  preview: () => string;
  current: () => boolean;
  archived: () => boolean;
  unread: () => string | undefined;
  titleWeight: () => 500 | 400 | 600;
  titleTone: () => "muted" | "ink" | "mutedInk";
  people: () => MemberView[] | { agentId: string; status: MemberStatus }[];
  showTime: () => boolean;
  time: () => string;
  label: () => string | undefined;
  description: () => string | undefined;
  cursor: () => "default" | "grab" | "pointer";
}

export function presentGroup(props: GroupRowProps): GroupPresentation {
  const phone = (): boolean => props.layout === "phone";
  const preview = (): string =>
    [props.project?.topicOf, props.group.preview].filter(Boolean).join(" · ");

  const current = (): boolean => props.selected && !archived();
  const archived = (): boolean => props.restore !== undefined;
  const unread = (): string | undefined =>
    archived() ? undefined : formatUnread(props.group.unread);
  const titleWeight = (): 500 | 400 | 600 => {
    if ((unread() ?? "") !== "") {
      return weight.strong;
    }
    return current() || phone() ? weight.medium : weight.regular;
  };
  const titleTone = (): "muted" | "ink" | "mutedInk" => {
    if (archived()) {
      return "muted";
    }
    return current() || (unread() ?? "") !== "" ? "ink" : "mutedInk";
  };
  const people = ():
    | MemberView[]
    | { agentId: string; status: MemberStatus }[] => {
    if (props.history === true) {
      return [];
    }
    return props.group.directAgentId !== undefined &&
      props.group.directAgentId !== ""
      ? [
          {
            agentId: props.group.directAgentId,
            status:
              props.group.participants.find(
                (one) => one.agentId === props.group.directAgentId,
              )?.status ?? "idle",
          },
        ]
      : props.group.participants.slice(0, 3);
  };
  const showTime = (): boolean =>
    props.group.directAgentId === undefined ||
    props.group.directAgentId === "" ||
    (props.group.lastMessageAt !== null && Boolean(props.group.lastMessageAt));
  const time = (): string =>
    relativeTime(props.activityAt ?? activityOf(props.group));
  const marked = (): boolean =>
    props.leaderMark !== undefined && props.leaderMark !== "";
  const label = (): string | undefined => {
    if (archived()) {
      return undefined;
    }
    if (marked() && props.note !== undefined && props.note !== "") {
      return [props.group.name, props.note].join(" · ");
    }
    return props.group.name;
  };
  const description = (): string | undefined => {
    if (archived() || marked()) {
      return undefined;
    }
    if (props.subtitle) {
      return [props.subtitle.text, props.subtitle.badge]
        .filter(Boolean)
        .join(" · ");
    }
    return props.note;
  };
  const cursor = (): "default" | "grab" | "pointer" => {
    if (archived()) {
      return "default";
    }
    return props.drag?.enabled() === true ? "grab" : "pointer";
  };
  return {
    phone,
    preview,
    current,
    archived,
    unread,
    titleWeight,
    titleTone,
    people,
    showTime,
    time,
    label,
    description,
    cursor,
  };
}
