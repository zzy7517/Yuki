import { bloubSeed } from "../src/components/bloub/catalog";
import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const choose = "label:Choose picture";
const change = "label:Change picture";
const reset = "label:Restore default";
const png = "image:data:image/png;base64,";
const first = `${
  png
}iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==`;
const second = `${
  png
}iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==`;

async function editing(
  options: {
    seeds?: string[];
    save?: "ok" | "fail" | "hold";
    phone?: boolean;
    runtime?: string;
    mode?: "light" | "dark";
  } = {},
) {
  const app = await open("./fixtures/agent-avatar.tsx", {
    width: options.phone === true ? 320 : 1440,
    height: options.phone === true ? 844 : 900,
    locale: "en-US",
    platform: options.phone === true ? "ios" : "web",
    clock: {},
    colorScheme: options.mode ?? "light",
    storage: {
      seeds: JSON.stringify(options.seeds ?? []),
      save: options.save ?? "ok",
      phone: options.phone === true ? "1" : "0",
      runtime: options.runtime ?? "acp.custom",
    },
  });
  await app.waitFor(reset);
  return app;
}

type App = Awaited<ReturnType<typeof editing>>;
const sent = (app: App) => app.texts().find((text) => text.startsWith("Sent:"));
const kept = (app: App) => app.texts().find((text) => text.startsWith("Kept:"));
const pick = (app: App, seed: string) => {
  app.onPick(() => [
    {
      name: "face.png",
      type: "image/png",
      data: Uint8Array.from(atob(seed.slice(png.length)), (c) =>
        c.charCodeAt(0),
      ),
    },
  ]);
};

async function reopen(app: App) {
  await app.press("label:Cancel");
  await app.press("label:Reopen");
  await app.waitFor(reset);
}

for (const phone of [false, true]) {
  for (const mode of ["light", "dark"] as const) {
    test(`avatar controls on ${phone ? "phone" : "desktop"} in ${mode}`, async () => {
      const app = await editing({
        phone,
        mode,
        seeds: ["char:🦊", "pattern:1"],
      });
      expect(app.count("id:avatar:char")).toBe(1);
      expect(app.texts()).toContain("🦊");
      expect(app.count("label:Character")).toBe(0);
      expect(app.count("label:Recent faces")).toBe(0);
      expect(app.count("id:recent:0:char:🦊")).toBe(0);
      for (let i = 1; i <= 8; i++) {
        expect(app.count(`id:pattern:${i}`)).toBe(0);
      }
      expect(app.enabled(choose)).toBe(true);
      expect(app.enabled(reset)).toBe(true);
      const button = expectPresent(app.layout(reset));
      expect(button.x + button.width).toBeLessThanOrEqual(phone ? 320 : 1440);
      expect(sent(app)).toBe("Sent: ");
    });
  }

  test(`avatar on ${phone ? "phone" : "desktop"}: choose, cancel, replace and restore`, async () => {
    const app = await editing({ phone, runtime: "vibe" });
    expect(app.count("id:avatar:default")).toBe(1);
    expect(app.texts()).not.toContain("A");
    expect(app.enabled(reset)).toBe(false);
    pick(app, first);
    await app.press(choose);
    await app.waitFor(change);
    expect(app.picks()[0]?.kind).toBe("images");
    expect(app.picks()[0]?.maxDimension).toBe(160);
    expect(kept(app)).toBe(`Kept: ${first}`);
    app.onPick(() => null);
    await app.press(change);
    expect(sent(app)).toBe(`Sent: ${first}`);
    expect(app.count("id:avatar:image")).toBe(1);
    pick(app, second);
    await app.press(change);
    await app.waitUntil(() => kept(app) === `Kept: ${second} ${first}`);
    await reopen(app);
    expect(app.count("id:avatar:image")).toBe(1);
    await app.press(reset);
    expect(sent(app)).toBe(`Sent: ${first} ${second} runtime:`);
    await reopen(app);
    expect(app.count("id:avatar:runtime")).toBe(1);
    expect(app.texts()).not.toContain("A");
    expect(app.enabled(reset)).toBe(false);
    expect(kept(app)).toBe(`Kept: runtime: ${second} ${first}`);
  });
}

test("restore on an unknown runtime uses the initial and follows a later switch to Vibe", async () => {
  const app = await editing({ seeds: ["pattern:2"] });
  await app.press(reset);
  expect(sent(app)).toBe("Sent: runtime:");
  expect(app.texts()).toContain("A");
  await app.press("label:Cancel");
  expect(app.texts()).toContain("A");
  await app.press("label:Switch runtime");
  expect(app.texts()).not.toContain("A");
  expect(app.count("id:saved-face")).toBe(1);
  expect(app.viewStyle("id:saved-face")?.backgroundColor ?? null).toBe(null);
});

