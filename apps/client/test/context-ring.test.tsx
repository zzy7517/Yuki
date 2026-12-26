import { expect, test } from "nsh/test";
import { crossfade } from "../src/ui/progress-ring";

// The context ring's change of reading (pure): which two arcs a change draws, and which way the
// longer one fades. The ring itself is one image drawn from the reading, so an arc is not a style
// the engine transitions; two arcs, one under the other, are (docs/DESIGN.md §12).

test("a reading that grows fades the longer arc in over the shorter one", () => {
  expect(crossfade(0.2, 0.5)).toEqual({ under: 0.2, over: 0.5, fade: [0, 1] });
});

test("a reading that shrinks fades the longer arc out, leaving the shorter one", () => {
  expect(crossfade(0.5, 0.1)).toEqual({ under: 0.1, over: 0.5, fade: [1, 0] });
});

test("a reading that does not change draws one arc and fades nothing", () => {
  const still = crossfade(0.4, 0.4);
  expect(still.under).toBe(0.4);
  expect(still.over).toBe(0.4);
});

test("neither arc travels: the shorter one is under the longer one, and both end where the reading is", () => {
  for (const [from, to] of [
    [0, 0.75],
    [0.75, 0.1],
    [0.3, 0.6],
    [1, 0],
  ] as const) {
    const { under, over, fade } = crossfade(from, to);
    // The shorter arc is drawn whole, whatever the change; nothing of it is faded.
    expect(under).toBe(Math.min(from, to));
    // The longer one ends as it began: in as the reading grew, out as it shrank.
    expect(fade).toEqual(to > from ? [0, 1] : [1, 0]);
    // What shows at rest is the new reading: the one that stays (grew) or the one left (shrank).
    expect(to > from ? over : under).toBe(to);
  }
});
