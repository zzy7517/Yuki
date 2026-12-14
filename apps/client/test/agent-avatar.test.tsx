import { expect, open, test } from "nsh/test";

// The agent editor's avatar row: an avatar worn from the tiles is worn at once and saved; a failed
// save puts the old avatar back; the host keeps the last 8. Nothing is drawn at random anymore: an
// agent that never chose wears the default, and the faces once drawn at random are gone.
const fixture = "./fixtures/agent-avatar.tsx";

async function editing(
  options: {
    seeds?: string[];
    save?: "ok" | "fail" | "hold";
    phone?: boolean;
    runtime?: string;
  } = {},
) {
  const app = await open(fixture, {
    width: options.phone ? 390 : 1440,
    height: options.phone ? 844 : 900,
    locale: "en-US",
    platform: options.phone ? "ios" : "web",
    clock: {},
    storage: {
      seeds: (options.seeds ?? []).join(","),
      save: options.save ?? "ok",
      phone: options.phone ? "1" : "0",
      runtime: options.runtime ?? "acp.custom",
    },
  });
  await app.waitFor("label:Character");
  return app;
}

/** Whether the large avatar wears `seed` ("default": nothing chosen, whatever that draws). */
const shows = (app: App, seed: string) => app.count(`id:avatar:${seed}`) === 1;
type App = Awaited<ReturnType<typeof editing>>;
/** Where the recent avatar `seed` sits in the row, -1 when it is not there. */
function place(app: App, seed: string) {
  for (let at = 0; at < 9; at++)
    if (app.count(`id:recent:${at}:${seed}`) === 1) return at;
  return -1;
}
/** The recent avatars among `candidates`, in the row's order. */
const recent = (app: App, candidates: string[]) =>
  candidates
    .filter((seed) => place(app, seed) >= 0)
    .sort((a, b) => place(app, a) - place(app, b));
/** Whether the recent avatar `seed` is the one marked worn. */
const marked = (app: App, seed: string) =>
  app.viewStyle(`id:recent:${place(app, seed)}:${seed}`)?.opacity === 1;
const sent = (app: App) => app.texts().find((text) => text.startsWith("Sent:"));
const kept = (app: App) => app.texts().find((text) => text.startsWith("Kept:"));

for (const phone of [false, true])
  test(`${phone ? "phone" : "desktop"}: an agent that never chose wears the default, and the row is empty`, async () => {
    const app = await editing({ phone });
    expect(shows(app, "default")).toBe(true);
    // The default is her initial: her runtime has no mark of its own.
    expect(app.texts()).toContain("A");
    expect(app.count("label:Current face")).toBe(0);
    expect(app.count("label:Wear this face again")).toBe(0);
  });

test("the faces once drawn at random are gone: their seeds wear the default and leave the row", async () => {
  const app = await editing({ seeds: ["c1963253", "char:🦊"] });
  // The seed is still the host's, so it is the one worn — drawn as the default, not a face.
  expect(app.count("id:avatar:c1963253")).toBe(1);
  expect(app.texts()).toContain("A");
  expect(recent(app, ["c1963253", "char:🦊"])).toEqual(["char:🦊"]);
  // What is worn is the default, so no recent avatar is the current one.
  expect(marked(app, "char:🦊")).toBe(false);
  expect(app.count("label:Current face")).toBe(0);
});

test("an agent that never chose a face wears its runtime's mark when it has one, and can choose it", async () => {
  const app = await editing({ runtime: "claude" });
  expect(shows(app, "default")).toBe(true);
  expect(app.count("id:runtime-mark")).toBe(1);
  await app.press("id:runtime-mark");
  expect(sent(app)).toBe("Sent: agents.update runtime:");
  expect(shows(app, "runtime:")).toBe(true);
  expect(recent(app, ["runtime:"])).toEqual(["runtime:"]);
  expect(marked(app, "runtime:")).toBe(true);
});

