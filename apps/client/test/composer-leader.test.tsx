import { expect, open, test } from "nsh/test";

// The composer of a project's chat on the Leader version's host (`?leader` of the fixture): the
// Leader is who a message that names nobody goes to, shown as the chip first chosen; `@` offers
// every agent that runs on the project's machine, whether or not it took part yet, and says of
// one that works in another topic just now. Two agents of one name are told apart. The Leader
// working elsewhere is said in the bar, and a send the host refuses for it is kept, with the way
// to that topic. A project's main chat before its first message sends to the project, and is
// told of the chat the host made with it.

const input = "id:eta-editor";
const fixture = (variant: string, width = 1440) =>
  open("./composer-fixture.tsx", {
    platform: "macos",
    width,
    height: 900,
    clock: { time: 1000 },
    urlScheme: `eta://fixture/${variant}`,
  });
type App = Awaited<ReturnType<typeof fixture>>;
/** What is written out of a send: where it went, its words, its mode, its files, who it named. */
const sentLine = (app: App) =>
  app.texts().find((text) => text?.startsWith("sent ")) ?? "";
const bo = "label:Bo";
const busyBo = "label:Bo Working in “Pricing page”";

test("a project's chat opens on its Leader, and `@` names every agent of the project's machine, saying who works elsewhere", async () => {
  const app = await fixture("leader-bo-busy");
  await app.waitFor(input);
  // The Leader is the chip first chosen; an agent in another topic says so in its chip.
  expect(app.accessibility("label:Ada")?.selected).toBe(true);
  expect(app.shows("text:Leader")).toBe(true);
  expect(app.shows(busyBo)).toBe(true);
  expect(app.accessibility(busyBo)?.selected).toBe(false);

  await app.type(input, "@");
  await app.waitFor("role:listbox");
  for (const offered of ["Ada", "Bo", "Cyrus"]) {
    expect(app.shows(`label:Mention ${offered}`)).toBe(true);
  }
  // Captain is the host's own: not someone a project's chat can name.
  expect(app.shows("label:Mention Captain")).toBe(false);
  // Only the picker spells out the location. The chip keeps Bo's name.
  expect(app.shows(`${busyBo} >> text:Bo`)).toBe(true);
  expect(app.shows(`${busyBo} >> text:Busy`)).toBe(true);
  expect(
    app.texts().filter((text) => text === "Working in “Pricing page”").length,
  ).toBe(1);

  // Picked, the mention comes with its space.
  await app.press("label:Mention Bo");
  await app.type(input, "check");
  expect(app.shows("role:listbox")).toBe(false);
  expect(app.texts()).toContain("Bo is working in “Pricing page”.");
  expect(app.enabled("label:Send")).toBe(false);
  await app.keyboard.press("enter");
  expect(sentLine(app)).toBe("");
  expect(app.value(input)).toContain("check");
});

test("a chip can be chosen beside the Leader, dropped, and the Leader dropped too: what is left gets the message", async () => {
  const app = await fixture("leader");
  await app.waitFor(input);
  // The Leader and Bo.
  await app.press(bo);
  expect(app.accessibility(bo)?.selected).toBe(true);
  expect(app.accessibility("label:Ada")?.selected).toBe(true);
  // The Leader's chip dropped: Bo alone, and the bar says so.
  await app.press("label:Ada");
  expect(app.accessibility("label:Ada")?.selected).toBe(false);
  expect(app.texts()).toContain("To Bo");
  await app.type(input, "hi");
  await app.press("label:Send");
  await app.waitUntil(() => sentLine(app) !== "");
  expect(sentLine(app)).toBe('sent ["alpha","hi","steer",[]] mentions ["Bo"]');
  // Bo dropped too: nobody is named, so the Leader is back.
  await app.press(bo);
  expect(app.accessibility(bo)?.selected).toBe(false);
  expect(app.accessibility("label:Ada")?.selected).toBe(true);
  await app.type(input, "and now");
  await app.press("label:Send");
  await app.waitUntil(
    () => sentLine(app) !== "" && !sentLine(app).includes("hi"),
  );
  expect(sentLine(app)).toBe('sent ["alpha","and now","steer",[]] mentions []');
});

