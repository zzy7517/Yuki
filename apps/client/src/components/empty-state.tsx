import type { JSX, ViewStyle } from "nsh";
import type { IconName } from "./icons";
import {
  cleanup,
  computed,
  createMotion,
  effect,
  motions,
  reduceMotion,
  signal,
  untracked,
  View,
} from "nsh";
import { uiText } from "../i18n";
import {
  logProblem,
  problemDetail,
  problemHasDetail,
} from "../services/problem-text";
import { Button } from "./controls";
import { motion } from "./motion";
import { Icon, Label } from "./text";
import { Fonts, monoFontFamily, row } from "./theme";
import { control, icon, space } from "./tokens";
import { Empty, emptyWidth } from "../ui/empty";
import { Card } from "../ui/surface";

/**
 * What a region shows while it has nothing to show (#378): one component for every empty, loading,
 * failed and unopenable state, at four sizes, in one look, the one of DESIGN §10 and §13: no art,
 * a grey title in the regular weight, at most one button. (The look with the art was every page's
 * but the chat page's until 2026-12-02, and is gone; `empty-art.ts` went with it.)
 *
 * - `page`: a pane or a page with nothing in it: `ui/empty.tsx`'s `Empty`, a title, a line on what
 *   comes here and one button, centred in the content area (the page's header, tabs, search and
 *   filters stay above it).
 * - `card`, `row`: one line in a side panel or a list: a quiet card with a hairline, the title, a
 *   line under it, a ghost button at its end.
 * - `menu`: one muted line in a menu or a picker: no button.
 *
 * Every caller says what the region shows in each of its three states, so "nothing here yet" is
 * never drawn while the content is still on its way or did not arrive: `loading` (the region's
 * own skeleton, or a line for a row or a menu), `error` (what did not load, whether it is safe,
 * Retry) and `empty`. `status` picks one. A region that never waits or never fails says so with
 * `null`; leaving one out does not type-check.
 */
type EmptySize = "page" | "card" | "row" | "menu";

/** Which of the three a region is in. */
export type EmptyStatus = "loading" | "error" | "empty";

export interface EmptyAction {
  label: string;
  icon?: IconName;
  onPress: () => void;
}

/** The text of a state: a title, and at the larger sizes a line under it and up to two actions
 * (only the first is drawn, the one way out; a failure's first is its Retry). */
interface EmptyContent {
  title: string;
  description?: string;
  /** At most two: a third is not drawn. */
  actions?: readonly EmptyAction[];
}

/** What did not load and how to try again. The raw `problem` is never the text: it goes to the
 * console and under Details. */
interface EmptyFailure extends EmptyContent {
  /** Drawn first; its icon turns while `retrying`. */
  retry?: () => void;
  retrying?: boolean;
  problem?: unknown;
}

interface EmptyStateProps {
  size: EmptySize;
  status: EmptyStatus;
  /** While the content is on its way: the region's skeleton, or a line of text (rows and menus).
   * `null`: the region's content is already here (a list filtered on the device). */
  loading: JSX.Element | string | null;
  /** When it did not arrive. `null`: the region cannot fail (its data is on the device). */
  error: EmptyFailure | null;
  /** When there is nothing (yet, or nothing matched). */
  empty: EmptyContent;
  /** No result for a search or a filter: say it politely to a screen reader as it changes. */
  announce?: boolean;
  /** A page's description width: `narrow` in a side panel, `wide` in a main column. */
  width?: keyof typeof emptyWidth;
  /** Names the state itself: the text block of a page, the card of a card or a row. */
  testID?: string;
  style?: ViewStyle;
}

