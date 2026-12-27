import {
  type Easing,
  type KeyframeValue,
  type MotionSpec,
  type ViewStyle,
  createMotion,
  LayoutAnimation,
  reduceMotion,
  signal,
} from "nsh";

import { space } from "./tokens";

// The app's motion, said once (#378, #379 and #380 share this file): every duration, curve and
// distance something moves or waits by is here, beside what it is for. Durations are
// milliseconds, distances points. When the user asks for less motion, NSH lands every motion
// where it ends at once: nothing here plays then.

export const motion = {
  /** A wait shorter than this shows nothing: a spinner or a skeleton appears only once a wait
   * has lasted this long (#380). */
  reveal: 300,
  /** A spinner or a skeleton that appeared stays at least this long, so it never flashes. */
  minShown: 500,
  /** One turn of a continuous indeterminate spinner. */
  spin: 800,
  /** Action-icon spin (SpinningIcon): accelerates over the first 18%, sustains at ~600°/s,
   * decelerates over the last 18%, minimum 640 ms for one full turn, landing on a whole turn. */
  spinAction: {
    rampMs: 120,
    rampDeg: 36,
    sustainFirstMs: 480,
    sustainNextMs: 540,
    finishLinearMs: 60,
    minTurnMs: 640,
  },
  /** Keep navigation and overlays anchored. Larger sheets take a little longer. */
  dialogIn: { phone: 240, window: 180 },
  dialogOut: { phone: 180, window: 120 },
  pageIn: 180,
  pageOut: 120,
  menuIn: 160,
  menuOut: 110,
  /** How much smaller a popup menu starts than it ends. */
  menuScale: 0.96,
  /** Rows making way as a group or a parent folds or unfolds, within the screen: the rows that
   * stay move over all of it, the rows that come fade in over its second half and the rows that
   * go fade out over its first 30%. */
  fold: 180,
  /** Rows making way for other rows in a list, as one comes, goes or moves (a chat list, a
   * board's column, an inbox, a table): the rows that stay move over all of it, the rows that
   * come fade in over its second half and the rows that go fade out over its first 30%. */
  reflow: 220,
  /** Rows coming back one after another (an undo of a few): each one lands this long after the
   * one before it, and all of them within `undoSpread`. */
  reflowStagger: 36,
  /** The longest an undo of several rows takes to bring them all back. */
  undoSpread: 400,
  /** The picked one of a set (a tab, a segment) moving to what was picked instead: the mark
   * slides there, or, where its width is not known, the two fade through each other. */
  swap: 220,
  /** The one leaving as two contents cross-fade, and the one coming in: a chosen tab's content,
   * a page, a chat, a task. The way out is quicker than the way in. */
  crossOut: 80,
  crossIn: 160,
  /** A page, a chat or a task taking the place of another on a desktop or a tablet: it fades in
   * where it lands, and the old one is gone at once (nothing of it plays out). */
  pageSwap: 180,
  /** Slow, gentle vertical cross-transition for ambient bottom-bar carousels (e.g.
   * SubscriptionBar rotating across execution hosts): the outgoing row glides away over `exit`
   * while the incoming row glides smoothly into place over `enter`. */
  carousel: { enter: 500, exit: 280, shift: space[12] },
  /** A tick that lands in a checkbox or a switch, or the switch's knob moving across. */
  check: 160,
  /** A count that appears beside something (an unread badge), and the mark of a chosen thing. */
  badge: 160,
  /** A toast: it comes in from its own edge as it fades in, and leaves quicker than it came. */
  toastIn: 200,
  toastOut: 150,
  /** How far a toast travels off its edge as it fades: a nudge, not a journey. */
  toastShift: space[8],
  /** A reading that changes in place over a longer arc (the context ring filling). */
  ring: 300,
  /** A field's error appearing: the line, the words under it, and the wash over the field. */
  error: 160,
  /** A jump briefly marks the target before returning to its resting surface. */
  highlight: { hold: 1200, fade: 220 },
  /** The pointer coming on something that takes clicks: the ground of a row, the fill and the
   * line of a button. Shorter than a movement, so it reads as the view answering the pointer. */
  hover: 90,
  /** The same view pressed, over the hover it is already under. */
  press: 90,
  /** A scroll bar (`components/scrollbar.ts`): it fades in as its view scrolls, stays `idle`
   * after the last scroll, drag or hover, and fades away slower than it came. */
  scrollbar: { idle: 1200, enter: 120, exit: 320 },
  /** How far a dialog, sheet, drawer or page travels while it fades. */
  shift: space[16],
  /** In and out of a screen: `cubic-bezier(.32,.72,0,1)`, the spec's opening curve. */
  open: [0.32, 0.72, 0, 1] as Easing,
  /** Going away: eases in, so it leaves quickly once it starts. */
  close: [0.32, 0, 0.67, 0] as Easing,
  /** Fade in the new avatar in the editor. */
  avatarFade: 120,
  /** A rolling number (`RollingNumber`). Each digit's wheel springs to its new digit over about
   * `period` (critically damped, so it never passes it), on the engine; a digit the number gains
   * fades in and one it loses fades away over about `presence` (the number's width changes at
   * once); the digits that turn start `stagger` apart, the ones first; a digit fades out `fade`
   * em (not points) past the wheel's edge. `appear` is the fade of the number coming in, and of a
   * mark beside it (the `≈` of an estimate). */
  counter: { period: 240, presence: 300, stagger: 40, fade: 0.3, appear: 120 },
} as const;