test("two agents of one name are told apart in `@`, and the one picked is the one written to", async () => {
  const app = await fixture("leader");
  await app.waitFor(input);
  await app.type(input, "@Sam");
  await app.waitFor("role:listbox");
  // The first six of each id, and no more of it.
  expect(app.shows("label:Mention Sam·sam-3f")).toBe(true);
  expect(app.shows("label:Mention Sam·sam-c0")).toBe(true);
  await app.press("label:Mention Sam·sam-c0");
  await app.keyboard.press("enter");
  await app.waitUntil(() => sentLine(app) !== "");
  expect(sentLine(app)).toBe(
    'sent ["alpha","@Sam·sam-c0","steer",[]] mentions ["sam-c0ffee12"]',
  );
});

test("a busy Leader blocks default sends but not a message addressed to a free agent", async () => {
  const app = await fixture("leader-busy");
  await app.waitFor(input);
  expect(app.shows("label:Ada Working in “Pricing page” >> text:Ada")).toBe(
    true,
  );
  expect(
    app.accessibility("label:Ada Working in “Pricing page”")?.selected,
  ).toBe(true);
  expect(app.texts()).toContain("Ada is working in “Pricing page”.");
  await app.type(input, "hello");
  expect(app.enabled("label:Send")).toBe(false);
  await app.clear(input);
  await app.type(input, "@Cyrus check");
  expect(app.enabled("label:Send")).toBe(true);
});

test("a race with a new occupation keeps the refused send with an action to open the topic", async () => {
  const app = await fixture("leader-refuse-busy");
  await app.waitFor(input);

  await app.type(input, "hello");
  await app.press("label:Send");
  await app.waitFor("label:Open topic");
  // The words stay, on a row that can be retried, edited or dropped.
  expect(app.texts()).toContain("Not sent: Ada is working in another topic");
  expect(app.enabled("label:Retry")).toBe(true);
  expect(app.enabled("label:Edit")).toBe(true);
  expect(app.enabled("label:Discard")).toBe(true);
  expect(app.texts()).toContain(
    "The message was not sent. Open that topic to follow it, or wait for it to finish and send again.",
  );
  await app.press("label:Open topic");
  await app.waitFor("text:opened topic-ada");
  // Edit puts the words back in the box, as they were.
  await app.press("label:Edit");
  await app.waitUntil(() => app.texts().includes("hello"));
  expect(app.shows("label:Retry")).toBe(false);
});

test("the first message of a project's main chat goes to the project, and the page is told of the chat it made", async () => {
  const app = await fixture("pending");
  await app.waitFor(input);
  // Nobody took part yet: the Leader is the one addressed, and no file can go along (there is
  // no chat to attach to until the host makes one).
  expect(app.accessibility("label:Ada")?.selected).toBe(true);
  expect(app.texts()).not.toContain("Ada replies now");
  expect(app.shows("label:Attach files")).toBe(false);
  await app.type(input, "first words");
  await app.press("label:Send");
  await app.waitFor("text:made new-main");
  expect(sentLine(app)).toBe(
    'sent ["main of site true","first words","steer",[]] mentions []',
  );
});

test("on a phone the chips read the same, without the Leader's caption", async () => {
  const app = await fixture("leader-bo-busy", 390);
  await app.waitFor(input);
  expect(app.accessibility("label:Ada")?.selected).toBe(true);
  expect(app.shows(busyBo)).toBe(true);
  expect(app.shows("text:Leader")).toBe(false);
  await app.type(input, "@");
  await app.waitFor("role:listbox");
  expect(app.shows("label:Mention Cyrus")).toBe(true);
});