export function EmptyState(props: EmptyStateProps): JSX.Element {
  // Read once: each read of a JSX prop builds it again, and a skeleton that is built again starts
  // its wait again (#380), so it would never show.
  const loading = computed(() => props.loading);
  const failed = (): boolean =>
    props.status === "error" && props.error !== null;
  const waiting = (): boolean =>
    props.status === "loading" && loading() !== null;
  return (
    <If
      when={waiting()}
      else={
        <If
          when={failed()}
          else={
            <Shown
              size={props.size}
              content={props.empty}
              announce={props.announce}
              width={props.width}
              testID={props.testID}
              style={props.style}
            />
          }
        >
          <Failed
            size={props.size}
            failure={props.error!}
            width={props.width}
            testID={props.testID}
            style={props.style}
          />
        </If>
      }
    >
      <If when={typeof loading() === "string"} else={loading() as JSX.Element}>
        <Waiting
          size={props.size}
          text={loading() as string}
          style={props.style}
        />
      </If>
    </If>
  );
}

/** A line for what is still on its way, where a row or a menu has no skeleton of its own. */
function Waiting(props: {
  size: EmptySize;
  text: string;
  style?: ViewStyle;
}): JSX.Element {
  return (
    <View
      role="progressbar"
      accessibilityLabel={props.text}
      style={{ ...frame(props.size), ...props.style }}
    >
      <Label variant="small" tone="muted">
        {props.text}
      </Label>
    </View>
  );
}

function Failed(props: {
  size: EmptySize;
  failure: EmptyFailure;
  width?: keyof typeof emptyWidth;
  testID?: string;
  style?: ViewStyle;
}): JSX.Element {
  const failure = (): EmptyFailure => props.failure;
  untracked(() => logProblem(props.failure.problem));
  const retry = (): EmptyAction | undefined => {
    const again = failure().retry;
    return again
      ? {
          label: failure().retrying ? uiText("retrying") : uiText("retry"),
          icon: "refresh",
          onPress: again,
        }
      : undefined;
  };
  const content = (): EmptyContent => {
    const own = failure().actions ?? [];
    const first = retry();
    const actions = (first ? [first, ...own] : own).slice(0, 2);
    return {
      title: failure().title,
      description: failure().description,
      actions: actions.length ? actions : undefined,
    };
  };
  return (
    <Shown
      size={props.size}
      content={content()}
      failed
      spinning={failure().retrying}
      problem={failure().problem}
      width={props.width}
      testID={props.testID}
      style={props.style}
    />
  );
}

function frame(size: EmptySize, phone = false): ViewStyle {
  switch (size) {
    case "page":
      // Centred in what is empty: the title, the line under it and the button sit as one block in
      // the middle of the content area (24 in from the sides, 16 on a phone). A page whose height
      // the content decides (it scrolls) has no middle to speak of: the block then keeps its place
      // at the top of that space, still centred across it.
      return {
        alignItems: "center",
        justifyContent: "center",
        flexGrow: 1,
        gap: space[8],
        paddingHorizontal: phone ? space[16] : space[24],
        paddingVertical: phone ? space[32] : space[48],
      };
    case "card":
      return { ...row, gap: space[12], padding: space[12] };
    case "row":
      return {
        ...row,
        gap: space[8],
        paddingHorizontal: space[8],
        paddingVertical: space[8],
      };
    case "menu":
      return { paddingHorizontal: space[8], paddingVertical: space[8] };
  }
}

interface ShownProps {
  size: EmptySize;
  content: EmptyContent;
  /** A failure: the title is ink, so it does not read as "nothing here". */
  failed?: boolean;
  spinning?: boolean;
  problem?: unknown;
  announce?: boolean;
  width?: keyof typeof emptyWidth;
  testID?: string;
  style?: ViewStyle;
}

/**
 * The look without art (DESIGN §10, §13), the only one. A page is `ui/empty.tsx`'s `Empty`: grey
 * text centred, one button under it. A card or a row is a quiet card with a hairline: the text, a
 * ghost button at its end. A menu is one line. A failure keeps an ink title, so it does not read
 * as "nothing here", with Retry and Details.
 */
