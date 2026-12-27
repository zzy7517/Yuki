import {
  type TextStyle,
  cleanup,
  computed,
  createAnimatedValue,
  effect,
  reduceMotion,
  signal,
  untracked,
  View,
  type JSX,
} from "nsh";
import {
  type TextFace,
  type TextVariant,
  type light,
  textFaces,
} from "./theme";

import { motion } from "./motion";
import { Label } from "./text";

// The wheels turn on the engine (docs/DESIGN.md §12): each wheel's position is an animated value
// on a spring, and each digit's place and fade are nodes derived from it, so nothing runs per
// frame in the app for as long as a number keeps changing. The app only says where a wheel turns
// to, and when; the engine keeps a turning wheel's speed when its target changes under it.

/** `x` brought into [-5, 5): how far a digit is from a wheel's position, the short way round. */
export function wrap(x: number): number {
  return ((((x + 5) % 10) + 10) % 10) - 5;
}

const mod10 = (x: number): number => ((x % 10) + 10) % 10;

/** How many digits a wheel turns from `from` to `to`: forward (up) or backward (down) round the
 * ring, never the other way; 0 when they are the same. */
export function turn(from: number, to: number, up: boolean): number {
  const forward = mod10(to - from);
  if (forward === 0) {
    return 0;
  }
  return up ? forward : forward - 10;
}

/** One digit of a rolling number: the wheel at `place` (0 for the ones), turning to `target` (a
 * digit count that keeps growing or shrinking as the wheel turns, not only 0–9) once `delay` has
 * passed, and whether its place is shown (`present`). */
export interface Wheel {
  place: number;
  target: number;
  /** How long to wait before turning to `target`: the ones at once, each higher place
   * `motion.counter.stagger` later. */
  delay: number;
  present: 0 | 1;
  /** The number has just gained this place: its digit fades in from nothing. */
  entering: boolean;
}

/** Wheels showing `value` at rest, the highest place first. */
export function wheelsAt(value: number): Wheel[] {
  const digits = String(value);
  return [...digits].map((digit, index) => ({
    place: digits.length - 1 - index,
    target: Number(digit),
    delay: 0,
    present: 1 as const,
    entering: false,
  }));
}

/**
 * Where the wheels turn to for `to` from `from`, the highest place first: every digit that
 * changes turns the way the value went (up when it grew, down when it shrank) straight to its new
 * digit, the ones first and each higher one `motion.counter.stagger` later. A wheel still turning
 * only changes where it is going. A place `to` gains comes in from nothing as the number grows;
 * one it loses fades away, and stays in the list until it has. A wheel that is told something
 * new is a new object, so the row that draws it follows; one told the same as before is the same
 * object, and its row is left alone.
 */
export function retarget(wheels: Wheel[], from: number, to: number): Wheel[] {
  const up = to > from;
  const digits = String(to);
  const byPlace = new Map(wheels.map((wheel) => [wheel.place, wheel]));
  const places = Math.max(digits.length, ...wheels.map((w) => w.place + 1));
  const next: Wheel[] = [];
  let rank = 0;
  for (let place = 0; place < places; place++) {
    const had = byPlace.get(place);
    const shown = place < digits.length;
    const present = shown ? 1 : 0;
    const digit = shown ? Number(digits[digits.length - 1 - place]) : 0;
    const steps = had ? turn(mod10(had.target), digit, up) : digit;
    if (had && steps === 0 && had.present === present && had.delay === 0) {
      next.unshift(had);
      continue;
    }
    const wheel: Wheel = had
      ? { ...had, entering: false }
      : { place, target: 0, delay: 0, present: 1, entering: true };
    wheel.target += steps;
    wheel.delay = steps !== 0 ? rank++ * motion.counter.stagger : 0;
    wheel.present = present;
    next.unshift(wheel);
  }
  return next;
}

/** A spring that settles in about `period` milliseconds without passing its target: critically
 * damped, in `Animated.spring`'s `stiffness`, `damping` and `mass`. */
function settlesIn(period: number): {
  stiffness: number;
  damping: number;
  mass: number;
} {
  const omega = (2 * Math.PI) / (period / 1000);
  return { stiffness: omega * omega, damping: 2 * omega, mass: 1 };
}
const rollSpring = settlesIn(motion.counter.period);
const fadeSpring = settlesIn(motion.counter.presence);

const ring = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

/**
 * A non-negative whole number whose digits roll like a counter's when it changes: each digit is
 * a 0–9 wheel springing to its new digit, the way the value went, the ones first. A digit the
 * number gains fades in, one it loses fades away; the number's width changes with the digit, at
 * once. Digits fade as they pass the wheel's edges, `motion.counter.fade` em beyond the line. It
 * first shows at its value, without turning; with less motion asked for, it changes at once.
 * Every digit is one monospace character wide, so the number's width moves only as digits come
 * and go.
 *
 * It is hidden from assistive technologies: the view around it labels the whole value.
 */
