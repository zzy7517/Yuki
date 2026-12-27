import type { InboxResponse, InteractionView } from "@yuki/client-contracts";
import type { JSX } from "nsh";
import { reduceMotion, signal, View } from "nsh";
import { colors, focusRing, Label, row, SmoothScroll } from "../../components";
import { canHover, touchSlop } from "../../ui/pointer";
import { motion, curve } from "../../components/motion";
import { shownWhile } from "../../ui/pending";
import { Spinner } from "../../ui/spinner";
import {
  border,
  control,
  icon,
  opacity,
  radius,
  shadow,
  space,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";

export const answerWidth = 400;

/** How much of a conversation or inbox column a docked question strip may take at most. */
export const questionStripMaxHeight = "55%";

/** Share in-flight answers across the transcript, task panel and inbox of this host. */
const submissions = new WeakMap<ReturnType<typeof useHost>, Set<string>>();
export function questionSubmission(id: () => string) {
  const host = useHost();
  const key = signal("");
  async function submit<T>(action: string, work: () => Promise<T>) {
    const pending = submissions.get(host) ?? new Set<string>();
    const question = id();
    if (pending.has(question)) return;
    submissions.set(host, pending);
    pending.add(question);
    key.set(action);
    try {
      return await host.action(work);
    } finally {
      pending.delete(question);
      key.set("");
    }
  }
  return { submit, key, busy: () => !!key() };
}

/** All durable question surfaces use the same connection and acknowledgement rules. */
export function createInboxAnswer(item: () => InteractionView): {
  busy: () => boolean;
  key: () => string;
  unavailable: () => boolean;
  answer: (response: InboxResponse, key: string) => Promise<boolean>;
} {
  const host = useHost();
  const submission = questionSubmission(() => item().id);
  const unavailable = (): boolean =>
    host.state().status !== "open" ||
    !host.can("inbox.answer") ||
    item().status !== "pending";
  async function answer(
    response: InboxResponse,
    key: string,
  ): Promise<boolean> {
    if (submission.busy() || unavailable()) {
      return false;
    }
    const id = item().id;
    const accepted = await submission.submit(key, async () => {
      const result = await host.call("inbox", "answer", { id, response });
      if (!result.answered) {
        throw new Error(uiText("needsChanged"));
      }
      return item().id === id;
    });
    return accepted === true;
  }
  return { busy: submission.busy, key: submission.key, unavailable, answer };
}

export function Choice(props: {
  hint?: string;
  showHint?: boolean;
  label: string;
  selected?: boolean;
  quiet?: boolean;
  disabled?: boolean;
  busy?: boolean;
  onPress: () => void;
}) {
  const c = colors();
  const interactive = () => !props.disabled && !props.busy;
  const waiting = shownWhile(() => !!props.busy);
  const tone = () =>
    props.selected ? "buttonInk" : props.quiet ? "muted" : "ink";
  return (
    <View
      role="button"
      accessibilityLabel={
        props.hint ? `${props.label}. ${props.hint}` : props.label
      }
      accessibilityState={{
        selected: props.selected,
        disabled: props.disabled ?? false,
        busy: props.busy ?? false,
      }}
      onPress={() => {
        if (interactive()) props.onPress();
      }}
      hoverStyle={
        !canHover || props.selected || !interactive()
          ? undefined
          : { backgroundColor: c().selected }
      }
      hitSlop={touchSlop(control.md)}
      focusVisibleStyle={focusRing(c())}
      style={{
        ...row,
        justifyContent: "center",
        minHeight: control.md,
        maxWidth: "100%",
        paddingVertical: space[4],
        paddingHorizontal: space[12],
        borderWidth: 1,
        borderColor: props.selected
          ? c().ink
          : props.quiet
            ? c().border
            : c().strong,
        // A control's box, as a button's (DESIGN §7).
        borderRadius: radius.md,
        backgroundColor: props.selected ? c().ink : "transparent",
        opacity: props.disabled ? opacity.disabled : 1,
        cursor: interactive() ? "pointer" : "default",
      }}
    >
      <Label
        variant="caption"
        tone={tone()}
        style={{
          opacity: waiting() ? 0 : 1,
          flexShrink: 1,
        }}
      >
        {props.showHint && props.hint
          ? `${props.label} · ${props.hint}`
          : props.label}
      </Label>
      <If when={waiting()}>
        <View
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: 0,
            right: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Spinner size={icon.sm} tone={tone()} />
        </View>
      </If>
    </View>
  );
}

/** The question a jump went to, its card lit up for a moment. */
const flashing = signal("");
let flashTimer: ReturnType<typeof setTimeout> | undefined;

/** Lights up the card of question `id` for a moment, after a jump to it. */
export function flashQuestion(id: string) {
  clearTimeout(flashTimer);
  flashing.set(id);
  flashTimer = setTimeout(() => flashing.set(""), motion.highlight.hold);
}

/** Whether a jump just lit this question's card. */
export function questionLit(id: string): boolean {
  return flashing() === id;
}

export function QuestionFrame(props: {
  id: string;
  testID: string;
  inline?: boolean;
  /** Docked directly in a page column: scrolls its body while keeping header and actions visible. */
  docked?: boolean;
  bodyTestID?: string;
  actions: JSX.Element;
  actionsTestID?: string;
  /** Adds a hairline divider above `actions` when `docked` (e.g. when rich context precedes choices). */
  separateActions?: boolean;
  agentId: string | null;
  children: JSX.Element;
}): JSX.Element {
  const c = colors();
  const host = useHost();
  if (props.inline === true) {
    return (
      <View testID={props.testID}>
        {props.children}
        <View
          testID={props.actionsTestID}
          style={{ ...row, flexWrap: "wrap", gap: space[4] }}
        >
          {props.actions}
        </View>
      </View>
    );
  }
  const name = (): string =>
    host.agentDisplay(props.agentId)?.name ?? uiText("agent");
  const scrollBody = (): boolean => props.docked === true;
  const separate = (): boolean =>
    scrollBody() && props.separateActions === true;
  return (
    <View
      testID={props.testID}
      style={{
        flexShrink: 1,
        minHeight: 0,
        borderWidth: 1,
        borderColor: c().strong,
        // A card on the page, as the composer's box under it is (DESIGN §7, §8); its corner
        // cuts the header band.
        borderRadius: radius.lg,
        overflow: "hidden",
        boxShadow: shadow().card,
        // design-value: momentary jump highlight flash when scrolling to an off-screen question
        backgroundColor: questionLit(props.id) ? c().warningFill : c().canvas,
        transitionProperty: "background-color",
        transitionDuration:
          reduceMotion() || questionLit(props.id) ? 0 : motion.highlight.fade,
        transitionTimingFunction: curve(motion.close),
      }}
    >
      <View
        style={{
          ...row,
          flexShrink: 0,
          gap: space[8],
          paddingVertical: space[4],
          paddingHorizontal: space[12],
          backgroundColor: c().overlay,
          borderBottomWidth: 1,
          borderColor: c().border,
        }}
      >
        <Label variant="caption" tone="warning">
          {uiText("confirmationRequestCaption")}
        </Label>
        <Label variant="caption" lines={1}>
          {name()}
        </Label>
      </View>

      <If when={scrollBody()} else={props.children}>
        <SmoothScroll
          testID={props.bodyTestID}
          style={{ flexShrink: 1, minHeight: 0 }}
        >
          <View>{props.children}</View>
        </SmoothScroll>
      </If>

      <View
        testID={props.actionsTestID}
        style={{
          ...row,
          flexShrink: 0,
          flexWrap: "wrap",
          gap: space[4],
          paddingHorizontal: space[12],
          paddingTop: separate() ? space[8] : 0,
          paddingBottom: space[12],
          borderTopWidth: separate() ? border.hair : 0,
          borderColor: c().border,
        }}
      >
        {props.actions}
      </View>
    </View>
  );
}
