import { expect, open, test } from "nsh/test";
import { motion } from "../src/components/motion";

// A member's Inspect has two tabs: Trace (its run, where it opens) and Context (its session's
// system prompt block by block and its tools, the old web Inspect). The members of
// fixtures/member-inspect.tsx each stand for one state of the Context tab.

const fixture = "./fixtures/member-inspect.tsx";

const tab = (name: string) => `id:inspect-tabs >> label:${name}`;

const phoneOptions = { width: 390, height: 844, locale: "en-US" } as const;
// The phone's info sheet inspects the chat's own active agent (#133 keeps one row there, not a row
// per member), so a test says which member that is and opens it.
async function inspect(name: string) {
  const app = await open(fixture, {
    ...phoneOptions,
    storage: { active: name.toLowerCase() },
  });
  // Only Ada has a context reading. Switching the inspected member also switches the composer.
  expect(
    app.shows(
      "id:composer-metric-context >> label:Context 50% · 64.0K / 128.0K tokens",
    ),
  ).toBe(name === "Ada");
  await app.press("label:Conversation info");
  expect(app.count("text:Inspect session")).toBe(1);
  await app.press("id:info-member-" + name.toLowerCase());
  return app;
}
test(`Inspect opens on Trace and switches to Context on phone`, async () => {
  const app = await inspect("Ada");
  expect(app.shows(tab("Trace"))).toBe(true);
  expect(app.texts()).toContain("The OG image is 1200×630.");
  expect(app.texts()).not.toContain("System prompt");

  await app.press(tab("Context"));
  expect(app.texts()).toContain("stable 30 / adaptive 12 · 2 blocks");
  expect(app.texts()).toContain("base");
  expect(app.texts()).toContain("stable · 30");
  expect(app.texts()).toContain("memory");
  expect(app.texts()).toContain("adaptive · 14");
  expect(app.texts()).toContain("2 tools");
  expect(app.texts()).toContain("esmrun");
  expect(app.texts()).toContain("· Run JavaScript in this session's realm.");
  expect(app.texts()).not.toContain("The OG image is 1200×630.");
  // Folded until asked.
  expect(app.texts()).not.toContain("You are Ada, a careful helper.");

  await app.press(tab("Trace"));
  expect(app.texts()).toContain("The OG image is 1200×630.");
});

test(`a prompt block and a tool open onto their whole text, which copies on phone`, async () => {
  const app = await inspect("Ada");
  await app.press(tab("Context"));

  await app.press("label:base");
  expect(app.texts()).toContain("You are Ada, a careful helper.");
  await app.press("label:Copy base");
  expect(app.clipboard()).toBe("You are Ada, a careful helper.");
  await app.press("label:base");
  expect(app.texts()).not.toContain("You are Ada, a careful helper.");

  await app.press("label:esmrun");
  expect(app.texts()).toContain(
    "Run JavaScript in this session's realm.\nThe last expression is the result.",
  );
});

test("a member on another runtime says it has no breakdown instead of a built-in loop's", async () => {
  const app = await inspect("Cody");
  await app.press(tab("Context"));
  expect(app.texts()).toContain(
    "Cody runs on Claude Code, which keeps its own system prompt and tools. Yuki cannot see what it sends, so there is no breakdown here",
  );
  expect(app.texts()).not.toContain("base");
  expect(app.texts()).not.toContain("esmrun");
});

test("a session the host cannot open is an error", async () => {
  const app = await inspect("Dana");
  await app.press(tab("Context"));
  expect(app.texts()).toContain("Could not read this session's context.");
});

test("a session with no prompt yet says so, and is not an error", async () => {
  const app = await inspect("Eve");
  await app.press(tab("Context"));
  expect(app.texts()).toContain(
    "No prompt yet: it is composed once the member has a session",
  );
  expect(app.texts()).toContain("No tools");
  expect(app.texts()).not.toContain("Could not read this session's context.");
});

test("a view still on its way is being read", async () => {
  const app = await inspect("Fay");
  await app.press(tab("Context"));
  await app.wait(motion.reveal + 50);
  expect(app.shows("label:Reading the context…")).toBe(true);
  expect(app.texts()).not.toContain("Could not read this session's context.");
});

test("the sidebar keeps the group's members without a second set of member controls", async () => {
  const app = await open(fixture, {
    width: 1440,
    height: 900,
    locale: "en-US",
  });
  // The members are the sidebar's and the composer's; the right panel keeps conversation-level
  // settings alone, so nothing here offers a member its own Inspect, inventory or actions menu.
  expect(app.texts()).toContain("Website redesign");
  expect(app.texts()).toContain("Fay");
  expect(app.shows("label:Workspace capabilities")).toBe(false);
  expect(app.shows("label:Inspect")).toBe(false);
  expect(app.shows("label:Actions for Ada")).toBe(false);
  expect(app.shows("label:Remove member")).toBe(false);
  // Ordinary chat without files, artifacts, or waiting items hides the empty right panel.
  expect(app.shows("label:Context")).toBe(false);
  expect(app.shows("id:panel-header-toggle")).toBe(false);
});
