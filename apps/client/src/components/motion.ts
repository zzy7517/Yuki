import { signal } from "nsh";
import { fadeIn, motion, type MotionFrom, passing } from "../ui/motion";

export {
  chosenFade,
  curve,
  fade,
  fadeIn,
  foldNext,
  hoverFade,
  menuMotion,
  motion,
  passing,
  pressFade,
  reflow,
  reflowSteps,
} from "../ui/motion";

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
export function pushed() {
  const moving = passing();
  const under = signal(false);
  const leaving = signal(false);
  let runs = 0;
  return {
    style: moving.style,
    under: () => under(),
    leaving: () => leaving(),
    /** It came in over the page under it. */
    async enter() {
      const run = ++runs;
      leaving.set(false);
      under.set(true);
      await moving.play(fadeIn("end", motion.pageIn), true);
      if (run === runs) under.set(false);
    },
    /** It goes back off the page under it. */
    async leave() {
      const run = ++runs;
      under.set(false);
      leaving.set(true);
      const from = await moving.shown();
      if (run !== runs) return;
      await moving.play({
        keyframes: {
          opacity: [from, 0],
          translateX: [motion.shift * (1 - from), motion.shift],
        },
        duration: motion.pageOut * from,
        easing: motion.close,
      });
      if (run === runs) leaving.set(false);
    },
    /** Another page took its place within it: that one comes in from `from`. */
    swap(from: MotionFrom) {
      ++runs;
      under.set(false);
      leaving.set(false);
      void moving.play(fadeIn(from, motion.pageIn), true);
    },
    settle() {
      ++runs;
      under.set(false);
      leaving.set(false);
    },
  };
}