/** Where something comes from as it fades in: below (a dialog, a sheet), the trailing edge (a
 * drawer, a page pushed in) or the leading edge (the page under it, coming back). */
export type MotionFrom = "below" | "end" | "start";

/** The channel `from` moves along and where it starts on it. */
function away(
  from: MotionFrom,
): readonly ["translateY" | "translateX", number] {
  const channel = from === "below" ? "translateY" : "translateX";
  return [channel, from === "start" ? -motion.shift : motion.shift] as const;
}

/** Fades in while moving `motion.shift` into place from `from`. */
export function fadeIn(from: MotionFrom, duration: number): MotionSpec {
  const [channel, start] = away(from);
  return {
    keyframes: { opacity: [0, 1], [channel]: [start, 0] },
    duration,
    easing: motion.open,
  };
}

/** The way back: fades out while moving toward `from`. */
export function fadeOut(from: MotionFrom, duration: number): MotionSpec {
  const [channel, end] = away(from);
  return {
    keyframes: { opacity: [1, 0], [channel]: [0, end] },
    duration,
    easing: motion.close,
  };
}

/**
 * A popup menu growing out of its trigger's corner and going back into it, as a popup's
 * `popupStyle` (its transition), `popupStartingStyle` and `popupEndingStyle`: `align` is the
 * trigger's edge the menu lines up with. With less motion asked for it has none of them: it comes
 * and goes at once, as before.
 */
export function menuMotion(align: "start" | "end", reduced: boolean) {
  if (reduced) {
    return { style: {}, starting: undefined, ending: undefined };
  }
  const closedStyle: ViewStyle = {
    opacity: 0,
    transform: [{ translateY: -space[4] }, { scale: motion.menuScale }],
  };
  return {
    style: {
      transformOrigin: align === "end" ? "top right" : "top left",
      transitionProperty: "opacity, transform",
      transitionDuration: motion.menuIn,
      transitionTimingFunction: curve(motion.open),
    } satisfies ViewStyle,
    starting: closedStyle,
    ending: {
      ...closedStyle,
      transitionDuration: motion.menuOut,
      transitionTimingFunction: curve(motion.close),
    } satisfies ViewStyle,
  };
}

/** A curve as a style's `cubic-bezier()`. */
export function curve(points: Easing): `cubic-bezier(${string})` {
  return `cubic-bezier(${(points as number[]).join(", ")})` as const;
}

/** What a pointer's feedback changes: a view's ground, and its lines. */
const feedback = "background-color, border-color, outline-color";

