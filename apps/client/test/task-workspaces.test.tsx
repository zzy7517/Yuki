import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/task-workspaces.tsx";

test("a task of several projects names its own worktree in each, a line a project", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.waitFor("text:Notes · yuki/task-4");
  const texts = app.texts();
  expect(texts).toContain("Site · yuki/task-4-site");
  // Once, in the rail, and never the one place beside them.
  expect(texts.filter((text) => text === "Notes · yuki/task-4")).toHaveLength(
    1,
  );
  expect(texts).not.toContain("yuki/task-4");
  // Under each, where that worktree is: under the host's data dir, not in the project.
  expect(
    texts.filter((text) => text === "/home/dev/worktrees/notes-4"),
  ).toHaveLength(1);
  expect(
    texts.filter((text) => text === "/home/dev/worktrees/site-4"),
  ).toHaveLength(1);
  expect(texts).not.toContain("/home/dev/notes");
});

test("a task that works in the project's directory says which, and where it is", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "eta://fixture/local",
  });
  await app.waitFor("text:Project directory");
  const texts = app.texts();
  // The place in a word, and under it the project's own directory: the rail, once each.
  expect(texts.filter((text) => text === "Project directory")).toHaveLength(1);
  expect(texts.filter((text) => text === "/home/dev/notes")).toHaveLength(1);
});

test("a host older than several projects is drawn as the page always has", async () => {
  const app = await open(fixture, {
    width: 1280,
    height: 800,
    locale: "en-US",
    urlScheme: "eta://fixture/old",
  });
  await app.waitFor("text:yuki/task-4");
  const texts = app.texts();
  // Its one worktree, named alone, as a task in one project always was.
  expect(texts.filter((text) => text === "yuki/task-4")).toHaveLength(1);
  expect(texts.some((text) => text.startsWith("Notes · "))).toBe(false);
  expect(texts.some((text) => text.startsWith("Site · "))).toBe(false);
  // And the directory that worktree is, once, as the page says it for one project.
  expect(
    texts.filter((text) => text === "/home/dev/worktrees/notes-4"),
  ).toHaveLength(1);
});
