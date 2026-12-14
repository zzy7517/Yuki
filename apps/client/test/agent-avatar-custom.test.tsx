import { expect, open, test } from "nsh/test";

// The agent editor's avatar row for an avatar that is not a face: a character, one of the
// built-in patterns, each worn and saved as a face is (`agents.update` with `avatarSeed`).

const fixture = "./fixtures/agent-avatar.tsx";

async function editing(seeds: string[]) {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
    platform: "web",
    clock: {},
    reducedMotion: true,
    storage: { seeds: seeds.join(","), save: "ok", phone: "0" },
  });
  await app.waitFor("label:Character");
  return app;
}

const sent = (app: Awaited<ReturnType<typeof editing>>) =>
  app.texts().find((text) => text.startsWith("Sent:"));

test("an agent wearing a character shows it, in the large avatar and in its recent ones", async () => {
  const app = await editing(["char:🦊", "a1"]);
  expect(app.count("id:avatar:char:🦊")).toBe(1);
  expect(app.texts()).toContain("🦊");
  expect(app.count("id:recent:0:char:🦊")).toBe(1);
  // The bare id is not a face anymore: the row keeps only what was chosen.
  expect(app.count("id:recent:1:a1")).toBe(0);
});

test("a pattern is worn from its tile, and a character from the field, each saved", async () => {
  const app = await editing([]);
  // Eight tiles, each the pattern it names.
  for (let number = 1; number <= 8; number++)
    expect(app.count(`id:pattern:${number}`)).toBe(1);
  await app.press("id:pattern:3");
  expect(sent(app)).toBe("Sent: agents.update pattern:3");
  expect(app.count("id:avatar:pattern:3")).toBe(1);
  await app.type("label:Character", "Zed");
  await app.keyboard.press("Enter");
  // The field saves what was typed, whole; it is cut to what a tile holds when read.
  await app.waitUntil(
    () => sent(app) === "Sent: agents.update pattern:3, agents.update char:Zed",
  );
  expect(app.count("id:avatar:char:Zed")).toBe(1);
  expect(app.texts()).toContain("Zed");
  // Wearing a pattern again saves it once more; pressing the tile of what is worn then
  // changes nothing.
  await app.press("id:pattern:3");
  const again = sent(app);
  await app.press("id:pattern:3");
  expect(sent(app)).toBe(again);
});

test("a pattern number that is not built in is an agent's initial, never the string", async () => {
  const app = await editing(["pattern:99"]);
  expect(app.count("id:avatar:pattern:99")).toBe(1);
  expect(app.texts()).toContain("A");
  expect(app.texts()).not.toContain("pattern:99");
});