for (const phone of [false, true])
  test(`${phone ? "phone" : "desktop"}: an avatar worn from a tile is worn at once, and saved once`, async () => {
    const app = await editing({ phone });
    await app.press("id:pattern:3");
    expect(sent(app)).toBe("Sent: agents.update pattern:3");
    expect(shows(app, "pattern:3")).toBe(true);
    expect(recent(app, ["pattern:3"])).toEqual(["pattern:3"]);
    expect(marked(app, "pattern:3")).toBe(true);
    await app.waitUntil(() => kept(app) === "Kept: pattern:3");
    // Pressing the tile of what is worn changes nothing.
    await app.press("id:pattern:3");
    expect(sent(app)).toBe("Sent: agents.update pattern:3");
  });

test("a save that fails puts the old avatar back and says so", async () => {
  const app = await editing({ seeds: ["pattern:2", "pattern:1"], save: "fail" });
  await app.press("id:pattern:3");
  expect(sent(app)).toBe("Sent: agents.update pattern:3");
  await app.waitUntil(() =>
    app.texts().some((text) => text.startsWith("The face was not saved")),
  );
  expect(shows(app, "pattern:2")).toBe(true);
  expect(place(app, "pattern:3")).toBe(-1);
  expect(recent(app, ["pattern:2", "pattern:1"])).toEqual([
    "pattern:2",
    "pattern:1",
  ]);
  expect(marked(app, "pattern:2")).toBe(true);
  expect(kept(app)).toBe("Kept: pattern:2 pattern:1");
  expect(app.texts()).toContain("The face was not saved: disk full");
});

test("the row keeps the last 8: a new avatar pushes the oldest out", async () => {
  const seeds = [
    "pattern:8",
    "pattern:7",
    "pattern:6",
    "pattern:5",
    "pattern:4",
    "pattern:3",
    "pattern:2",
    "pattern:1",
  ];
  const app = await editing({ seeds });
  expect(recent(app, seeds)).toHaveLength(8);
  await app.type("label:Character", "Z");
  await app.keyboard.press("Enter");
  await app.waitUntil(() => sent(app) === "Sent: agents.update char:Z");
  expect(recent(app, ["char:Z", ...seeds])).toEqual([
    "char:Z",
    ...seeds.slice(0, 7),
  ]);
  expect(kept(app)).toBe(`Kept: char:Z ${seeds.slice(0, 7).join(" ")}`);
});

test("while an avatar is being saved the row already wears it, and still shows 8", async () => {
  const seeds = [
    "pattern:8",
    "pattern:7",
    "pattern:6",
    "pattern:5",
    "pattern:4",
    "pattern:3",
    "pattern:2",
    "pattern:1",
  ];
  const app = await editing({ seeds, save: "hold" });
  await app.press("id:pattern:3");
  expect(kept(app)).toBe(`Kept: ${seeds.join(" ")}`);
  expect(shows(app, "pattern:3")).toBe(true);
  // Wearing one the row already has moves it to the front; nothing is pushed out.
  expect(recent(app, [...new Set(["pattern:3", ...seeds])])).toEqual([
    "pattern:3",
    "pattern:8",
    "pattern:7",
    "pattern:6",
    "pattern:5",
    "pattern:4",
    "pattern:2",
    "pattern:1",
  ]);
  expect(marked(app, "pattern:3")).toBe(true);
});

for (const phone of [false, true])
  test(`${phone ? "phone" : "desktop"}: pressing a recent avatar wears it again`, async () => {
    const app = await editing({ seeds: ["pattern:2", "pattern:1"], phone });
    expect(marked(app, "pattern:2")).toBe(true);
    await app.press("id:recent:1:pattern:1");
    expect(shows(app, "pattern:1")).toBe(true);
    expect(marked(app, "pattern:1")).toBe(true);
    expect(marked(app, "pattern:2")).toBe(false);
    expect(sent(app)).toBe("Sent: agents.update pattern:1");
    expect(kept(app)).toBe("Kept: pattern:1 pattern:2");
    expect(recent(app, ["pattern:1", "pattern:2"])).toEqual([
      "pattern:1",
      "pattern:2",
    ]);
    // Pressing the avatar worn changes nothing.
    await app.press("id:recent:0:pattern:1");
    expect(sent(app)).toBe("Sent: agents.update pattern:1");
  });