export function RollingNumber(props: {
  value: number;
  /** The text's role in the type scale (`caption`). */
  variant?: TextVariant;
  tone?: keyof typeof light;
}): JSX.Element {
  const faces = textFaces();
  const variant = (): TextVariant => props.variant ?? "caption";
  const face = (): TextFace => faces(variant());
  const wheels = signal<Wheel[]>([]);
  /** The value the wheels are at, or are turning to. */
  let shown = -1;
  wheels.set(wheelsAt(untracked(() => props.value)));
  shown = untracked(() => props.value);
  effect(() => {
    const value = props.value;
    if (value === shown) {
      return;
    }
    const from = shown;
    shown = value;
    wheels.set(retarget(untracked(wheels), from, value));
  });
  /** A wheel that faded away leaves the list. */
  const drop = (place: number): void => {
    wheels.update((all) => all.filter((wheel) => wheel.place !== place));
  };
  return (
    <View
      accessibilityElementsHidden
      style={{ flexDirection: "row", flexShrink: 0 }}
    >
      <Each of={wheels()} key={(wheel) => wheel.place}>
        {(wheel) => (
          <DigitWheel
            wheel={wheel}
            tone={props.tone}
            face={face}
            variant={variant}
            onGone={drop}
          />
        )}
      </Each>
    </View>
  );
}

/** One wheel: its position and presence on the engine, the ring of digits while it turns and
 * the one digit when it rests. */
function DigitWheel(props: {
  wheel: () => Wheel;
  tone?: keyof typeof light;
  face: () => TextFace;
  variant: () => TextVariant;
  onGone: (place: number) => void;
}): JSX.Element {
  const data = props.wheel;
  /** The wheel's position, in digits: 3.4 is a little past the 3. */
  const pos = createAnimatedValue(data().target);
  /** How much of its place it takes: a digit coming in grows from 0, one going fades to it. */
  const presence = createAnimatedValue(data().entering ? 0 : data().present);
  let shownPresence = data().entering ? 0 : data().present;
  const rolling = signal(false);
  const fading = signal(false);
  let runs = 0;
  let delay: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    const mine = ++runs;
    const target = data().target;
    const present = data().present;
    clearTimeout(delay);
    // Less motion asked for: the wheel is where it is going, at once.
    if (reduceMotion()) {
      pos.set(target);
      presence.set(present);
      rolling.set(false);
      fading.set(false);
      shownPresence = present;
      if (present === 0) {
        untracked(() => {
          props.onGone(data().place);
        });
      }
      return;
    }
    const currentTurn = (): void => {
      if (mine !== runs) {
        return;
      }
      rolling.set(true);
      void pos.spring(target, rollSpring).then(({ finished }) => {
        if (mine === runs && finished) {
          rolling.set(false);
        }
      });
    };
    if (data().delay > 0) {
      delay = setTimeout(currentTurn, data().delay);
    } else {
      currentTurn();
    }
    if (present !== shownPresence) {
      shownPresence = present;
      fading.set(true);
      void presence.spring(present, fadeSpring).then(({ finished }) => {
        if (mine !== runs || !finished) {
          return;
        }
        fading.set(false);
        // Faded away whole: its place is gone.
        if (present === 0) {
          props.onGone(data().place);
        }
      });
    }
  });
  cleanup(() => {
    runs++;
    clearTimeout(delay);
    void pos.stop();
    void presence.stop();
  });

  const glyph = (digit: () => number, style?: TextStyle): JSX.Element => (
    <Label variant={props.variant()} tone={props.tone} mono style={style}>
      {String(digit())}
    </Label>
  );
  // A digit fades out once it is half a line plus `fade` em from the middle, in lines.
  const reach = (): number =>
    0.5 + (motion.counter.fade * props.face().size) / props.face().line;
  const overhang = (): number => motion.counter.fade * props.face().size;
  /** Each digit's place and fade, derived from the wheel's position where they are drawn. */
  const offsets = computed(() => {
    const line = props.face().line;
    const edge = reach();
    return ring.map((digit) => {
      // wrap(digit - pos): the engine's modulo is never negative, so +5 first, as `wrap` does.
      const offset = pos.mul(-1).add(digit).add(5).mod(10).add(-5);
      return {
        translateY: offset.mul(line),
        opacity: offset.interpolate({
          inputRange: [-edge, 0, edge],
          outputRange: [0, 1, 0],
        }),
      };
    });
  });
  return (
    <View
      style={{
        // The wheel reaches `overhang` above and below the line, for the digits fading past its
        // edges, without making the line taller.
        marginVertical: -overhang(),
        paddingVertical: overhang(),
        overflow: "hidden",
        // A bound value, even at rest, would have the browser draw the text in a layer of its
        // own: the presence is bound only while it changes.
        ...(fading()
          ? { opacity: presence }
          : { opacity: data().present ? 1 : 0 }),
      }}
    >
      <If when={rolling()} else={glyph(() => mod10(Math.round(data().target)))}>
        {/* The wheel's size, from a digit of its own: the ring is placed over it. */}
        {glyph(() => 0, { opacity: 0 })}
        <Each of={offsets()}>
          {(offset, at) => (
            <View
              style={{
                position: "absolute",
                top: overhang(),
                left: 0,
                transform: [{ translateY: offset().translateY }],
                opacity: offset().opacity,
              }}
            >
              {glyph(() => ring[at()])}
            </View>
          )}
        </Each>
      </If>
    </View>
  );
}
