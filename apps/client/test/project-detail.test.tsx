import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/project-detail.tsx";

type App = Awaited<ReturnType<typeof open>>;
const opened = async (app: App, name = "Notes") => {
  await app.waitFor("text:Notes");
  await app.press(`label:${name}`);
  await app.waitFor("text:Properties");
};
/** The calls so far, each its own line as the fixture writes them. */
const calls = (app: App) => app.texts().flatMap((text) => text.split("\n"));
const hasCall = (app: App, call: string) => calls(app).includes(call);
const description = "label:Description";

test("a project can start without a folder and offers to link one", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/multi-dir",
  });
  await app.waitFor("label:Add project");
  await app.press("label:Add project");
  await app.waitFor("label:Create empty project");
  await app.press("label:Create empty project");
  await app.waitFor("label:Name");
  await app.type("label:Name", "Release");
  await app.press("label:Create");
  await app.waitFor("label:Link directory");
  expect(app.shows("text:Link a directory on the project page first")).toBe(
    true,
  );
  expect(hasCall(app, 'projects.createEmpty {"name":"Release"}')).toBe(true);
});

test("a local project sets the default branch for just the selected Git directory", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/multi-dir",
  });
  await opened(app);
  await app.press("label:Manage sdk");
  await app.press("label:Set default branch");
  await app.waitFor("label:Default branch");
  await app.type("label:Default branch", "release/v3");
  await app.press("label:Save branch");
  await app.waitUntil(() =>
    hasCall(
      app,
      'projects.setDirectoryDefaultBranch {"projectId":"p-notes","directoryId":"dir-sdk","defaultBranch":"release/v3"}',
    ),
  );
  await app.waitFor("text:Default branch: release/v3");
  await app.press("label:Manage sdk");
  await app.press("label:Set default branch");
  await app.waitFor("label:Clear branch");
  await app.press("label:Clear branch");
  await app.press("label:Save branch");
  await app.waitUntil(() =>
    hasCall(
      app,
      'projects.setDirectoryDefaultBranch {"projectId":"p-notes","directoryId":"dir-sdk","defaultBranch":null}',
    ),
  );
  expect(app.shows("text:Default branch: release/v3")).toBe(false);
});

test("a project sends the selected directory id and explains when a link must stay", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/multi-dir",
  });
  await opened(app);
  await app.press("label:Manage sdk");
  await app.press("label:Make primary");
  await app.waitUntil(() =>
    hasCall(
      app,
      'projects.setPrimaryDirectory {"projectId":"p-notes","directoryId":"dir-sdk"}',
    ),
  );
  await app.press("label:Manage sdk");
  await app.press("label:Unlink directory");
  await app.waitFor(
    "text:Unlink ~/sdk from this project? Files and other projects stay unchanged.",
  );
  await app.press("label:Unlink directory");
  await app.waitFor(
    "text:Used by 2 chats and 3 tasks. This directory must stay linked.",
  );
});

test("the page tells what the project is and how its tasks stand, and saves what the user writes for the agents", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await opened(app);
  expect(app.shows("text:~/notes")).toBe(true);
  expect(app.shows("text:Git repository")).toBe(true);
  expect(app.shows("text:1m")).toBe(true);
  expect(app.texts()).toContain(
    "Agents read this when a task of this project starts",
  );
  // The one task of both projects is on this project's board too.
  for (const tile of ["To do 2", "Completed 1", "Backlog 0", "In progress 0"]) {
    expect(app.shows(`label:${tile}`)).toBe(true);
  }
  // Nothing to save until something is written.
  expect(app.value(description)).toBe("Keep it short.");
  expect(app.shows("label:Save")).toBe(false);

  await app.type(description, " Say who runs it.");
  await app.press("label:Save");
  await app.waitUntil(() =>
    hasCall(
      app,
      'projects.update {"projectId":"p-notes","description":"Keep it short. Say who runs it."}',
    ),
  );
  await app.waitFor("id:toast");
  expect(app.texts()).toContain("Description saved");
  await app.waitUntil(() => !app.shows("label:Save"));

  // A refusal keeps what was written and says why; Cancel puts back what was saved.
  await app.type(description, " A secret.");
  await app.press("label:Save");
  await app.waitFor(
    "text:The description is too long: at most 10000 characters.",
  );
  expect(app.value(description)).toBe(
    "Keep it short. Say who runs it. A secret.",
  );
  await app.press("label:Cancel");
  expect(app.value(description)).toBe("Keep it short. Say who runs it.");

  // Cleared, it is saved as empty, and the page says there is nothing yet.
  await app.clear(description);
  await app.press("label:Save");
  await app.waitUntil(() =>
    hasCall(app, 'projects.update {"projectId":"p-notes","description":""}'),
  );
  await app.waitFor(
    "text:Write what agents should know before they start a task here",
  );
});

