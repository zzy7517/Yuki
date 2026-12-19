import type { JSX } from "nsh";
import { reduceMotion, signal, View } from "nsh";
import { colors, focusRing, Label, row } from "../../components";
import { canHover, touchSlop } from "../../components/menu";
import { motion, curve } from "../../components/motion";
import { shownWhile } from "../../components/pending";
import { Spinner } from "../../components/spinner";
import { classic, corner, Skin } from "../../components/window-style";
import { control, icon, opacity, shadow, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";

export const answerWidth = 400;

/** Share in-flight answers across the transcript, task panel and inbox of this host. */
const submissions = new WeakMap<ReturnType<typeof useHost>, Set<string>>();
export function questionSubmission(id: () => string) {
  const host = useHost();
  const key = signal("");
  async function submit<T>(
    action: string,
    work: () => Promise<T>,
  ): Promise<T | undefined> {
    const pending = submissions.get(host) ?? new Set<string>();
    const question = id();
    if (pending.has(question)) {
      return;
    }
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
  return { submit, key, busy: (): boolean => !!key() };
}

export function Choice(props: {
  hint?: string;
  label: string;
  selected?: boolean;
  quiet?: boolean;
  disabled?: boolean;
  busy?: boolean;
  onPress: () => void;
}): JSX.Element {
  const skin = Skin();
  const c = colors();
  const interactive = (): boolean => !props.disabled && !props.busy;
  const waiting = shownWhile(() => !!props.busy);
  const tone = (): "ink" | "buttonInk" | "muted" =>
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
        if (interactive()) {
          props.onPress();
        }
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
        height: control.md,
        paddingHorizontal: space[12],
        borderWidth: 1,
        borderColor: props.selected
          ? c().ink
          : props.quiet
            ? c().border
            : c().strong,
        // A control's box, as a button's (DESIGN §7).
        borderRadius: corner(skin(), "md"),
        backgroundColor: props.selected ? c().ink : "transparent",
        opacity: props.disabled ? opacity.disabled : 1,
        cursor: interactive() ? "pointer" : "default",
      }}
    >
      <Label
        variant="caption"
        tone={tone()}
        style={{ opacity: waiting() ? 0 : 1 }}
      >
        {props.label}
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
export function flashQuestion(id: string): void {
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
  agentId: string | null;
  children: JSX.Element;
}): JSX.Element {
  const skin = Skin();
  const c = colors();
  const host = useHost();
  const name = (): string => host.agent(props.agentId)?.name ?? uiText("agent");
  return (
    <View
      testID={props.testID}
      style={{
        borderWidth: 1,
        borderColor: c().strong,
        // A card on the page, as the composer's box under it is (DESIGN §7, §8); its corner
        // cuts the header band.
        borderRadius: corner(skin(), "lg"),
        overflow: "hidden",
        boxShadow: classic(skin()) ? undefined : shadow().card,
        // A jump from the strip above the transcript lights the card up for a moment.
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

      {props.children}
    </View>
  );
}
