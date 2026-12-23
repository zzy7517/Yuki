import { expect, open, test } from "nsh/test";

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
  await app.waitFor("label:Files");
  // The changes and files icon tabs are there; the terminal tab is not.
  expect(app.shows("id:workspace-panel >> label:Changes")).toBe(true);
  expect(app.shows("id:workspace-panel >> label:Files")).toBe(true);
  expect(app.shows("label:Terminal")).toBe(false);
  expect(app.shows("id:center-tab-add")).toBe(false);
});

for (const scenario of ["terminal", "group-terminal"]) {
  test(`${scenario} opens a terminal directly from the header when terminal is the only add action`, async () => {
    const app = await openAt(scenario);
    await app.waitFor("id:center-tab-add");
    expect(app.shows("id:center-tab-bar")).toBe(false);
    expect(app.shows("id:workspace-panel >> label:Terminal")).toBe(false);
    expect(sent(app)).not.toContain("taskWorkspace.terminal");
    expect(app.accessibility("id:center-tab-add")?.label).toBe("New terminal");
    await app.press("id:center-tab-add");
    expect(app.shows("role:menuitem[Terminal]")).toBe(false);
    await app.waitUntil(() =>
      sent(app).includes("taskWorkspace.terminalAttach"),
    );
    const said = sent(app);
    expect(said).not.toContain("taskWorkspace.terminalList");
    expect(said).toContain("taskWorkspace.terminalOpen");
    expect(said).toContain("taskWorkspace.terminalAttach");
    // The calls name the panel's binding, never a path: the host resolves the directory.
    expect(said).not.toContain("/w/task-2");
    // The attach replay drew the kept prompt into the terminal.
    await app.waitUntil(() => app.texts().join(" ").includes("$"));
    await app.keyboard.press("cmd+w");
    expect(sent(app)).toContain("taskWorkspace.terminalClose");
    expect(app.shows("id:center-tab-bar")).toBe(false);
  });
}

test("sizes and keys go to the one terminal the panel attached", async () => {
  const app = await openAt("terminal");
  await app.waitFor("id:workspace-panel");
  await app.press("id:center-tab-add");
  await app.waitUntil(() => sent(app).includes("taskWorkspace.terminalAttach"));
  // The nsh Terminal reports its laid-out size; the panel sends it to the host (debounced).
  await app.waitUntil(() => sent(app).includes("taskWorkspace.terminalResize"));
  // Keys typed into the terminal go back as terminalInput.
  await app.type("id:center-terminal-term-1", "ls");
  await app.waitUntil(() => sent(app).includes("taskWorkspace.terminalInput"));
});