test("a project with no description and no task says so, as a plain folder", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await opened(app, "Site");
  expect(app.shows("text:Plain folder")).toBe(true);
  expect(app.shows("text:1h")).toBe(true);
  expect(app.value(description)).toBe("");
  expect(app.shows("label:To do 2")).toBe(true);
  expect(app.shows("label:Completed 0")).toBe(true);
  // A cancelled task is off the board as the host counts it: no tile of its own, so the tiles
  // add up to the count by the title.
  expect(app.shows("label:Cancelled 1")).toBe(false);
  expect(app.shows("label:Cancelled 0")).toBe(false);
});

for (const [width, height] of [
  [1280, 800],
  [390, 844],
] as const) {
  test(`a task opened in a project's page closes when the page is left, at ${width}`, async () => {
    const app = await open(fixture, { width, height, locale: "en-US" });
    const card = (title: string) => `label:${title}`;
    /** The page's own back, in its header above the task chat's own back button. */
    const pageBack = () => {
      const at = (index: number) =>
        expectPresent(app.layout(`label:Back >> nth=${index}`));
      return app.count("label:Back") > 1 && at(0).y > at(1).y
        ? "label:Back >> nth=1"
        : "label:Back >> nth=0";
    };
    const note = "text:Every evening, a line a page.";
    const openedTask = () =>
      app
        .texts()
        .find((text) => text.startsWith("Opened task: "))
        ?.slice(13);
    await opened(app);
    if (width === 390) {
      await app.press("label:Tasks");
    }
    if (width === 1280) {
      expect(app.shows("label:Board")).toBe(false);
      expect(app.shows("label:Plan")).toBe(false);
    }
    await app.press(card("Write the notes"));
    await app.waitFor(note);
    expect(openedTask()).toBe("t1");

    // Back to the Overview, on a phone, where the rail is a tab of its own: the task goes with
    // the tab, and does not come back with it. A computer has the rail beside the tasks, so it
    // leaves by the page's back instead, below.
    if (width === 390) {
      await app.press("label:Overview");
      await app.waitUntil(() => !app.shows(note));
      expect(openedTask()).toBe("");
      await app.press("label:Tasks");
      await app.waitFor("text:Write the notes");
      expect(app.shows(note)).toBe(false);
    }

    // Open again, and off the page by the header's back: closed, and the next project's board
    // stands without it. On a computer the task is still open, beside the rail.
    if (width === 390) {
      await app.press(card("Write the notes"));
    }
    await app.waitFor(note);
    await app.press(pageBack());
    await app.waitFor("label:Add project");
    expect(openedTask()).toBe("");
    await app.press("label:Site");
    await app.waitFor("text:Properties");
    if (width === 390) {
      await app.press("label:Tasks");
    }
    await app.waitFor("text:Ship the site");
    expect(app.shows(note)).toBe(false);
    expect(app.shows("text:Write the notes")).toBe(false);

    // In again: the board shows, not the task that was open in it before.
    await app.press(pageBack());
    await app.press("label:Notes");
    await app.waitFor("text:Properties");
    if (width === 390) {
      await app.press("label:Tasks");
    }
    await app.waitFor("text:Write the notes");
    expect(app.shows(note)).toBe(false);
  });
}

