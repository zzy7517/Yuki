import type { ScrollEvent, ScrollRef, WheelEvent } from "nsh";
import { smoothScrollProps } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, test } from "nsh/test";

const wheel: WheelEvent = {
  position: { x: 0, y: 0 },
  pagePosition: { x: 0, y: 0 },
  delta: { x: 0, y: 1 },
  deltaMode: "lines",
  modifiers: {
    control: false,
    alt: false,
    shift: false,
    platform: false,
    altGraph: false,
  },
};
const scrollEvent: ScrollEvent = {
  offset: { x: 0, y: 20 },
  contentSize: { width: 100, height: 400 },
  size: { width: 100, height: 200 },
  zoomScale: 1,
};
const node: ScrollRef = {
  focus() {},
  blur() {},
  clearSelection() {},
  selectAll() {},
  async measure() {
    return null;
  },
  reveal() {},
  animateLayout() {},
  scrollTo() {},
  zoomTo() {},
  scrollToEnd() {},
};

function fakeGlide() {
  const calls: string[] = [];
  return {
    calls,
    glide: {
      ref: () => calls.push("ref"),
      onWheel: () => calls.push("wheel"),
      onScroll: () => calls.push("scroll"),
      scrollEventThrottle: 16,
    },
  };
}

test("off Windows a smooth scroll adds nothing to Scroll", () => {
  expect(smoothScrollProps({ style: { flexGrow: 1 } }, {})).toBeUndefined();
});

test("on Windows the wheel goes to a view inside, never to the Scroll", () => {
  const { glide } = fakeGlide();
  const added = expectPresent(smoothScrollProps({}, glide));
  expect(typeof added.onWheel).toBe("function");
  expect(typeof added.scroll.onScroll).toBe("function");
  expect(typeof added.scroll.ref).toBe("function");
  expect(added.scroll.scrollEventThrottle).toBe(16);
  expect(added.scroll.onWheel).toBeUndefined();
});

test("the glide runs first, then the handlers and ref the caller gave", () => {
  const { glide, calls } = fakeGlide();
  const props = {
    ref: () => calls.push("own ref"),
    onWheel: () => calls.push("own wheel"),
    onScroll: () => calls.push("own scroll"),
  };
  const added = expectPresent(smoothScrollProps(props, glide));
  const { ref, onScroll } = added.scroll;
  if (typeof ref !== "function") {
    throw new TypeError("Expected a scroll ref callback");
  }
  ref(node);
  added.onWheel(wheel);
  expectPresent(onScroll)(scrollEvent);
  expect(calls).toEqual([
    "ref",
    "own ref",
    "wheel",
    "own wheel",
    "scroll",
    "own scroll",
  ]);
});

test("without handlers of its own it still glides", () => {
  const { glide, calls } = fakeGlide();
  const added = expectPresent(smoothScrollProps({}, glide));
  added.onWheel(wheel);
  expectPresent(added.scroll.onScroll)(scrollEvent);
  expect(calls).toEqual(["wheel", "scroll"]);
});
