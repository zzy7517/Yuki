import {
  Toast,
  hoverFade,
  motion,
  passing,
  StatusDot,
  Label,
  colors,
  focusRing,
  row,
  textFaces,
  radius,
  shadow,
  border,
  space,
  weight,
} from "../ui";
import { floatingGlass } from "../ui/glass";
import {
  type Accessor,
  type MotionSpec,
  effect,
  reduceMotion,
  signal,
  untracked,
  View,
  type JSX,
} from "nsh";

import { uiText } from "../i18n";

const toastWidth = 356;

// A short app-wide note that goes by itself ("Copied", "Updated to 0.9.1"). Rendered inside the
// unified `NotificationHost` overlay so it always stays above every dialog and backdrop.

type ToastTone = "green" | "blue" | "warning" | "red";

interface ToastNote {
  title: string;
  body?: string;
  tone?: ToastTone;
  /** How long the toast stays in ms, its way out included: the newest is gone this long after it
   * came. Defaults to 3000 ms for short confirmations, and 6000 ms when an `action` (e.g. Undo)
   * or `body` detail is present. */
  duration?: number;
  /** One thing to do about it, after the text ("Undo"); pressing it also dismisses the toast. */
  action?: { label: string; onPress: () => void };
}

interface Shown extends ToastNote {
  id: number;
}

/** Short action-confirmation duration. */
const TOAST_SHORT_MS = 3000;
/** Longer duration when the user can act on the toast (Undo) or read a detail line. */
const TOAST_LONG_MS = 6000;
/** How long a toast stays when what it did can be taken back from it (archiving a group, removing a theme). */
export const undoMs = 5000;

// A toast comes down from its own edge (the top, where the stack stands) over `motion.toastIn`,
// and leaves back up it over `motion.toastOut`: it fades as it goes, never moving anything else.
// A toast the user sends away (its body, its Undo, its Retry) is gone at once: a press answers in
// the press, and the one thing to do about a toast is not something to wait on.

/** It coming in, from above the stack by `motion.toastShift` (`motion.toastIn`). */
const arriving: MotionSpec = {
  keyframes: { opacity: [0, 1], translateY: [-motion.toastShift, 0] },
  duration: motion.toastIn,
  easing: motion.open,
};

/** It going back up that edge (`motion.toastOut`), quicker than it came. */
const departing: MotionSpec = {
  keyframes: { opacity: [1, 0], translateY: [0, -motion.toastShift] },
  duration: motion.toastOut,
  easing: motion.close,
};

const toasts = signal<Shown[]>([]);
/** The toasts whose time is up: each fades out over `motion.toastOut` and is gone then. */
const going = signal<ReadonlySet<number>>(new Set());
let nextId = 0;

function dismiss(id: number): void {
  toasts.update((all) => all.filter((toast) => toast.id !== id));
  going.update((all) => {
    if (!all.has(id)) {
      return all;
    }
    const next = new Set(all);
    next.delete(id);
    return next;
  });
}

/** It has had its time: it goes over `motion.toastOut` before it is taken away. */
function timeUp(id: number): void {
  going.update((all) => new Set(all).add(id));
}

/** Shows a toast over whatever is open; it goes after its duration or on a press. */
export function showToast(note: ToastNote): void {
  const id = ++nextId;
  const duration =
    note.duration ??
    (note.action || (note.body !== undefined && note.body !== "")
      ? TOAST_LONG_MS
      : TOAST_SHORT_MS);
  // At most three: the newest last, nearest the edge.
  toasts.update((all) => [...all.slice(-2), { ...note, id }]);
  // Its time is the time it says; its way out is after that (`motion.toastOut`), so it is whole
  // for as long as it promised and then leaves over that. With less motion asked for it is there
  // its whole time and then gone.
  // eslint-disable-next-line e18e/prefer-timer-args -- NSH's test clock drops setTimeout's extra arguments.
  setTimeout(() => {
    timeUp(id);
  }, duration);
  // eslint-disable-next-line e18e/prefer-timer-args -- NSH's test clock drops setTimeout's extra arguments.
  setTimeout(
    () => {
      dismiss(id);
    },
    duration + (reduceMotion() ? 0 : motion.toastOut),
  );
}

