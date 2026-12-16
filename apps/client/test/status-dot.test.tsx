import { expect, open, test } from "nsh/test";
import { dotFace, dotSize } from "../src/components/status-dot";

const fixture = "./fixtures/status-dot.tsx";

test("failure takes priority over running and stays readable at small sizes", () => {
  expect(dotFace({ failed: true, running: true, size: dotSize })).toBe("cross");
  expect(dotFace({ failed: true, size: 4 })).toBe("disc");
  expect(dotFace({ running: true, size: dotSize })).toBe("ring");
  expect(dotFace({ size: dotSize })).toBe("disc");
});

test("a failure's dot is drawn as a cross, not a filled disc; a small one stays a disc", async () => {
  const app = await open(fixture, { width: 400, height: 200 });
  expect(app.viewStyle("id:disc")?.backgroundColor).toBe("#006cb5ff");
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
    await app.clock!.runFor(800);
    expect(app.viewStyle(mark)?.opacity ?? 1).toBe(1);
    await app.press("label:Be still");
    expect(app.viewStyle(mark)?.backgroundColor).toBe("#006cb5ff");
    expect(app.layout(mark)?.width).toBe(before?.width);
  });
}
