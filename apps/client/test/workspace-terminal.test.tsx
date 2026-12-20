import { expect, open, test } from "nsh/test";

// The workspace panel's terminal tab, against the fixture's scripted host
// (`fixtures/task-workspace.tsx`, scenario "terminal"): the tab is drawn only where the host
// declared the terminal ops, and opening it walks the whole call sequence — list, open,
// attach — with the panel's own target, then sends keys and sizes to the one terminal.
// What the host does with those calls is the host's own tests
// (`apps/host/test/terminal*.test.ts`); no PTY is opened here.

const fixture = "./fixtures/task-workspace.tsx";

const openAt = (scenario: string, width = 1440) =>
  open(fixture, {
    width,
    height: 900,
    locale: "en-US",
    platform: "web",
    storage: { scenario },
  });

/** What has been sent to the host, as the fixture's one line says it. */
const sent = (app: Awaited<ReturnType<typeof openAt>>) =>
  (app.texts().find((one) => one.startsWith("Sent:")) ?? "Sent:").trim();

test("the terminal tab is not drawn where the host declared no terminal ops", async () => {
  const app = await openAt("changes");
  await app.waitFor("id:workspace-panel");
  await app.waitFor("label:src/login.ts");
  // The changes and files tabs are there; the terminal tab is not.
  expect(app.shows("text:Changes")).toBe(true);
  expect(app.shows("text:Files")).toBe(true);
  expect(app.shows("text:Terminal")).toBe(false);
});

test("the terminal tab lists, opens and attaches with the panel's own target", async () => {
  const app = await openAt("terminal");
  await app.waitFor("id:workspace-panel");
  await app.waitFor("text:Terminal");
  await app.press("text:Terminal");
  // The panel walks find-then-attach: list first (nothing open), then open, then attach.
  await app.waitUntil(() => sent(app).includes("taskWorkspace.terminalAttach"));
  const said = sent(app);
  expect(said).toContain("taskWorkspace.terminalList");
  expect(said).toContain("taskWorkspace.terminalOpen");
  expect(said).toContain("taskWorkspace.terminalAttach");
  // The calls name the panel's binding, never a path: the host resolves the directory.
  expect(said).not.toContain("/w/task-2");
  // The attach replay drew the kept prompt into the terminal.
  await app.waitUntil(() => app.texts().join(" ").includes("$"));
});

test("sizes and keys go to the one terminal the panel attached", async () => {
  const app = await openAt("terminal");
  await app.waitFor("id:workspace-panel");
  await app.press("text:Terminal");
  await app.waitUntil(() => sent(app).includes("taskWorkspace.terminalAttach"));
  // The nsh Terminal reports its laid-out size; the panel sends it to the host (debounced).
  await app.waitUntil(() => sent(app).includes("taskWorkspace.terminalResize"));
  // Keys typed into the terminal go back as terminalInput.
  await app.type("id:workspace-terminal", "ls");
  await app.waitUntil(() => sent(app).includes("taskWorkspace.terminalInput"));
});
