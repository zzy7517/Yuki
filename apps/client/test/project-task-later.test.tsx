import { icon, opacity, space } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { palette } from "../src/components/theme";

const fixture = "./fixtures/project-task-later.tsx";
const side = "id:desktop-sidebar >> ";
const rgba = (hex: string) => `${hex.toLowerCase()}ff`;

async function sidebar(
  options: { scheme?: "light" | "dark"; locale?: string } = {},
) {
  const app = await open(fixture, {
    platform: "macos",
    width: 1440,
    height: 900,
    locale: options.locale ?? "en-US",
    colorScheme: options.scheme ?? "dark",
  });
  await app.waitFor(`${side}label:Setsuna`);
  await app.waitFor(`${side}id:project-task-task-later-top`);
  return app;
}

const near = (actual: number | undefined, expected: number) =>
  Math.abs((actual ?? 1) - expected) < 0.02;

for (const scheme of ["light", "dark"] as const) {
  test(`quiet later tasks recede with a plain right-edge Later label while preserving original order (${scheme})`, async () => {
    const c = palette(scheme);
    const app = await sidebar({ scheme, locale: "zh-CN" });

    // Original chronological order is preserved (later #409 stays above in_review #407 and todo #406).
    const topLater = expectPresent(
      app.layout("id:project-task-task-later-top"),
    );
    const review = expectPresent(app.layout("id:project-task-task-review"));
    const runningLater = expectPresent(
      app.layout("id:project-task-task-later-running"),
    );
    const todo = expectPresent(app.layout("id:project-task-task-todo"));
    expect(review.y - topLater.y).toBe(topLater.height + space[1]);
    expect(review.y).toBeLessThan(runningLater.y);
    expect(runningLater.y).toBeLessThan(todo.y);

    // Only the runtime mark fades. Clock and text use the opaque Later ink.
    expect(
      near(app.viewStyle("id:task-status-task-later-top")?.effectiveOpacity, 1),
    ).toBe(true);
    expect(
      near(
        app.viewStyle("id:task-runtime-task-later-top-claude")
          ?.effectiveOpacity,
        opacity.muted,
      ),
    ).toBe(true);
    expect(
      near(app.viewStyle("id:task-title-task-later-top")?.effectiveOpacity, 1),
    ).toBe(true);
    expect(
      app.spanStyle(
        "id:task-title-task-later-top >> text:Investigate Windows tray icon",
      ).color,
    ).toBe(rgba(c.laterInk));
    expect(app.shows("id:task-later-task-later-top >> text:晚点再看")).toBe(
      true,
    );
    expect(
      near(app.viewStyle("id:task-later-task-later-top")?.effectiveOpacity, 1),
    ).toBe(true);
    expect(
      app.spanStyle("id:task-later-task-later-top >> text:晚点再看").color,
    ).toBe(rgba(c.laterInk));
    // Right-edge text has no background fill or border.
    const laterTagStyle = app.viewStyle("id:task-later-task-later-top");
    expect(laterTagStyle?.backgroundColor ?? null).toBeNull();
    expect(laterTagStyle?.borderWidths?.[0] ?? 0).toBe(0);

    // Running later task stays crisp and omits the quiet right-edge label.
    expect(app.shows("id:task-later-task-later-running")).toBe(false);
    expect(
      near(
        app.viewStyle("id:task-status-task-later-running")?.effectiveOpacity,
        1,
      ),
    ).toBe(true);
    expect(
      near(
        app.viewStyle("id:task-runtime-task-later-running-claude")
          ?.effectiveOpacity,
        1,
      ),
    ).toBe(true);
    expect(
      near(
        app.viewStyle("id:task-title-task-later-running")?.effectiveOpacity,
        1,
      ),
    ).toBe(true);
    expect(
      app.spanStyle(
        "id:task-title-task-later-running >> text:Background later run",
      ).color,
    ).toBe(rgba(c.mutedInk));

    // Regular active tasks keep full opacity and no later label.
    expect(app.shows("id:task-later-task-review")).toBe(false);
    expect(app.shows("id:task-later-task-todo")).toBe(false);
    expect(
      near(app.viewStyle("id:task-title-task-todo")?.effectiveOpacity, 1),
    ).toBe(true);
    expect(
      app.spanStyle(
        "id:task-title-task-todo >> text:Add retry policy for schedules",
      ).color,
    ).toBe(rgba(c.mutedInk));
  });
}