test("a project put away with its task open leaves no task open in the list", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  const note = "text:The hero, then the pricing.";
  const openedTask = () =>
    app
      .texts()
      .find((text) => text.startsWith("Opened task: "))
      ?.slice(13);
  await opened(app, "Site");
  await app.press("label:Ship the site");
  await app.waitFor(note);
  await app.press("label:Project actions");
  await app.waitFor("label:Remove project");
  await app.press("label:Remove project");
  await app.waitFor("text:Remove this project?");
  await app.press("label:Remove project");
  await app.waitFor("label:Add project");
  expect(openedTask()).toBe("");
  expect(app.shows(note)).toBe(false);
  // Back in the project (from the put away), it is the board that shows, not the task.
  await app.press("label:Projects");
  await app.press("label:Archived");
  await app.waitFor("text:Site");
  await app.press("label:Site");
  await app.waitFor(
    "text:This project was removed. Restore it to see it in the list again",
  );
  expect(app.shows(note)).toBe(false);
  await app.waitFor("text:Ship the site");
  expect(app.shows(note)).toBe(false);
});

test("a restoration that is refused is said under the header, where its menu is, until put away", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    storage: { restore: "fails" },
  });
  await opened(app);
  await app.press("label:Project actions");
  await app.press("label:Remove project");
  await app.waitFor("text:Remove this project?");
  await app.press("label:Remove project");
  await app.waitFor("label:Add project");
  // Put away, it is still of the list under All: its page again, and the restoration refused.
  await app.press("label:Notes");
  await app.waitFor(
    "text:This project was removed. Restore it to see it in the list again",
  );
  await app.press("label:Project actions");
  await app.waitFor("label:Restore project");
  await app.press("label:Restore project");
  await app.waitFor("text:the disk is full");
  // Not in the description's place: that stays as it was, with nothing to save.
  expect(app.shows("label:Save")).toBe(false);
  expect(app.value(description)).toBe("Keep it short.");
  await app.press("label:Dismiss error");
  await app.waitUntil(() => !app.shows("text:the disk is full"));
  expect(
    app.shows(
      "text:This project was removed. Restore it to see it in the list again",
    ),
  ).toBe(true);
});

test("a host with no task board shows no count of tasks and no tab for them", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    storage: { board: "none" },
  });
  await app.waitFor("text:Notes");
  await app.press("label:Notes");
  await app.waitFor("text:Description");
  expect(app.shows("text:Progress")).toBe(false);
  // And what stands in its place stands once: one section head, one box to write in.
  expect(app.count("label:Description")).toBe(2);
  expect(app.shows("label:See the tasks")).toBe(false);
  expect(app.shows("label:Backlog 0")).toBe(false);
  expect(app.shows("label:Tasks")).toBe(false);
  expect(app.shows("label:Overview")).toBe(false);
});

for (const [width, height] of [
  [1280, 800],
  [390, 844],
] as const) {
  test(`the project can be renamed, removed (which only puts it away) and restored, at ${width}`, async () => {
    const app = await open(fixture, {
      width,
      height,
      locale: "en-US",
    });
    await opened(app);

    // Cancelled, the removal does nothing.
    await app.press("label:Project actions");
    await app.waitFor("label:Remove project");
    await app.press("label:Remove project");
    await app.waitFor("text:Remove this project?");
    expect(app.texts()).toContain(
      "It leaves the list. Nothing is deleted from the disk, and its tasks and conversations stay.",
    );
    await app.press("label:Cancel");
    await app.waitUntil(() => !app.shows("text:Remove this project?"));
    expect(app.shows("text:Properties")).toBe(true);

    await app.press("label:Project actions");
    await app.press("label:Rename");
    await app.waitFor("text:Rename project");
    await app.clear("label:Name");
    await app.type("label:Name", "Notebook");
    await app.press("label:Save");
    await app.waitUntil(() =>
      hasCall(app, 'projects.update {"projectId":"p-notes","name":"Notebook"}'),
    );
    await app.waitFor("text:Notebook");

    // Removed, it leaves the list for the put away, where it is restored from its page.
    await app.press("label:Project actions");
    await app.press("label:Remove project");
    await app.waitFor("text:Remove this project?");
    await app.press("label:Remove project");
    await app.waitUntil(() =>
      hasCall(app, 'projects.update {"projectId":"p-notes","archived":true}'),
    );
    await app.waitFor("label:Add project");
    // It is of the put away now: not among the active, there among the archived.
    await app.press("label:Projects");
    await app.press("label:Active");
    await app.waitFor("text:Site");
    expect(app.shows("text:Notebook")).toBe(false);
    await app.press("label:Projects");
    await app.press("label:Archived");
    await app.waitFor("text:Notebook");
    await app.press("label:Notebook");
    await app.waitFor(
      "text:This project was removed. Restore it to see it in the list again",
    );
    await app.press("label:Project actions");
    await app.waitFor("label:Restore project");
    await app.press("label:Restore project");
    await app.waitUntil(() =>
      hasCall(app, 'projects.update {"projectId":"p-notes","archived":false}'),
    );
    // Restored, it is of the active again: back on the list, under All.
    await app.press("label:Back");
    await app.waitFor("label:Add project");
    expect(app.shows("text:Notebook")).toBe(false);
    await app.press("label:Projects");
    await app.press("label:All");
    await app.waitFor("text:Notebook");
    expect(app.shows("text:Site")).toBe(true);
  });
}