function Shown(props: ShownProps): JSX.Element {
  const content = (): EmptyContent => props.content;
  const live = (): "polite" | undefined =>
    props.announce ? "polite" : undefined;
  // One button: the first. A failure's first is its Retry, and only it turns while retrying.
  const first = (): EmptyAction | undefined => content().actions?.[0];
  const spinning = (): boolean =>
    props.spinning === true && first()?.icon === "refresh";
  // A menu: one line, no line under it, no button, no Details.
  return (
    <If
      when={props.size === "menu"}
      else={
        <If
          when={props.size === "page"}
          else={
            <View accessibilityLiveRegion={live()} style={props.style}>
              <Card
                testID={props.testID}
                padding={space[12]}
                style={{ ...row, alignItems: "center", gap: space[12] }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                  <Label variant="small" tone={props.failed ? "ink" : "muted"}>
                    {content().title}
                  </Label>
                  <If when={content().description}>
                    <Label variant="small" tone="muted">
                      {content().description}
                    </Label>
                  </If>
                  <Details problem={props.problem} size={props.size} />
                </View>
                <If when={first()}>
                  {(one) => (
                    <ActionButton
                      action={one()}
                      primary={false}
                      spinning={spinning()}
                    />
                  )}
                </If>
              </Card>
            </View>
          }
        >
          <Empty
            title={content().title}
            description={content().description}
            tone={props.failed ? "ink" : "muted"}
            width={props.width}
            announce={props.announce}
            testID={props.testID}
            style={props.style}
          >
            <View
              style={{
                alignItems: "center",
                gap: space[8],
                marginTop: space[8],
              }}
            >
              <If when={first()}>
                {(one) => (
                  <ActionButton action={one()} primary spinning={spinning()} />
                )}
              </If>
              <Details problem={props.problem} size="page" />
            </View>
          </Empty>
        </If>
      }
    >
      <View
        testID={props.testID}
        accessibilityLiveRegion={live()}
        style={{ ...frame("menu"), ...props.style }}
      >
        <Label variant="small" tone={props.failed ? "ink" : "muted"}>
          {content().title}
        </Label>
      </View>
    </If>
  );
}

function ActionButton(props: {
  action: EmptyAction;
  primary: boolean;
  spinning: boolean;
}): JSX.Element {
  return (
    <If
      when={props.spinning}
      else={
        <Button
          label={props.action.label}
          icon={props.action.icon}
          tone={props.primary ? "primary" : "ghost"}
          size={control.md}
          onPress={props.action.onPress}
        />
      }
    >
      <Retrying label={props.action.label} />
    </If>
  );
}

/** Retry while it runs: its icon turns beside "Retrying…" where the button was. */
function Retrying(props: { label: string }): JSX.Element {
  const turn = createMotion();
  // On the engine, for as long as it is drawn; still under reduced motion, asked for whenever.
  effect(() => {
    if (reduceMotion()) {
      turn.stop();
      turn.reset();
      return;
    }
    void turn.play({
      ...motions.spin,
      duration: motion.spin,
      iterations: "infinite",
    });
  });
  cleanup(() => turn.stop());
  return (
    <View
      role="progressbar"
      accessibilityLabel={props.label}
      style={{ ...row, height: control.md, gap: space[4] }}
    >
      <View style={{ opacity: turn.opacity, transform: turn.transform }}>
        <Icon name="refresh" size={icon.sm} tone="muted" />
      </View>
      <Label variant="small" tone="muted">
        {props.label}
      </Label>
    </View>
  );
}

/** The raw text behind a failure, folded under Details: never the message itself. */
function Details(props: { problem?: unknown; size: EmptySize }): JSX.Element {
  const open = signal(false);
  const fonts = Fonts();
  const detail = (): string =>
    problemHasDetail(props.problem) ? problemDetail(props.problem) : "";
  return (
    <If when={detail() && props.size !== "menu"}>
      <View
        style={{
          gap: space[4],
          alignItems: props.size === "page" ? "center" : "flex-start",
        }}
      >
        <Button
          label={open() ? uiText("hideDetails") : uiText("showDetails")}
          tone="ghost"
          size={control.sm}
          expanded={open()}
          onPress={() => open.set(!open())}
        />
        <If when={open()}>
          <Label
            variant="caption"
            tone="muted"
            style={{
              fontFamily: monoFontFamily(fonts()),
              maxWidth: emptyWidth.wide,
            }}
          >
            {detail()}
          </Label>
        </If>
      </View>
    </If>
  );
}
