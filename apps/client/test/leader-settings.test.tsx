import type { App } from "nsh/test";
import { expect, open, test } from "nsh/test";

// The Leader field of a project's settings on the Leader version's host
// (`fixtures/leader-settings.tsx`): where the project's machine has no agent, the field offers
// the agent creator for that machine, and the agent the creator makes is made the project's
// Leader at once; two agents of one name are told apart there as `@` tells them.

const fixture = "./fixtures/leader-settings.tsx";

async function settings(address = "") {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: `eta://fixture/leader-settings${address}`,
  });
  await app.waitFor("role:combobox[Leader]");
  return app;
}

/** What the host was asked, in order. */
const calls = (app: App) =>
  app
    .texts()
    .flatMap((text) => (text?.startsWith("call:") ? text.split("\n") : []));

test("a project on a machine with no agent offers the creator there, and the agent it makes becomes the Leader", async () => {
  const app = await settings();
  await app.waitFor("text:No Leader yet");
  expect(app.shows("text:Ada")).toBe(false);

  // Opened, the field has nobody to choose from: it says which machine, and offers the creator.
  await app.press("role:combobox[Leader]");
  await app.waitFor("role:button[New agent…]");
  expect(app.shows("text:No agent on lab yet")).toBe(true);

  // The creator is opened for the project's machine, with a way to hand back what it makes;
  // nothing is asked of the host until an agent exists.
  await app.press("role:button[New agent…]");
  await app.waitFor("text:creator:m-lab");
  expect(
    calls(app).some((call) => call.startsWith("call:projects.setLeader")),
  ).toBe(false);

  // The agent made there is chosen at once, as a pick from the list would be.
  await app.press("role:button[Made agent]");
  await app.waitUntil(() =>
    calls(app).includes(
      'call:projects.setLeader {"projectId":"duo","agentId":"nova"}',
    ),
  );
  await app.waitFor("text:Nova is the Leader now");
  // The field names her as chosen.
  await app.waitFor("text:Nova");
  expect(app.shows("text:No Leader yet")).toBe(false);
  await app.dispose();
});

test("the Leader field tells two agents of one name apart, as `@` does, and names the chosen one that way", async () => {
  const app = await settings("-solo");
  // The project's Leader is the first Sam: the field says which.
  await app.waitFor("text:Sam·sam-01");
  expect(app.shows("text:Sam·sam-02")).toBe(false);
  await app.press("role:combobox[Leader]");
  await app.waitFor("role:option[Sam·sam-01]");
  expect(app.shows("role:option[Sam·sam-02]")).toBe(true);
  // The other Sam chosen: the host is asked for him by id, and the field names him as the list did.
  await app.press("role:option[Sam·sam-02]");
  await app.waitUntil(() =>
    calls(app).includes(
      'call:projects.setLeader {"projectId":"solo","agentId":"sam-02"}',
    ),
  );
  await app.waitUntil(() => !app.shows("role:option[Sam·sam-01]"));
  await app.waitFor("text:Sam·sam-02");
  expect(app.shows("text:Sam·sam-01")).toBe(false);
  await app.dispose();
});