test("the page says it in Chinese", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "zh-CN",
  });
  await app.waitFor("text:Notes");
  await app.press("label:Notes");
  await app.waitFor("text:进度");
  for (const text of [
    "进度",
    "属性",
    "资源",
    "描述",
    "这个项目的任务开始时，智能体会读到这段话",
    "Git 仓库",
    "待办",
    "已完成",
  ]) {
    expect(app.texts()).toContain(text);
  }
  expect(app.shows("label:项目操作")).toBe(true);
  expect(app.shows("label:待办 2")).toBe(true);
  expect(app.shows("label:已完成 1")).toBe(true);
});

test("on a host that makes groups, the page has a Groups tab: this project's groups alone, one opened by a press, and a new one made here", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    storage: { talks: "yes" },
  });
  await opened(app);
  await app.press("label:Chats");
  await app.waitFor("label:Planners");
  // The one that changed last first; another project's group is not here.
  expect(app.texts().indexOf("Planners")).toBeLessThan(
    app.texts().indexOf("Quiet"),
  );
  expect(app.shows("label:Elsewhere")).toBe(false);
  expect(app.texts()).toContain("Ship it Friday");
  expect(app.texts()).toContain("2 agents");
  // One member of a group reads in the singular.
  expect(app.texts()).toContain("1 agent");
  expect(app.texts()).not.toContain("1 agents");
  expect(app.texts()).toContain("No messages yet");
  await app.press("label:Planners");
  await app.waitUntil(() =>
    app.texts().some((text) => text.startsWith("Opened group: c-planners")),
  );
  await app.press("label:New topic");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("New group in: p-notes")),
  );
});

test("a task and a group that work in two projects are on each project's page", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    storage: { talks: "yes" },
  });
  await opened(app);
  // The notes' board has the task of both; so does the site's.
  await app.press("label:Tasks");
  await app.waitFor("text:Both of them");
  await app.press("label:Back");
  await app.waitFor("text:Notes");
  await opened(app, "Site");
  await app.press("label:Tasks");
  await app.waitFor("text:Both of them");
  // The group of both is listed under each of them.
  await app.press("label:Chats");
  await app.waitFor("label:Both");
  await app.press("label:Back");
  await app.waitFor("text:Notes");
  await opened(app);
  await app.press("label:Chats");
  await app.waitFor("label:Both");
});

test("on a host without the op, the page has no Groups tab", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await opened(app);
  expect(app.shows("label:Chats")).toBe(false);
});

test("on a host that runs tasks on its SSH hosts too, a remote project's page has New open, and its description is read by its agents", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    storage: { runs: "yes" },
  });
  await opened(app, "Lab site");
  // Said of the project: where it is, and that things run there.
  expect(
    app
      .texts()
      .some((text) =>
        text.startsWith(
          "This project is on the SSH host lab: its chats run there",
        ),
      ),
  ).toBe(true);
  // The description is for the agents that take its tasks, as on this computer.
  expect(
    app
      .texts()
      .some((text) =>
        text.startsWith(
          "Write what agents should know before they start a task here",
        ),
      ),
  ).toBe(true);
  expect(app.texts().some((text) => text.includes("can't be started"))).toBe(
    false,
  );
  expect(app.enabled("label:New")).toBe(true);
  await app.press("label:New");
  // The task is made in that project, as from a project of this computer: its name, and the
  // machine the rail names for it.
  await app.waitFor("label:Title");
  expect(app.texts()).toContain("Lab site");
  expect(app.shows("text:lab")).toBe(true);
});