test("hover and selection restore full clarity on quiet later tasks and recede again afterwards", async () => {
  const c = palette("dark");
  const app = await sidebar({ scheme: "dark" });

  // Hovering restores full clarity immediately.
  await app.hover("id:project-task-task-later-top");
  expect(
    near(app.viewStyle("id:task-status-task-later-top")?.effectiveOpacity, 1),
  ).toBe(true);
  expect(
    near(
      app.viewStyle("id:task-runtime-task-later-top-claude")?.effectiveOpacity,
      1,
    ),
  ).toBe(true);
  expect(
    near(app.viewStyle("id:task-title-task-later-top")?.effectiveOpacity, 1),
  ).toBe(true);
  expect(
    app.spanStyle(
      "id:task-title-task-later-top >> text:Investigate Windows tray icon",
    ).color,
  ).toBe(rgba(c.mutedInk));
  expect(
    near(app.viewStyle("id:task-later-task-later-top")?.effectiveOpacity, 1),
  ).toBe(true);
  expect(
    app.spanStyle("id:task-later-task-later-top >> text:Later").color,
  ).toBe(rgba(c.muted));

  // Moving pointer away returns it to receded state.
  await app.hover("id:project-task-task-todo");
  const parkedTitle =
    "id:task-title-task-later-top >> text:Investigate Windows tray icon";
  expect(app.spanStyle(parkedTitle).color).toBe(rgba(c.laterInk));
  expect(
    near(app.viewStyle("id:task-title-task-later-top")?.effectiveOpacity, 1),
  ).toBe(true);
  expect(
    near(
      app.viewStyle("id:task-runtime-task-later-top-claude")?.effectiveOpacity,
      opacity.muted,
    ),
  ).toBe(true);

  // Selecting keeps it clear even when pointer moves elsewhere.
  await app.press("id:project-task-task-later-top");
  await app.hover("id:project-task-task-todo");
  expect(
    near(app.viewStyle("id:task-title-task-later-top")?.effectiveOpacity, 1),
  ).toBe(true);
  expect(
    app.spanStyle(
      "id:task-title-task-later-top >> text:Investigate Windows tray icon",
    ).color,
  ).toBe(rgba(c.ink));
  expect(
    near(
      app.viewStyle("id:task-runtime-task-later-top-claude")?.effectiveOpacity,
      1,
    ),
  ).toBe(true);
  expect(
    near(app.viewStyle("id:task-later-task-later-top")?.effectiveOpacity, 1),
  ).toBe(true);
  expect(
    app.spanStyle("id:task-later-task-later-top >> text:Later").color,
  ).toBe(rgba(c.muted));

  // Selecting another task lets the quiet later task recede again.
  await app.press("id:project-task-task-todo");
  expect(
    near(app.viewStyle("id:task-title-task-later-top")?.effectiveOpacity, 1),
  ).toBe(true);

  expect(app.spanStyle(parkedTitle).color).toBe(rgba(c.laterInk));

  // Focusing another task and moving pointer away keeps quiet later tasks receded,
  // while opening a non-main center tab on the later task keeps its row clear.
  await app.press("label:Open later file tab");
  expect(app.spanStyle(parkedTitle).color).toBe(rgba(c.mutedInk));
  expect(
    near(app.viewStyle("id:task-title-task-later-top")?.effectiveOpacity, 1),
  ).toBe(true);
  expect(
    near(app.viewStyle("id:task-later-task-later-top")?.effectiveOpacity, 1),
  ).toBe(true);
});

for (const scheme of ["light", "dark"] as const) {
  test(`narrow sidebar aligns right-edge Later label cleanly without clipping (${scheme})`, async () => {
    const app = await sidebar({ scheme });
    await app.drag("label:Resize sidebar", { x: -80 });

    const row = expectPresent(app.layout("id:project-task-task-later-long"));
    const title = expectPresent(app.layout("id:task-title-task-later-long"));
    const laterLabel = expectPresent(
      app.layout("id:task-later-task-later-long"),
    );
    expect(row.height).toBe(26);
    expect(laterLabel.clipped).toBe(false);
    expect(title.x + title.width).toBeLessThanOrEqual(laterLabel.x + 1);
    expect(laterLabel.x + laterLabel.width).toBeLessThanOrEqual(
      row.x + row.width + 1,
    );
  });
}

test("task-tree mode keeps quiet later recession without duplicating the right-edge label", async () => {
  const c = palette("dark");
  const app = await sidebar({ scheme: "dark", locale: "zh-CN" });
  await app.press("label:Tasks mode");
  await app.waitFor(
    `${side}id:project-task-task-later-top >> text:Setsuna · 晚点再看`,
  );

  // Second-line metadata already carries 晚点再看, so no duplicate right-edge label.
  expect(app.shows("id:task-later-task-later-top")).toBe(false);
  expect(
    near(app.viewStyle("id:task-title-task-later-top")?.effectiveOpacity, 1),
  ).toBe(true);
  expect(
    app.spanStyle("id:task-title-task-later-top >> text:Setsuna · 晚点再看")
      .color,
  ).toBe(rgba(c.laterInk));
  expect(
    near(
      app.viewStyle("id:task-runtime-task-later-top-claude")?.effectiveOpacity,
      opacity.muted,
    ),
  ).toBe(true);
});

test("task mode preserves the title width and places the number and runtime with project metadata", async () => {
  const app = await sidebar();
  await app.drag("label:Resize sidebar", { x: -80 });
  await app.press("role:tab[Tasks]");
  const name =
    "id:task-title-task-later-top >> text:Investigate Windows tray icon";
  const number = "id:task-title-task-later-top >> text:#409";
  const mark = expectPresent(
    app.layout("id:task-runtime-task-later-top-claude"),
  );
  const title = expectPresent(app.layout(name));
  const id = expectPresent(app.layout(number));
  expect(app.spanStyle(name).fontSize).toBe(13);
  expect(app.spanStyle(number).fontSize).toBe(12);
  expect(id.y).toBeGreaterThanOrEqual(title.y + title.height);
  expect(mark.x).toBe(title.x);
  expect(mark.width).toBe(icon.sm);
  expect(mark.y + mark.height / 2).toBe(id.y + id.height / 2);
  expect(
    expectPresent(app.layout("id:project-task-task-later-top")).height,
  ).toBe(space[40]);
  expect(id.clipped).toBe(false);
  expect(app.shows("role:tab[Projects]")).toBe(true);
});