test("an `@` is for the one message it is in: the next goes to the Leader again", async () => {
  const app = await fixture("leader");
  await app.waitFor(input);
  // Typed by hand, `@Bo` names Bo, as the picker's block does.
  await app.type(input, "@Bo check this");
  await app.press("label:Send");
  await app.waitUntil(() => sentLine(app) !== "");
  expect(sentLine(app)).toBe(
    'sent ["alpha","@Bo check this","steer",[]] mentions ["Bo"]',
  );
  // The chips are back on the Leader, and so is the bar.
  expect(app.accessibility("label:Ada")?.selected).toBe(true);
  expect(app.accessibility(bo)?.selected).toBe(false);
  await app.type(input, "thanks, and what about Y?");
  await app.press("label:Send");
  await app.waitUntil(
    () => sentLine(app) !== "" && !sentLine(app).includes("@Bo"),
  );
  expect(sentLine(app)).toBe(
    'sent ["alpha","thanks, and what about Y?","steer",[]] mentions []',
  );
  // A slash command after it is the Leader's own, not carried to Bo as words.
  await app.type(input, "/compact");
  await app.press("label:Send");
  await app.waitUntil(() => sentLine(app).includes("/compact"));
  expect(sentLine(app)).toBe(
    'sent ["alpha","/compact","steer",[]] mentions []',
  );
});

test("`@` in a code block, in inline code or in a quote names nobody: the Leader goes", async () => {
  const app = await fixture("leader");
  await app.waitFor(input);
  // A code block holding an `@Ada`.
  await app.type(input, "```");
  await app.keyboard.press("enter");
  await app.type(input, "@Ada please review");
  await app.keyboard.press("mod+enter");
  await app.type(input, "your view?");
  expect(app.shows("id:composer-nameless")).toBe(false);
  await app.press("label:Send");
  await app.waitUntil(() => sentLine(app) !== "");
  expect(sentLine(app)).toContain("@Ada please review");
  expect(sentLine(app).endsWith("mentions []")).toBe(true);

  // Inline code.
  await app.type(input, "see `@Ada` here");
  expect(app.shows("id:composer-nameless")).toBe(false);
  await app.press("label:Send");
  await app.waitUntil(
    () => sentLine(app) !== "" && sentLine(app).includes("see"),
  );
  expect(sentLine(app).endsWith("mentions []")).toBe(true);

  // A quote.
  await app.type(input, "> @Ada what do you think");
  expect(app.shows("id:composer-nameless")).toBe(false);
  await app.press("label:Send");
  await app.waitUntil(
    () => sentLine(app) !== "" && sentLine(app).includes("what do you think"),
  );
  expect(sentLine(app).endsWith("mentions []")).toBe(true);
});

test("an `@name` that names nobody is said in the composer, and the message waits until it is fixed or taken out", async () => {
  const app = await fixture("leader");
  await app.waitFor(input);
  await app.type(input, "@Nobody can you look?");
  expect(app.shows("id:composer-nameless")).toBe(true);
  expect(app.texts()).toContain(
    "“@Nobody” names no agent here. Pick one with @, or take it out, to send.",
  );
  expect(app.enabled("label:Send")).toBe(false);
  // Enter does not send it either: nothing falls back to the Leader unseen.
  await app.keyboard.press("enter");
  expect(sentLine(app)).toBe("");
  // Taken out (the list is open over the `@`: Escape closes it first), the message goes to the Leader.
  await app.keyboard.press("escape");
  await app.clear(input);
  await app.type(input, "can you look?");
  expect(app.shows("id:composer-nameless")).toBe(false);
  expect(app.enabled("label:Send")).toBe(true);
  await app.press("label:Send");
  await app.waitUntil(() => sentLine(app) !== "");
  expect(sentLine(app)).toBe(
    'sent ["alpha","can you look?","steer",[]] mentions []',
  );

  // Two agents of one name: `@Sam` by hand names neither, and says so until one is picked.
  await app.type(input, "@Sam hi");
  await app.keyboard.press("escape");
  expect(app.texts()).toContain(
    "“@Sam” names no agent here. Pick one with @, or take it out, to send.",
  );
  expect(app.enabled("label:Send")).toBe(false);
});