/**
 * How a view the pointer can come on and press answers it, for the view's own `style`: its ground
 * and its lines fade over `motion.hover` when a pointer comes on it, a press on it or the pointer
 * leaving. A pressed state says `pressFade` on top. With less motion asked for nothing fades, and
 * the state is the state at once. A view with neither a hover nor a pressed style needs it not.
 */
export function hoverFade(): ViewStyle {
  if (reduceMotion()) {
    return {};
  }
  return {
    transitionProperty: feedback,
    transitionDuration: motion.hover,
    transitionTimingFunction: curve(motion.open),
  };
}

/**
 * The chosen one of a set taking its mark, and the one it was taken from losing it, for the
 * chosen thing's own `style`: a tab, a segment, a phone's tab. The engine lays every view out
 * itself and gives the app no place to slide a mark from one thing to another, so the two
 * cross-fade instead: the one losing the mark over `motion.crossOut`, the one taking it over
 * `motion.crossIn`. With less motion asked for the mark is on the other one at once.
 */
export function chosenFade(chosen: boolean): ViewStyle {
  if (reduceMotion()) {
    return {};
  }
  return {
    transitionProperty: "background-color, border-color, color, outline-color",
    transitionDuration: chosen ? motion.crossIn : motion.crossOut,
    transitionTimingFunction: curve(motion.open),
  };
}

/**
 * A pressed state's `style` (`activeStyle`): what it becomes, over `motion.press`. Its `transitionProperty` is said again, so that a state style alone (a
 * view whose own style has no fade) still fades nothing else.
 */
export function pressFade(style: ViewStyle): ViewStyle {
  if (reduceMotion()) {
    return style;
  }
  return {
    ...style,
    transitionProperty: feedback,
    transitionDuration: motion.press,
    transitionTimingFunction: curve(motion.open),
  };
}

/**
 * Rows making way over `duration`: the ones that stay move to their new places (ease in and
 * out, as moves within a screen do), the ones that come fade in once the others have mostly
 * moved, and the ones that go fade out first. The engine lands every motion at once when less
 * motion is asked for, so the change is the change with no frames of its own.
 */
function makingWay(duration: number): void {
  if (reduceMotion()) {
    return;
  }
  LayoutAnimation.configureNext({
    duration,
    update: { type: "easeInEaseOut" },
    create: {
      type: "easeInEaseOut",
      property: "opacity",
      duration: duration / 2,
      delay: duration / 2,
    },
    delete: {
      type: "easeInEaseOut",
      property: "opacity",
      duration: duration * 0.3,
    },
  });
}

/**
 * Call just before folding or unfolding a group or a parent: the height, the content and the
 * arrow move together (`Disclosure`).
 */
export function foldNext(): void {
  makingWay(motion.fold);
}

/**
 * Call just before a list changes which rows it has, or where they are: a row comes, goes or
 * moves, and the rows around it make way (`motion.reflow`). A chat list, a board's column, an
 * inbox, a table of members or settings rows. Not a conversation's timeline: it keeps what is
 * being read where it is (§12), and never moves it for a change of its own.
 */
export function reflow(): void {
  makingWay(motion.reflow);
}

/**
 * A change of several rows coming back one after another (an undo of a few): `step` puts one of
 * them back, `reflow` runs before each, and each waits `motion.reflowStagger` after the one
 * before, all within `motion.undoSpread`. With less motion asked for they all land at once.
 */
export async function reflowSteps(
  count: number,
  step: (index: number) => void,
): Promise<void> {
  if (reduceMotion() || count <= 1) {
    reflow();
    for (let index = 0; index < count; index++) {
      step(index);
    }
    return;
  }
  const gap = Math.min(
    motion.reflowStagger,
    (motion.undoSpread - motion.reflow) / (count - 1),
  );
  for (let index = 0; index < count; index++) {
    reflow();
    step(index);
    if (index < count - 1) {
      await new Promise((resolve) => {
        setTimeout(resolve, gap);
      });
    }
  }
}

