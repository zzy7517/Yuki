import { dotSize } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import {
  type LinearStatusKind,
  linearStatusSvg,
} from "../src/components/status-dot";
import { dotFace } from "../src/ui/status-dot";

const fixture = "./fixtures/status-dot.tsx";

test("failure takes priority over running and stays readable at small sizes", () => {
  expect(dotFace({ failed: true, running: true, size: dotSize })).toBe("cross");
  expect(dotFace({ failed: true, size: 4 })).toBe("disc");
  expect(dotFace({ running: true, size: dotSize })).toBe("ring");
  expect(dotFace({ size: dotSize })).toBe("disc");
});

test("linearStatusSvg renders 1.5px linear SVG glyphs for every rail status kind", () => {
  const kinds: LinearStatusKind[] = [
    "running",
    "review",
    "question",
    "failed",
    "blocked",
    "queued",
    "paused",
    "stopped",
    "todo",
    "done",
    "cancelled",
  ];
  for (const kind of kinds) {
    const svg = decodeURIComponent(linearStatusSvg(kind, "#5aa8f5"));
    expect(svg).toContain('viewBox="0 0 16 16"');
    expect(svg).toContain("#5aa8f5");
  }
});

test("a status mark renders as a 1.5px linear SVG glyph at standard sizes; tiny marks stay filled", async () => {
  const app = await open(fixture, { width: 400, height: 200 });
  expect(app.viewStyle("id:disc")?.backgroundColor).toBeUndefined();
  expect(app.viewStyle("id:cross")?.backgroundColor).toBeUndefined();
  expect(app.viewStyle("id:small")?.backgroundColor).toBe("#c61623ff");
});

for (const reducedMotion of [false, true]) {
  test(`a running mark keeps its space and contrast (reducedMotion=${reducedMotion})`, async () => {
    const app = await open(fixture, {
      width: 400,
      height: 200,
      reducedMotion,
      clock: {},
    });
    const mark = "id:running";
    const before = app.layout(mark);
    expect(app.viewStyle(mark)?.backgroundColor).toBeUndefined();
    await expectPresent(app.clock).runFor(800);
    expect(app.viewStyle(mark)?.opacity ?? 1).toBe(1);
    await app.press("label:Be still");
    expect(app.viewStyle(mark)?.backgroundColor).toBeUndefined();
    expect(app.layout(mark)?.width).toBe(before?.width);
  });
}