test("while the link to the project's host is down, its page says what is there goes on, and offers the way to connect it", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    storage: { runs: "yes", lab: "down" },
  });
  await opened(app, "Lab site");
  await app.waitFor(
    "text:lab isn't connected. Its agents, chats and tasks go on there; they show once it is.",
  );
  await app.press("label:Connect");
  await app.waitUntil(() =>
    app
      .texts()
      .some((line) => line.startsWith('sshHosts.connect {"hostId":"s-lab"}')),
  );
  expect(app.texts().includes('sshHosts.connect {"hostId":"s-lab"}')).toBe(
    true,
  );
});

test("a Git project offers LayerFS guidance on its SSH machine, plain folders do not", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 980,
    locale: "en-US",
    storage: { runs: "yes" },
    urlScheme: "yuki://fixture/layer-guide",
  });
  await opened(app, "Lab site");
  await app.waitFor("text:lab · New isolated tasks use Git worktree");
  expect(app.shows("label:Copy command")).toBe(false);
  await app.press("label:Show command");
  await app.waitFor("text:Rocky Linux 9.7");
  await app.waitFor("text:sudo dnf install fuse3");
  await app.waitFor("label:Copy command");
  expect(hasCall(app, 'layerfs.guide {"machineId":"m-lab"}')).toBe(true);
  expect(app.texts().join(" ")).not.toContain("layerfs.install ");
  await app.press("label:Back");
  await opened(app, "Site");
  expect(app.shows("label:Show command")).toBe(false);
});

test("installs directly from the project overview and refreshes the SSH machine", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 980,
    locale: "en-US",
    storage: { runs: "yes" },
    urlScheme: "yuki://fixture/layer-ready",
  });
  await opened(app, "Lab site");
  await app.waitFor("label:Install and enable");
  expect(app.shows("text:Rocky Linux 9.7")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("layerfs.install ");
  await app.press("label:Install and enable");
  await app.waitFor("text:Setting up LayerFS and checking the mount…");
  await app.waitFor("label:Disable LayerFS");
  expect(calls(app).filter((s) => s.startsWith("layerfs."))).toEqual([
    'layerfs.guide {"machineId":"m-lab"}',
    'layerfs.install {"machineId":"m-lab"}',
    'layerfs.guide {"machineId":"m-lab"}',
  ]);
});

test("deleting an archived project from its detail page returns safely to the project list", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await opened(app);
  // Active project header menu does not offer Delete project.
  await app.press("label:Project actions");
  await app.waitFor("label:Remove project");
  expect(app.shows("label:Delete project")).toBe(false);
  // Archive Notes first -> returns to list.
  await app.press("label:Remove project");
  await app.waitFor("text:Remove this project?");
  await app.press("label:Remove project");
  await app.waitFor("label:Add project");

  // Reopen archived Notes and delete it from its detail page.
  await app.press("label:Notes");
  await app.waitFor("text:Properties");
  await app.press("label:Project actions");
  await app.waitFor("label:Delete project");
  await app.press("label:Delete project");
  await app.waitFor("text:Delete this archived project?");
  await app.press("label:Delete project");

  // Safely back on the list and Notes is gone.
  await app.waitFor("label:Add project");
  expect(app.shows("text:Notes")).toBe(false);
  expect(hasCall(app, 'projects.delete {"projectId":"p-notes"}')).toBe(true);
});

test("project detail hides Delete project when host does not declare projects.delete", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "yuki://fixture/no-delete",
  });
  await opened(app);
  await app.press("label:Project actions");
  await app.press("label:Remove project");
  await app.waitFor("text:Remove this project?");
  await app.press("label:Remove project");
  await app.waitFor("label:Add project");

  await app.press("label:Notes");
  await app.waitFor("text:Properties");
  await app.press("label:Project actions");
  await app.waitFor("label:Restore project");
  expect(app.shows("label:Delete project")).toBe(false);
});