test("what the chips keep is the next message's; an `@` is one message's and leaves that choice alone", async () => {
  const app = await fixture("leader");
  await app.waitFor(input);
  // Bo alone is kept.
  await app.press(bo);
  await app.press("label:Ada");
  await app.type(input, "@Cyrus quick one");
  await app.press("label:Send");
  await app.waitUntil(() => sentLine(app) !== "");
  expect(sentLine(app)).toBe(
    'sent ["alpha","@Cyrus quick one","steer",[]] mentions ["Cyrus"]',
  );
  // Bo is still what the chips keep, and the next message is Bo's.
  expect(app.accessibility(bo)?.selected).toBe(true);
  expect(app.texts()).toContain("To Bo");
  await app.type(input, "and the rest");
  await app.press("label:Send");
  await app.waitUntil(
    () => sentLine(app) !== "" && !sentLine(app).includes("@Cyrus"),
  );
  expect(sentLine(app)).toBe(
    'sent ["alpha","and the rest","steer",[]] mentions ["Bo"]',
  );
});

test("/clear and /new before a main chat's first message clear nothing and go nowhere: there is no chat yet", async () => {
  const app = await fixture("pending");
  await app.waitFor(input);
  await app.type(input, "/clear");
  await app.press("label:Send");
  await app.waitFor(
    "text:Nothing to clear yet: the chat begins with its first message.",
  );
  expect(sentLine(app)).toBe("");
  expect(app.texts().some((text) => text?.startsWith("reset "))).toBe(false);
  expect(app.value(input)).toBe("");
  await app.type(input, "/new");
  await app.press("label:Send");
  await app.waitUntil(() => app.value(input) === "");
  expect(sentLine(app)).toBe("");
  expect(app.texts().some((text) => text?.startsWith("reset "))).toBe(false);
});

test("one busy recipient blocks the whole selection until it is removed", async () => {
  const app = await fixture("leader-bo-busy");
  await app.waitFor(input);
  await app.press(busyBo);
  await app.type(input, "for both");
  expect(app.enabled("label:Send")).toBe(false);
  expect(app.texts()).toContain("Bo is working in “Pricing page”.");
  await app.press(busyBo);
  expect(app.enabled("label:Send")).toBe(true);
});

test("deleting one of several recipients never silently narrows the selection", async () => {
  const app = await fixture("leader-remove-bo");
  await app.waitFor(input);
  await app.press(bo);
  await app.type(input, "for Ada and Bo");
  await app.press("label:Remove Bo");
  expect(app.enabled("label:Send")).toBe(false);
  await app.keyboard.press("enter");
  expect(sentLine(app)).toBe("");
  await app.press("label:Remove unavailable recipients");
  await app.press("label:Send");
  await app.waitUntil(() => sentLine(app) !== "");
  expect(sentLine(app)).toContain('mentions ["Ada"]');
});

test("a deleted chip stays unresolved until explicitly removed, also when it was the only recipient", async () => {
  const app = await fixture("leader-remove-bo");
  await app.waitFor(input);
  await app.press(bo);
  await app.press("label:Ada");
  await app.type(input, "for Bo");
  await app.press("label:Remove Bo");
  expect(app.enabled("label:Send")).toBe(false);
  await app.keyboard.press("enter");
  expect(sentLine(app)).toBe("");
  await app.press("label:Remove unavailable recipients");
  expect(app.value(input)).toBe("for Bo");
  expect(app.accessibility("label:Ada")?.selected).toBe(true);
  expect(app.enabled("label:Send")).toBe(true);
});