/** Whether any toast is currently visible. */
export function hasToasts(): boolean {
  return toasts().length > 0;
}

/** Pure presentational stack of active toasts, positioned by `NotificationHost`. */
export function ToastStack(props: { phone: () => boolean }): JSX.Element {
  return (
    <If when={toasts().length > 0}>
      <View
        accessibilityLiveRegion="polite"
        style={{
          alignItems: props.phone() ? "stretch" : "center",
          gap: space[8],
          pointerEvents: "box-none",
        }}
      >
        <Each of={toasts()} key={(toast) => toast.id}>
          {(toast) => (
            <ToastRow toast={toast} phone={props.phone} going={going} />
          )}
        </Each>
      </View>
    </If>
  );
}

/** One toast: a note, its dot and the one thing to do about it. It comes in and goes out on its
 * own (`motion.toastIn`, `motion.toastOut`); the thing to do is drawn as it is, and taken at
 * once. */
function ToastRow(props: {
  toast: Accessor<Shown>;
  phone: () => boolean;
  going: Accessor<ReadonlySet<number>>;
}): JSX.Element {
  const c = colors();
  const type = textFaces();
  const moving = passing();
  const close = (): void => {
    dismiss(props.toast().id);
  };
  // It comes in as it is made, its first frame before the mount is drawn.
  effect(() => {
    if (untracked(() => reduceMotion())) {
      return;
    }
    void moving.play(arriving, true);
  });
  // Its time is up: it goes over `motion.toastOut`, and the timer that gave it its time takes it
  // away as that ends.
  effect(() => {
    if (!props.going().has(props.toast().id)) {
      return;
    }
    if (untracked(() => reduceMotion())) {
      return;
    }
    void moving.play(departing);
  });
  return (
    <View
      testID="toast"
      onPress={close}
      style={{
        width: props.phone() ? "100%" : toastWidth,
        maxWidth: "100%",
        cursor: "pointer",
        pointerEvents: "auto",
        borderRadius: radius.lg,
        borderWidth: border.hair,
        borderColor: c().border,
        boxShadow: shadow().float,
        ...floatingGlass(c()),
        ...moving.style(),
      }}
    >
      <Toast
        role="alert"
        accessibilityLiveRegion="assertive"
        onDismissRequest={close}
        accessibilityLabel={[props.toast().title, props.toast().body]
          .filter(Boolean)
          .join(". ")}
        accessibilityHint={uiText("dismiss")}
        style={{
          display: "flex",
          ...row,
          alignItems: "flex-start",
          width: "100%",
          gap: space[8],
          paddingVertical: space[12],
          paddingHorizontal: space[16],
          borderWidth: 0,
          boxShadow: "none",
          backgroundColor: "transparent",
        }}
      >
        <View
          style={{
            height: type("small").line,
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <StatusDot
            testID="toast-dot"
            color={c()[props.toast().tone ?? "green"]}
          />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <Label variant="small" weight={weight.regular}>
            {props.toast().title}
          </Label>
          <If when={props.toast().body}>
            {(body) => (
              <Label variant="small" tone="mutedInk">
                {body()}
              </Label>
            )}
          </If>
        </View>
        <If when={props.toast().action}>
          {(action) => (
            <View
              role="button"
              accessibilityLabel={action().label}
              onPress={() => {
                dismiss(props.toast().id);
                action().onPress();
              }}
              hoverStyle={{ backgroundColor: c().selectedSoft }}
              focusVisibleStyle={focusRing(c())}
              style={{
                alignSelf: "center",
                paddingHorizontal: space[8],
                paddingVertical: space[4],
                borderRadius: radius.md,
                cursor: "pointer",
                ...hoverFade(),
              }}
            >
              <Label variant="small" weight={weight.strong}>
                {action().label}
              </Label>
            </View>
          )}
        </If>
      </Toast>
    </View>
  );
}
