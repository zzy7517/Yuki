import {
  Badge,
  Icon,
  hint,
  colors,
  type light,
  motion,
  passing,
  icon,
} from "../ui";
import type {
  BoardTaskStatus,
  TaskExecutionMode,
} from "@yuki/client-contracts";
import { effect, Image, signal, View, type JSX } from "nsh";
import { uiText } from "../i18n";

import { sidebarStatusColor } from "./status-dot";

/** Single authoritative tone table per BoardTaskStatus: text/glyph tone and progress bar tone. */
const statusAppearance = {
  backlog: { tone: "faint", progress: "strong" },
  todo: { tone: "ink", progress: "strong" },
  in_progress: { tone: "blue", progress: "blue" },
  in_review: { tone: "warning", progress: "warning" },
  later: { tone: "muted", progress: "strong" },
  blocked: { tone: "red", progress: "red" },
  done: { tone: "green", progress: "green" },
  cancelled: { tone: "muted", progress: "strong" },
} as const satisfies Record<
  BoardTaskStatus,
  { tone: string; progress: string }
>;

export const tones = {
  backlog: statusAppearance.backlog.tone,
  todo: statusAppearance.todo.tone,
  in_progress: statusAppearance.in_progress.tone,
  in_review: statusAppearance.in_review.tone,
  later: statusAppearance.later.tone,
  blocked: statusAppearance.blocked.tone,
  done: statusAppearance.done.tone,
  cancelled: statusAppearance.cancelled.tone,
} as const;

const statusShapes: Record<BoardTaskStatus, string> = {
  backlog:
    '<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-dasharray="2 2"/>',
  todo: '<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/>',
  in_progress:
    '<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.5a6.5 6.5 0 010 13z" fill="currentColor"/>',
  in_review:
    '<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M3.6 8C5.2 5.2 10.8 5.2 12.4 8 10.8 10.8 5.2 10.8 3.6 8Z" fill="paper"/><circle cx="8" cy="8" r="1.6" fill="currentColor"/>',
  later:
    '<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 4.6v3.6l2.5 1.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
  blocked:
    '<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M4.5 8h7" stroke="white" stroke-width="1.8"/>',
  done: '<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M4.8 8.2 7 10.4l4.2-4.6" fill="none" stroke="white" stroke-width="1.6"/>',
  cancelled:
    '<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="m5.5 5.5 5 5m0-5-5 5" stroke="white" stroke-width="1.4"/>',
};

export function TaskGlyph(props: {
  sidebar?: boolean;
  status: BoardTaskStatus;
  size?: number;
  tone?: keyof typeof light | undefined;
  testID?: string;
}): JSX.Element {
  const c = colors();
  const shape = (status: BoardTaskStatus, tone?: keyof typeof light): string =>
    statusShapes[status]
      .replaceAll(
        "currentColor",
        props.sidebar === true
          ? sidebarStatusColor(c(), tone ?? tones[status])
          : c()[tone ?? tones[status]],
      )
      .replaceAll("paper", c().canvas);
  // Allocate the transition only for glyphs that actually change on a large board.
  const leaving = signal<BoardTaskStatus | undefined>();
  let fade: ReturnType<typeof passing> | undefined = undefined;
  let shown = props.status;
  async function fadePrevious(next: BoardTaskStatus): Promise<void> {
    fade ??= passing();
    await fade.play(
      {
        keyframes: { opacity: [1, 0] },
        duration: motion.check,
        easing: motion.close,
      },
      true,
    );
    if (shown === next) {
      leaving.set(undefined);
    }
  }
  effect(() => {
    const next = props.status;
    if (next === shown) {
      return;
    }
    const previous = shown;
    shown = next;
    leaving.set(previous);
    void fadePrevious(next);
  });
  const size = (): number => props.size ?? icon.sm;
  return (
    <View
      style={{
        width: size(),
        height: size(),
        flexShrink: 0,
        position: "relative",
      }}
    >
      <ShapeImage
        shape={shape(props.status, props.tone)}
        size={size()}
        testID={props.testID}
      />
      <If when={leaving()}>
        {(status) => (
          <View
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              ...fade?.style(),
            }}
          >
            <ShapeImage shape={shape(status())} size={size()} />
          </View>
        )}
      </If>
    </View>
  );
}

function ShapeImage(props: {
  shape: string;
  size?: number;
  testID?: string;
}): JSX.Element {
  const src = (): string =>
    `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${props.shape}</svg>`)}`;
  return (
    <Image
      testID={props.testID}
      src={src()}
      fadeDuration={0}
      style={{
        width: props.size ?? icon.sm,
        height: props.size ?? icon.sm,
        flexShrink: 0,
      }}
    />
  );
}

/** A subtask's segment in its parent's progress bar: what is not started yet stays neutral. */
export function progressColor(
  status: BoardTaskStatus,
  c: ReturnType<ReturnType<typeof colors>>,
): string {
  return c[statusAppearance[status].progress];
}

/**
 * Restrained 12px linear pin mark shared across sidebar, overview, leader panel, and task lists.
 * Only renders when the task itself is pinned (`pinned === true`).
 */
export function TaskPinMark(props: {
  pinned?: boolean | undefined;
  selected?: boolean | undefined;
  testID?: string | undefined;
}): JSX.Element {
  const c = colors();
  return (
    <If when={props.pinned === true}>
      <View
        testID={props.testID}
        accessibilityLabel={uiText("taskPriorityPinned")}
        tooltip={hint(uiText("taskPriorityPinned"), c)}
        style={{ flexShrink: 0 }}
      >
        <Icon
          name="pin"
          size={icon.sm}
          tone={props.selected === true ? "mutedInk" : "muted"}
        />
      </View>
    </If>
  );
}

/**
 * Restrained Swarm execution mode mark shared across sidebar, overview, leader panel, cards,
 * and task lists. Only renders when `executionMode === "swarm"`.
 */
export function TaskSwarmMark(props: {
  executionMode?: TaskExecutionMode | undefined;
  labeled?: boolean | undefined;
  selected?: boolean | undefined;
  testID?: string | undefined;
}): JSX.Element {
  const c = colors();
  return (
    <If when={props.executionMode === "swarm"}>
      <If
        when={props.labeled === true}
        else={
          <View
            testID={props.testID}
            accessibilityLabel={uiText("swarmModeBadge")}
            tooltip={hint(uiText("swarmModeBadge"), c)}
            style={{ flexShrink: 0 }}
          >
            <Icon
              name="swarm"
              size={icon.sm}
              tone={props.selected === true ? "mutedInk" : "muted"}
            />
          </View>
        }
      >
        <Badge
          {...(props.testID !== undefined ? { testID: props.testID } : {})}
          size="caption"
          tone="neutral"
          icon="swarm"
          label={uiText("swarmModeBadge")}
        />
      </If>
    </If>
  );
}