/** A backdrop behind a dialog fading in or out. */
export function fade(to: 0 | 1, duration: number): MotionSpec {
  return {
    keyframes: { opacity: to ? [0, 1] : [1, 0] },
    duration,
    easing: to ? motion.open : motion.close,
  };
}

/**
 * A motion a view takes only while it plays. At rest the view has no opacity or transform of its
 * own: a bound one, even at rest, makes a browser draw the view's text in a layer of its own
 * (greyscale, not subpixel), so the screen would not be as it was without motion. `style()` is
 * what to spread into the view's style; `play` runs a motion (a new one interrupts the last) and
 * resolves once it ends.
 */
export function passing() {
  const moving = createMotion();
  const playing = signal(false);
  let runs = 0;
  return {
    style: (): ViewStyle => (playing() ? moving.style : {}),
    async play(
      spec: MotionSpec,
      afterMount = false,
    ): Promise<{ finished: boolean }> {
      const run = ++runs;
      if (afterMount && !reduceMotion()) {
        // What comes in with a page that mounts (a conversation, a task) waits at its first
        // frame until the mount is done: a heavy mount would otherwise take the first part of
        // the motion before a frame of it is drawn.
        for (const [channel, frames] of Object.entries(spec.keyframes)) {
          const first = (frames as KeyframeValue[])[0];
          if (typeof first === "number") {
            moving[channel as "opacity"].set(first);
          }
        }
        playing.set(true);
        await new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
        if (run !== runs) {
          return { finished: false };
        }
      }
      playing.set(true);
      const result = await moving.play(spec);
      if (run === runs) {
        playing.set(false);
      }
      return result;
    },
    /** How far in it is (its opacity): 1 at rest. */
    async shown(): Promise<number> {
      if (!playing()) {
        return 1;
      }
      const value = await moving.opacity.getValue();
      return value;
    },
  };
}

interface PageTransition {
  style(): ViewStyle;
  under(): boolean;
  leaving(): boolean;
  enter(): Promise<void>;
  leave(): Promise<void>;
  swap(from: MotionFrom): void;
  settle(): void;
}

/**
 * A page pushed over another on a phone (a conversation over the chat list, a task over the page
 * it opened from, Settings): it comes in over the page under it and goes back off it, so the
 * page under is drawn through the move instead of a blank frame. Its owner draws the page under
 * while `under()` (as it comes in) and itself while `leaving()` (as it goes, taking no presses
 * then), and spreads `style()` into the pushed page's layer, which is opaque.
 *
 * Going back mid-way starts from where it got to; `settle()` drops what is moving (a tab change
 * changes at once). With less motion asked for NSH lands each move at once, so the page under is
 * there for no frame longer.
 */
export function pushed(): PageTransition {
  const moving = passing();
  const under = signal(false);
  const leaving = signal(false);
  let runs = 0;
  return {
    style: moving.style,
    under: (): boolean => under(),
    leaving: (): boolean => leaving(),
    /** It came in over the page under it. */
    async enter(): Promise<void> {
      const run = ++runs;
      leaving.set(false);
      under.set(true);
      await moving.play(fadeIn("end", motion.pageIn), true);
      if (run === runs) {
        under.set(false);
      }
    },
    /** It goes back off the page under it. */
    async leave(): Promise<void> {
      const run = ++runs;
      under.set(false);
      leaving.set(true);
      const from = await moving.shown();
      if (run !== runs) {
        return;
      }
      await moving.play({
        keyframes: {
          opacity: [from, 0],
          translateX: [motion.shift * (1 - from), motion.shift],
        },
        duration: motion.pageOut * from,
        easing: motion.close,
      });
      if (run === runs) {
        leaving.set(false);
      }
    },
    /** Another page took its place within it: that one comes in from `from`. */
    swap(from: MotionFrom): void {
      ++runs;
      under.set(false);
      leaving.set(false);
      void moving.play(fadeIn(from, motion.pageIn), true);
    },
    settle(): void {
      ++runs;
      under.set(false);
      leaving.set(false);
    },
  };
}
