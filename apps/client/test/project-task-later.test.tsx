import { icon, opacity, space, weight } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { palette } from "../src/components/theme";

const fixture = "./fixtures/project-task-later.tsx";
const side = "id:desktop-sidebar >> ";
const rgba = (hex: string) => `${hex.toLowerCase()}ff`;

async function sidebar(
  options: {
    scheme?: "light" | "dark";
    locale?: string;
    legacy?: boolean;
  } = {},
) {
  const app = await open(fixture, {
    platform: "macos",
    width: 1440,
    height: 900,
    locale: options.locale ?? "en-US",
    colorScheme: options.scheme ?? "dark",
    ...(options.legacy === true ? { urlScheme: "yuki://fixture/legacy" } : {}),
  });
  await app.waitFor(`${side}label:Setsuna`);
  await app.waitFor(`${side}id:project-task-task-later-top`);
  return app;
}

const near = (actual: number | undefined, expected: number) =>
  Math.abs((actual ?? 1) - expected) < 0.02;

test("older hosts keep review labels without subscribing to task unread counts", async () => {
  const app = await sidebar({ legacy: true, locale: "zh-CN" });
  await app.press("label:Receive replies");
  expect(app.shows("id:task-unread-task-review")).toBe(false);
  expect(app.shows("id:project-task-task-review >> text:审核中")).toBe(true);
});

test("an initial unread reply is announced even without status text", async () => {
  const app = await sidebar();
  const row = "id:project-task-task-later-running";
  expect(
    app.shows(`${row} >> id:task-unread-task-later-running >> text:1`),
  ).toBe(true);
  expect(app.accessibility(row)?.description).toContain("1 unread message");
  await app.press("label:Receive replies");
  expect(app.shows("id:task-unread-task-later-running")).toBe(false);
  expect(
    app.accessibility("id:project-task-task-later-long")?.description,
  ).toContain("101 unread messages");
});

for (const scheme of ["light", "dark"] as const) {
  test(`unread replies stand out before the task status in both sidebar modes (${scheme})`, async () => {
    const app = await sidebar({ scheme, locale: "zh-CN" });
    const c = palette(scheme);
    const review = "id:project-task-task-review";
    const badge = "id:task-unread-task-review";
    const status = `${review} >> text:审核中`;
    const title = "id:task-title-task-review >> text:Review parked task status";
    expect(app.shows(badge)).toBe(false);
    await app.press("label:Receive replies");
    expect(app.shows(`${badge} >> text:2`)).toBe(true);
    expect(app.viewStyle(badge)?.backgroundColor).toBe(rgba(c.brand));
    expect(app.spanStyle(`${badge} >> text:2`).color).toBe(rgba(c.buttonInk));
    expect(app.spanStyle(status).color).toBe(rgba(c.warning));
    expect(app.spanStyle(title).fontWeight).toBe(weight.strong);
    expect(app.accessibility(review)?.description).toContain("2 条未读消息");
    expect(app.shows("id:task-unread-task-todo")).toBe(false);
    await app.press("label:Tasks mode");
    await app.drag("label:调整侧栏宽度", { x: -80 });
    const pill = expectPresent(app.layout(badge));
    const label = expectPresent(app.layout(status));
    expect(pill.clipped).toBe(false);
    expect(pill.x + pill.width).toBeLessThan(label.x);
    expect(pill.y + pill.height / 2).toBe(label.y + label.height / 2);
    const capped = "id:task-unread-task-later-long";
    expect(app.shows(`${capped} >> text:99+`)).toBe(true);
    const longTitle = expectPresent(
      app.layout("id:task-title-task-later-long"),
    );
    const later = expectPresent(app.layout("id:task-later-task-later-long"));
    const count = expectPresent(app.layout(capped));
    expect(longTitle.x + longTitle.width).toBeLessThanOrEqual(count.x);
    expect(count.x + count.width).toBeLessThan(later.x);
    expect(later.clipped).toBe(false);
    await app.press(review);
    expect(app.shows(badge)).toBe(true);
    await app.press("label:Read replies");
    expect(app.shows(badge)).toBe(false);
    expect(app.accessibility(review)?.description).not.toContain("未读");
    expect(app.spanStyle(title).fontWeight).toBe(weight.medium);
    expect(expectPresent(app.layout(status)).x).toBe(label.x);
  });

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

test("task mode shows one quiet Later label on the right and none for a running task", async () => {
  const c = palette("dark");
  const app = await sidebar({ scheme: "dark", locale: "zh-CN" });
  await app.press("label:Tasks mode");

  expect(app.count("id:project-task-task-later-top >> text:晚点再看")).toBe(1);
  expect(app.shows("id:task-later-task-later-running")).toBe(false);
  expect(
    near(app.viewStyle("id:task-title-task-later-top")?.effectiveOpacity, 1),
  ).toBe(true);
  expect(
    app.spanStyle("id:task-later-task-later-top >> text:晚点再看").color,
  ).toBe(rgba(c.laterInk));
  expect(
    near(
      app.viewStyle("id:task-runtime-task-later-top-claude")?.effectiveOpacity,
      opacity.muted,
    ),
  ).toBe(true);
});

test("task and project modes share a single compact row without visible project or task number", async () => {
  const app = await sidebar();
  await app.drag("label:Resize sidebar", { x: -80 });
  const row = "id:project-task-task-later-top";
  const projectRow = expectPresent(app.layout(row));
  const projectTitle = expectPresent(
    app.layout("id:task-title-task-later-top"),
  );
  await app.press("role:tab[Tasks]");
  const taskRow = expectPresent(app.layout(row));
  expect(taskRow.height).toBe(projectRow.height);
  expect(taskRow.x).toBe(projectRow.x);
  const visible = app.texts(row).join("");
  expect(visible).not.toContain("Setsuna");
  expect(visible).not.toContain("#409");
  expect(app.accessibility(row)?.label).toBe(
    "#409 Investigate Windows tray icon",
  );
  const status = expectPresent(app.layout("id:task-status-task-later-top"));
  const mark = expectPresent(
    app.layout("id:task-runtime-task-later-top-claude"),
  );
  const title = expectPresent(app.layout("id:task-title-task-later-top"));
  const later = expectPresent(app.layout("id:task-later-task-later-top"));
  expect(
    app.spanStyle(
      "id:task-title-task-later-top >> text:Investigate Windows tray icon",
    ).fontSize,
  ).toBe(13);
  expect(title.width).toBe(projectTitle.width);
  expect(title.x).toBe(projectTitle.x);
  expect(mark.width).toBe(icon.sm);
  expect(mark.x - status.x - status.width).toBe(6);
  expect(title.x - mark.x - mark.width).toBe(6);
  expect(title.x + title.width).toBeLessThanOrEqual(later.x);
  for (const item of [status, mark, title, later]) {
    expect(item.y + item.height / 2).toBe(taskRow.y + taskRow.height / 2);
    expect(item.clipped).toBe(false);
  }
  expect(app.shows("role:tab[Projects]")).toBe(true);
});
