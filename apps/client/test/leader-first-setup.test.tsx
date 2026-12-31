import { type App, expect, open, test } from "nsh/test";

// The first Leader. Asked for one unasked, the host seats this computer's one agent or its
// default; where that one cannot be a Leader (the host's `canLead` false, as with Mistral Vibe),
// it seats nobody and names the one it passed over (`global_leader_required`, `agentId`). The
// home says why, in a line of its own over what it offers to choose or make one, and nothing is
// chosen in its place. On fixtures/leader-workspace.tsx with "passed-over" in the address, and
// "vibe-default" (the default agent cannot be a Leader, others can) or "vibe-only" (no agent on
// this computer can).

const fixture = "./fixtures/leader-workspace.tsx";
const HINT =
  "Vibe Worker cannot be a Leader: its tools cannot be limited. Choose another agent, or make a new one.";
const UNASKED = "call:conversations.ensureGlobalLeader {}";

async function home(address: string, width = 1440, height = 900) {
  const app = await open(fixture, {
    platform: "web",
    width,
    height,
    locale: "en-US",
    urlScheme: `yuki://fixture/leader${address}/`,
  });
  await app.waitFor("text:Choose a Leader");
  return app;
}
/** What the host was asked, in order. */
const calls = (app: App) =>
  app
    .texts()
    .flatMap((text) => (text?.startsWith("call:") ? text.split("\n") : []));
const askedOfLeader = (app: App) =>
  calls(app).filter((call) =>
    call.startsWith("call:conversations.ensureGlobalLeader"),
  );
/**
 * The home asked once for a Leader unasked, was answered with the one it passed over, says so,
 * and is a page to choose on: nothing blank, nothing asked again, nothing chosen for the person.
 */
async function expectLeftToChoose(app: App) {
  await app.waitFor("text:Choose a Leader");
  await app.wait(1000);
  expect(app.texts()).toContain(HINT);
  expect(app.shows("label:Choose a Leader")).toBe(true);
  expect(app.shows("role:button[New agent…]")).toBe(true);
  expect(askedOfLeader(app)).toEqual([UNASKED]);
}

test("where the default agent cannot be a Leader, the first Leader is left to the person, and the home says why", async () => {
  const app = await home("-global-home-passed-over-vibe-default");
  await expectLeftToChoose(app);

  // The one passed over is in the list, saying why it cannot be picked; the others are as before.
  await app.press("label:Choose a Leader");
  await app.waitFor("role:menuitemradio[Ada]");
  expect(app.enabled("role:menuitemradio[Vibe Worker]")).toBe(false);
  expect(app.enabled("role:menuitemradio[Ada]")).toBe(true);
  expect(app.shows("text:Cannot be a Leader")).toBe(true);
  await app.type("label:Search agents", "vibe");
  await app.keyboard.press("enter");
  expect(askedOfLeader(app)).toEqual([UNASKED]);
  expect(app.shows("role:menuitemradio[Ada]")).toBe(false);
  await app.press("label:Clear search");
  await app.waitFor("role:menuitemradio[Ada]");

  // The person's own choice is what the host is asked of, and the home is that chat.
  await app.press("role:menuitemradio[Ada]");
  await app.waitUntil(() =>
    askedOfLeader(app).includes(
      'call:conversations.ensureGlobalLeader {"agentId":"ada"}',
    ),
  );
  await app.waitFor("text:Across all projects.");
  expect(app.texts().join("\n")).not.toContain("cannot be a Leader");
  await app.dispose();
});

for (const [width, height] of [
  [1440, 900],
  [390, 844],
]) {
  test(`where no agent can be a Leader, the home says of the one it passed over, and offers to make one, at ${width}`, async () => {
    const app = await home("-global-home-passed-over-vibe-only", width, height);
    await expectLeftToChoose(app);
    // The list has nobody to pick, and says so; the reason stays over it, not in it.
    await app.press("label:Choose a Leader");
    await app.waitFor("text:No agent on This computer can be a Leader yet");
    expect(app.shows("role:menuitemradio[Vibe Worker]")).toBe(false);
    expect(app.texts()).toContain(HINT);
    await app.dispose();
  });
}