test("an external agent keeps its chosen character until reset to its brand", async () => {
  const app = await editing({ runtime: "acp.gemini", seeds: ["char:Z"] });
  expect(app.texts()).toContain("Z");
  expect(sent(app)).toBe("Sent: ");
  await app.press(reset);
  await app.waitFor("id:avatar:runtime");
  expect(app.texts()).not.toContain("Z");
  expect(app.texts()).not.toContain("A");
  expect(sent(app)).toBe("Sent: runtime:");
});

test("Claude Code has no backing disc, including for an old random seed", async () => {
  const app = await editing({ runtime: "claude", seeds: ["c1963253"] });
  expect(app.enabled(reset)).toBe(false);
  await app.press("label:Cancel");
  expect(app.count("id:saved-face")).toBe(1);
  expect(app.viewStyle("id:saved-face")?.backgroundColor ?? null).toBe(null);
  expect(kept(app)).toBe("Kept: c1963253");
});

test("preview changes while the host still holds the old avatar", async () => {
  const app = await editing({ seeds: ["char:Z"], save: "hold" });
  pick(app, first);
  await app.press(choose);
  await app.waitFor(change);
  expect(kept(app)).toBe("Kept: char:Z");
  expect(app.texts()).not.toContain("Z");
});

test("an unreadable picture leaves the saved avatar untouched", async () => {
  const app = await editing({ seeds: ["char:Z"] });
  pick(app, `${png}AAEC`);
  await app.press(choose);
  await app.waitFor("text:The picture could not be read");
  expect(sent(app)).toBe("Sent: ");
  expect(app.texts()).toContain("Z");
});

test("failed image and reset saves put the old avatar back", async () => {
  const app = await editing({ seeds: ["pattern:2", "char:X"], save: "fail" });
  pick(app, first);
  for (const button of [choose, reset]) {
    await app.press(button);
    await app.waitFor("text:The avatar was not saved: disk full");
    expect(app.count("id:avatar:pattern")).toBe(1);
    expect(kept(app)).toBe("Kept: pattern:2 char:X");
  }
  expect(sent(app)).toBe(`Sent: ${first} runtime:`);
});

for (const seed of ["char:Z", "pattern:8", first]) {
  test(`saving the name preserves the ${seed.split(":")[0]} avatar and history`, async () => {
    const app = await editing({ seeds: [seed, "pattern:1"], runtime: "vibe" });
    await app.type("label:Name", "B");
    await app.press("label:Save");
    await app.waitFor("label:Reopen");
    expect(sent(app)).toContain("Sent: name=");
    expect(kept(app)).toBe(`Kept: ${seed} pattern:1`);
    await app.press("label:Reopen");
    expect(app.count(`id:avatar:${seed.split(":")[0]}`)).toBe(1);
  });
}

test("an unrecognised pattern still shows the initial", async () => {
  const app = await editing({ seeds: ["pattern:99"], runtime: "vibe" });
  expect(app.texts()).toContain("A");
  expect(app.texts()).not.toContain("pattern:99");
});

test("agent settings stay independent of workspace discovery", async () => {
  const app = await editing();
  for (const label of [
    "Workspace capabilities",
    "MCP servers",
    "Skills",
    "Tools",
  ]) {
    expect(app.shows("label:" + label)).toBe(false);
  }
});

for (const phone of [false, true]) {
  test(`Bloub saves a compatible picture and previews the animation (phone=${phone})`, async () => {
    const app = await editing({ phone });
    await app.press("label:Bloub avatar");
    const button = "label:Bloub octopus";
    expect(expectPresent(app.layout(button)).clipped).toBe(false);
    await app.press(button);
    await app.press("label:Bloub purple");
    await app.press("label:Bloub smile");
    await app.press(phone ? "label:Plush" : "label:Sticker");
    expect(sent(app)).toBe("Sent: ");
    await app.press("label:Use avatar");
    await app.waitFor("id:bloub-idle");
    expect(sent(app)).toBe(
      `Sent: ${bloubSeed({ material: phone ? "plush" : "sticker", shape: "octopus", color: "purple", expression: "smile" })}`,
    );
    await reopen(app);
    expect(app.count("id:bloub-idle")).toBe(1);
    const saved = sent(app);
    await app.press("label:Bloub avatar");
    await app.press("label:Use avatar");
    expect(sent(app)).toBe(saved);
    await app.press(reset);
    expect(app.count("id:bloub-idle")).toBe(0);
    expect(app.count("id:avatar:runtime")).toBe(1);
  });
}

test("Bloub rolls back to the saved picture after a failed save", async () => {
  const app = await editing({ seeds: [first], save: "fail" });
  await app.press("label:Bloub avatar");
  await app.press("label:Bloub ghost");
  await app.press("label:Use avatar");
  await app.waitFor("text:The avatar was not saved: disk full");
  expect(app.count("id:bloub-idle")).toBe(0);
  expect(kept(app)).toBe(`Kept: ${first}`);
});
