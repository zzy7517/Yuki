import type { App } from "nsh/test";
import { expect, open, test } from "nsh/test";

// The runtime field of a project's settings on the new version's host
// (`fixtures/leader-settings.tsx`): where the project's machine has no agent, the picker offers
// the agent creator for that machine, and the agent the creator makes becomes the project's
// runtime at once; two agents of one name are offered both, and the one chosen is asked for by
// its id.

const fixture = "./fixtures/leader-settings.tsx";

async function settings(address = "") {
  const app = await open(fixture, {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: `yuki://fixture/leader-settings${address}`,
  });
  await app.waitFor("id:runtime-picker");
  return app;
}

/** What the host was asked, in order. */
const calls = (app: App) =>
  app
    .texts()
    .flatMap((text) => (text?.startsWith("call:") ? text.split("\n") : []));

test("a project on a machine with no agent makes its runtime of an agent created there", async () => {
  const app = await settings();
  await app.waitFor("text:Project override");
  expect(app.shows("text:Nova")).toBe(false);
  // The field with nobody chosen is titled as what it is: the project's runtime.
  await app.waitFor("id:runtime-picker >> text:Choose project runtime");

  // Opened, the picker has nobody to choose from: the creator is offered for the machine.
  await app.press("id:runtime-picker");
  await app.waitFor("label:New agent");
  // The creator is opened for the project's machine; nothing is asked of the host until an
  // agent exists.
  await app.press("label:New agent");
  await app.waitFor("label:Name");
  expect(
    calls(app).some((call) => call.startsWith("call:projects.setRuntime")),
  ).toBe(false);
  await app.type("label:Name", "Nova");
  await app.press("label:Next");
  await app.type("label:Instructions", "Answer for the project");
  await app.press("label:Create");

  // The agent made there is chosen at once, as a pick from the list would be.
  await app.waitUntil(() =>
    calls(app).some((call) => call.startsWith("call:agents.create ")),
  );
  await app.waitUntil(() =>
    calls(app).includes(
      'call:projects.setRuntime {"projectId":"duo","previousAgentId":null,"agentId":"nova"}',
    ),
  );
  // The field names her as chosen.
  await app.waitFor("id:runtime-picker >> text:Nova · Codex · model · lab");
  await app.dispose();
});

test("the runtime picker offers two agents of one name, and asks for the one chosen by its id", async () => {
  const app = await settings("-solo");
  // The project's runtime is the first Sam.
  await app.waitFor(
    "id:runtime-picker >> text:Sam · Codex · model · This computer",
  );
  await app.press("id:runtime-picker");
  await app.waitFor("role:radio[Sam]");
  expect(app.count("role:radio[Sam]")).toBe(2);
  // The second Sam chosen: the host is asked for him by id.
  await app.press("role:radio[Sam] >> nth=1");
  await app.waitUntil(() =>
    calls(app).includes(
      'call:projects.setRuntime {"projectId":"solo","previousAgentId":"sam-01","agentId":"sam-02"}',
    ),
  );
  await app.dispose();
});
