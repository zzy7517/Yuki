/*
 * A project and the directories it works in, as the host's public calls see them: a place has an
 * identity of its own (`directory`), a project works in several of them in its own order, a directory may be two projects', and a chat and a task pick the
 * ones they work in out of their project's.
 *
 * The migration that gets an old database here is `project-directories-migration.test.ts`; this is
 * what a client calls afterwards.
 */
import {
  sqlText,
  sqlNumber,
  sqlNullableText,
  rowOf,
} from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type {
  ConversationResults,
  ConversationSummary,
  ProjectDirectoryView,
  ProjectResults,
  ProjectView,
  TaskResults,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  realpathSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Projects } from "../src/projects";
import { section, until } from "./client";
import { CLAUDE, World, refused, registryOf, runtimeOf } from "./world";

/* ---------------------------------------------------------------- helpers */

const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...WHO, ...args], {
    encoding: "utf8",
  }).trim();

/** A repository with one commit on `main`. */
function repository(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "First");
}

/** The worktrees git knows of a repository, with their branches. */
function worktrees(repo: string): { path: string; branch: string | null }[] {
  return git(repo, "worktree", "list", "--porcelain")
    .split("\n\n")
    .map((block) => ({
      path: expectPresent(expectPresent(/^worktree (.+)$/mu.exec(block))[1]),
      branch: /^branch refs\/heads\/(.+)$/mu.exec(block)?.[1] ?? null,
    }));
}

/** The projects the page holds, once it follows the list. */
const projectsOf = (world: World): ProjectView[] =>
  section<ProjectView[]>(world.client, "projects", "list") ?? [];

/** The chats the page holds. */
const conversationsOf = (world: World): ConversationSummary[] =>
  section<ConversationSummary[]>(world.client, "conversations", "list") ?? [];

const projectOf = (world: World, id: string): ProjectView | undefined =>
  projectsOf(world).find((one) => one.id === id);

/** The rows a task's worktrees are kept in, in the project's order. */
const workspacesOf = (world: World, taskId: string) =>
  world.host.store.readAll(
    rowOf({
      directory_id: sqlText,
      position: sqlNumber,
      path: sqlNullableText,
      branch: sqlNullableText,
    }),
    "SELECT directory_id, position, path, branch FROM task_workspace WHERE task_id = ? ORDER BY position",
    taskId,
  );

/** A task's page, as the client holds it. */
const taskOf = (world: World, id: string) =>
  world.host.product.tasks.board.detail(id);

/**
 * Two repositories, and a project that works in both: `app` is its primary directory, and `sdk` is
 * a directory of a second project's that it works in too — a place has an identity of its own, and
 * two projects may work in it.
 */
async function twoDirectories(world: World): Promise<{
  app: ProjectView;
  /** The second project: the one the shared directory is the primary one of. */
  sdkProject: ProjectView;
  sdk: ProjectDirectoryView;
  appDirectoryId: string;
}> {
  const appDir = join(world.dataDir, "app");
  const sdkDir = join(world.dataDir, "sdk");
  repository(appDir);
  repository(sdkDir);
  const sdkProject = (
    await world.call<ProjectResults["create"]>("projects", "create", {
      path: sdkDir,
    })
  ).project;
  const app = (
    await world.call<ProjectResults["create"]>("projects", "create", {
      path: appDir,
    })
  ).project;
  const added = await world.call<ProjectResults["addDirectory"]>(
    "projects",
    "addDirectory",
    { projectId: app.id, path: sdkDir },
  );
  // The directory is the one the second project works in already: shared, not copied. (`existed`
  // says the project worked there before, which it did not.)
  expect(added.existed).toBe(false);
  expect(added.directory.id).toBe(sdkProject.primaryDirectoryId);
  expect(expectPresent(added.project.directories).map((one) => one.id)).toEqual(
    [app.primaryDirectoryId, sdkProject.primaryDirectoryId],
  );
  return {
    app,
    sdkProject,
    sdk: added.directory,
    appDirectoryId: expectPresent(app.primaryDirectoryId),
  };
}

/* ---------------------------------------------------------------- tests */

describe("a project's directories", () => {
  it("creates an independent project with a shared first directory and handles concurrent links", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { app, sdk } = await twoDirectories(world);
      const { project } = await world.call<ProjectResults["createEmpty"]>(
        "projects",
        "createEmpty",
        { name: " API " },
      );
      expect(project).toMatchObject({
        name: "API",
        directories: [],
        primaryDirectoryId: null,
        machineId: app.machineId,
      });
      const link = () =>
        world.call<ProjectResults["addDirectory"]>("projects", "addDirectory", {
          projectId: project.id,
          path: sdk.path,
        });
      const links = await Promise.all([link(), link()]);
      expect(links.map((one) => one.existed).sort()).toEqual([false, true]);
      for (const result of links) {
        expect(result.project).toMatchObject({
          id: project.id,
          primaryDirectoryId: sdk.id,
          directories: [{ id: sdk.id }],
        });
      }
      const ada = await world.agent("Ada");
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: app.id,
          directoryIds: [sdk.id],
          tasks: [{ title: "SDK only", assignee: ada.id }],
        },
      );
      expect(tasks[0]).toMatchObject({
        projectId: app.id,
        directoryIds: [sdk.id],
        workspaces: [{ projectId: app.id, directoryId: sdk.id }],
      });
    } finally {
      await world.stop();
    }
  });

  it("adds one that another project works in, in its own order, and takes it away again", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      await world.follow("projects");
      const { app, sdkProject, sdk, appDirectoryId } =
        await twoDirectories(world);
      // A project is its own name, and its directories are the places it works in: the first is
      // the primary one, and the project's own `path` and `git` are that one's.
      expect(projectOf(world, app.id)).toMatchObject({
        name: "app",
        primaryDirectoryId: appDirectoryId,
        path: join(world.dataDir, "app"),
        directories: [
          { id: appDirectoryId, position: 0, name: "app", git: true },
          { id: sdk.id, position: 1, name: "sdk", git: true },
        ],
      });
      // The second project is the same place: one directory, whose id is its own, worked in by
      // both. Creating a project from that path again is the project that works there already.
      expect(sdkProject.primaryDirectoryId).toBe(sdk.id);
      const again = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        {
          path: join(world.dataDir, "sdk"),
        },
      );
      expect(again).toMatchObject({ existed: true });
      expect(again.project.id).toBe(sdkProject.id);
      // Order is the project's, and the first one is where its chats start.
      const reordered = await world.call<ProjectResults["reorderDirectories"]>(
        "projects",
        "reorderDirectories",
        { projectId: app.id, directoryIds: [sdk.id, appDirectoryId] },
      );
      expect(reordered.project.primaryDirectoryId).toBe(sdk.id);
      expect(reordered.project.path).toBe(join(world.dataDir, "sdk"));
      const back = await world.call<ProjectResults["setPrimaryDirectory"]>(
        "projects",
        "setPrimaryDirectory",
        { projectId: app.id, directoryId: appDirectoryId },
      );
      expect(back.project.primaryDirectoryId).toBe(appDirectoryId);
      // Taking one away leaves the disk, the other project's list and the project itself.
      const gone = await world.call<ProjectResults["removeDirectory"]>(
        "projects",
        "removeDirectory",
        { projectId: app.id, directoryId: sdk.id },
      );
      expect(
        expectPresent(gone.project.directories).map((one) => one.id),
      ).toEqual([appDirectoryId]);
      expect(
        expectPresent(
          expectPresent(projectOf(world, sdkProject.id)).directories,
        ).map((one) => one.id),
      ).toEqual([sdk.id]);
      expect(
        world.host.store.readValue(
          sqlNumber,
          "SELECT COUNT(*) FROM directory WHERE id = ?",
          sdk.id,
        ),
      ).toBe(1);
      expect(existsSync(join(world.dataDir, "sdk"))).toBe(true);
    } finally {
      await world.stop();
    }
  });

  it("keeps two projects in one directory apart: their chats, their tasks, their lists", {
    timeout: 30_000,
  }, async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      await world.follow("projects");
      const { app, sdkProject, sdk, appDirectoryId } =
        await twoDirectories(world);
      const ada = await world.agent("Ada");
      // A chat of the first project, that works in both of its directories, and a task of it that
      // works in the second alone.
      const { conversation } = await world.call<ConversationResults["create"]>(
        "conversations",
        "create",
        {
          projectId: app.id,
          directoryIds: [appDirectoryId, sdk.id],
          agentIds: [ada.id],
        },
      );
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        conversationId: conversation.id,
        directoryIds: [sdk.id],
        tasks: [{ title: "In the sdk", assignee: ada.id }],
      });
      const task = expectPresent(made.tasks[0]);
      expect(task.projectId).toBe(app.id);
      expect(task.projectIds).toEqual([app.id]);
      expect(task.directoryIds).toEqual([sdk.id]);
      expect(task.workspaces).toEqual([
        {
          projectId: app.id,
          directoryId: sdk.id,
          mode: "worktree",
          base: null,
          path: null,
          branch: null,
        },
      ]);
      // A task is counted once, where it belongs: the second project of the same directory has
      // none of its own. (A project's counts come with the paced push of the list.)
      await until(
        () => projectOf(world, app.id)?.tasks?.total === 1,
        "the project's count of tasks",
      );
      expect(expectPresent(projectOf(world, app.id)).tasks).toEqual({
        total: 1,
        done: 0,
      });
      expect(expectPresent(projectOf(world, sdkProject.id)).tasks).toEqual({
        total: 0,
        done: 0,
      });
      // The second project has a chat of its own, in the directory it shares: its members start
      // there and know nothing of the first project's other directory.
      const own = await world.call<ConversationResults["create"]>(
        "conversations",
        "create",
        { projectId: sdkProject.id, agentIds: [ada.id] },
      );
      expect(own.conversation).toMatchObject({
        projectId: sdkProject.id,
        projectIds: [sdkProject.id],
        directoryIds: [sdk.id],
      });
      expect(
        conversationsOf(world).find((one) => one.id === conversation.id)
          ?.directoryIds,
      ).toEqual([appDirectoryId, sdk.id]);
      // Putting one project away moves nothing of the other's, and nothing of the disk.
      await world.call("projects", "update", {
        projectId: sdkProject.id,
        archived: true,
      });
      // A project put away reads as archived, and is listed still (a page draws it in its own
      // section): nothing of it or of the other is taken away.
      await until(
        () => projectOf(world, sdkProject.id)?.archived === true,
        "the project to read as archived",
      );
      expect(
        expectPresent(
          expectPresent(projectOf(world, sdkProject.id)).directories,
        ).map((one) => one.id),
      ).toEqual([sdk.id]);
      expect(
        expectPresent(expectPresent(projectOf(world, app.id)).directories).map(
          (one) => one.id,
        ),
      ).toEqual([appDirectoryId, sdk.id]);
      expect(existsSync(join(world.dataDir, "sdk"))).toBe(true);
      // A directory the chat works in is refused while it does, with what uses it.
      await expect(
        world.call("projects", "removeDirectory", {
          projectId: app.id,
          directoryId: sdk.id,
        }),
      ).rejects.toMatchObject({
        problem: {
          code: "directory_in_use",
          // Only the execution chat pins its directories. Direct chats follow the project.
          params: { conversations: 1, tasks: 1 },
        },
      });
      // Even a stale client trying to force this cannot redirect a live session.
      await expect(
        world.call("projects", "removeDirectory", {
          projectId: app.id,
          directoryId: sdk.id,
          force: true,
        }),
      ).rejects.toMatchObject({ problem: { code: "directory_in_use" } });
      expect(
        conversationsOf(world).find((one) => one.id === conversation.id)
          ?.directoryIds,
      ).toEqual([appDirectoryId, sdk.id]);
      expect(workspacesOf(world, task.id)).toEqual([
        { directory_id: sdk.id, position: 0, path: null, branch: null },
      ]);
      expect(
        world.host.store.readValue(
          sqlNumber,
          "SELECT COUNT(*) FROM project_directory WHERE project_id = ? AND directory_id = ?",
          sdkProject.id,
          sdk.id,
        ),
      ).toBe(1);
    } finally {
      await world.stop();
    }
  });

  it("starts the Leader and Workers in one workspace with all live project paths", async () => {
    const told: { text: string; cwd?: string; extra: readonly string[] }[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          told.push({
            text: turn.input,
            cwd: turn.options.cwd,
            extra: turn.options.additionalDirectories ?? [],
          });
          turn.say("Noted.");
        }),
      ),
    });
    try {
      const { app, sdk, appDirectoryId } = await twoDirectories(world);
      const appPath = join(world.dataDir, "app");
      const sdkPath = join(world.dataDir, "sdk");
      const ada = await world.agent("Ada");
      const ben = await world.agent("Ben");
      const leader = (await world.workerChat(app.id, ada.id)).id;
      const sent = await world.send({
        conversationId: leader,
        text: "Where do you work?",
      });
      await world.settled(leader, expectPresent(sent.replies[0]).id, "done");
      const { conversation: worker } = await world.call<
        ConversationResults["openProjectChat"]
      >("conversations", "openProjectChat", {
        projectId: app.id,
        agentId: ben.id,
      });
      world.client.wire.subscribe(`conversations.${worker.id}`);
      const ask = async (conversationId: string) => {
        const next = await world.send({
          conversationId,
          text: "Where do you work?",
        });
        await world.settled(
          conversationId,
          expectPresent(next.replies[0]).id,
          "done",
        );
      };
      await ask(worker.id);
      expect(worker.directoryIds).toEqual([appDirectoryId, sdk.id]);
      expect(told).toHaveLength(2);
      const workspace = expectPresent(expectPresent(told[0]).cwd);
      expect(workspace.startsWith(`${join(world.dataDir, "projects")}/`)).toBe(
        true,
      );
      for (const name of ["app", "sdk"]) {
        expect(realpathSync(join(workspace, name))).toBe(
          realpathSync(join(world.dataDir, name)),
        );
      }
      for (const turn of told) {
        expect(turn.cwd).toBe(workspace);
        expect(turn.extra).toEqual([appPath, sdkPath]);
        expect(turn.text).toContain(`[Project workspace: ${workspace}]`);
        expect(turn.text).toContain(`- sdk — ${sdkPath}`);
        expect(turn.text).toContain(`- app — ${appPath}`);
      }
      // A private request gets the same paths even before the Worker has a chat.
      const cal = await world.agent("Cal");
      const project = new Projects(world.host.store).require(app.id);
      for (const agent of [ben, cal]) {
        await world.host.product.engine.speakFor(
          agent.id,
          { project },
          "Inspect the project",
          { id: `request-${agent.id}`, go: () => true },
        );
        expect(told.at(-1)).toMatchObject({
          cwd: workspace,
          extra: [appPath, sdkPath],
        });
        expect(expectPresent(told.at(-1)).text).toContain(`- sdk — ${sdkPath}`);
      }
      expect(told).toHaveLength(4);
      await refused(
        world.call("conversations", "update", {
          conversationId: worker.id,
          directoryIds: [sdk.id],
        }),
        "project_directories",
      );
      await world.call("projects", "setPrimaryDirectory", {
        projectId: app.id,
        directoryId: sdk.id,
      });
      await ask(leader);
      expect(told.at(-1)).toMatchObject({
        cwd: workspace,
        extra: [appPath, sdkPath],
      });
      await world.call("projects", "removeDirectory", {
        projectId: app.id,
        directoryId: appDirectoryId,
      });
      await ask(worker.id);
      expect(told.at(-1)).toMatchObject({ cwd: sdkPath, extra: [] });
      expect(expectPresent(told.at(-1)).text).not.toContain(
        "[Project workspace:",
      );
      await world.call("projects", "addDirectory", {
        projectId: app.id,
        path: appPath,
      });
      await ask(worker.id);
      expect(told.at(-1)).toMatchObject({
        cwd: workspace,
        extra: [appPath, sdkPath],
      });
      for (const id of [leader, worker.id]) {
        expect(
          conversationsOf(world).find((one) => one.id === id)?.directoryIds,
        ).toEqual([sdk.id, appDirectoryId]);
      }
    } finally {
      await world.stop();
    }
  }, 30_000);

  it("runs a task in the second directory alone, keeps it across a restart, and tidies it when it is done", {
    timeout: 60_000,
  }, async () => {
    let turn = 0;
    const runtime = runtimeOf("claude", (said) => {
      turn += 1;
      said.say(`Working (${turn}).`);
    });
    let world = await World.start({ runtimes: registryOf(runtime) });
    const dataDir = world.dataDir;
    let appId: string;
    let taskId: string;
    let worktree: string;
    try {
      await world.follow("projects");
      const { app, sdk, appDirectoryId } = await twoDirectories(world);
      appId = app.id;
      const ada = await world.agent("Ada");
      const { conversation } = await world.call<ConversationResults["create"]>(
        "conversations",
        "create",
        {
          projectId: app.id,
          directoryIds: [appDirectoryId, sdk.id],
          agentIds: [ada.id],
        },
      );
      world.client.wire.subscribe(`conversations.${conversation.id}`);
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        conversationId: conversation.id,
        directoryIds: [sdk.id],
        tasks: [
          { title: "Only the sdk", branchSlug: "update-sdk", assignee: ada.id },
        ],
      });
      const task = expectPresent(made.tasks[0]);
      taskId = task.id;
      // The one directory it works in is the second one's of the project, and the first one of
      // the task: its worktree is made there, under the plain name.
      worktree = join(world.dataDir, "worktrees", "task-1");
      await until(
        () =>
          world.host.store.readValue(
            sqlNullableText,
            "SELECT workspace FROM task_run WHERE task_id = ?",
            task.id,
          ) === worktree,
        "the task's run in the second directory's worktree",
        10_000,
      );
      expect(existsSync(worktree)).toBe(true);
      // The first directory's repository knows nothing of it: a task works in the directories it
      // was given, and no others.
      expect(worktrees(join(world.dataDir, "app"))).toEqual([
        { path: join(world.dataDir, "app"), branch: "main" },
      ]);
      expect(workspacesOf(world, task.id)).toEqual([
        {
          directory_id: sdk.id,
          position: 0,
          path: worktree,
          branch: "yuki/update-sdk",
        },
      ]);
      // A follow-up in the chat that asked for it: a chat's own turn, no new worktree.
      const asked = await world.send({
        conversationId: conversation.id,
        text: "How is it going?",
      });
      await world.settled(
        conversation.id,
        expectPresent(asked.replies[0]).id,
        "done",
      );
    } finally {
      // As a restart leaves it: the host and its client gone, and the disk as it was.
      await world.halt();
    }
    world = await World.start({ runtimes: registryOf(runtime), dataDir });
    try {
      await world.follow("projects");
      // The project, its order and its directories are as they were; the task still works where
      // it did, and the chat still works in both.
      const project = projectOf(world, appId);
      expect(
        expectPresent(expectPresent(project).directories).map(
          (one) => one.position,
        ),
      ).toEqual([0, 1]);
      const sdk = expectPresent(
        expectPresent(expectPresent(project).directories)[1],
      );
      expect(expectPresent(project).primaryDirectoryId).toBe(
        expectPresent(expectPresent(expectPresent(project).directories)[0]).id,
      );
      expect(expectPresent(taskOf(world, taskId)).directoryIds).toEqual([
        sdk.id,
      ]);
      expect(workspacesOf(world, taskId)).toEqual([
        {
          directory_id: sdk.id,
          position: 0,
          path: worktree,
          branch: "yuki/update-sdk",
        },
      ]);
      expect(existsSync(worktree)).toBe(true);
      // Finished, the clean worktree goes, and its row says it has none.
      await until(
        () =>
          !expectPresent(taskOf(world, taskId)).runs.some(
            (one) => one.status === "running",
          ),
        "the run to wind down",
        10_000,
      );
      await world.call("tasks", "update", { taskId, status: "done" });
      await until(
        () => !existsSync(worktree),
        "the worktree to be taken away",
        10_000,
      );
      await until(
        () => expectPresent(workspacesOf(world, taskId)[0]).path === null,
        "the task's row to say it has no worktree",
      );
      expect(worktrees(sdk.path)).toEqual([{ path: sdk.path, branch: "main" }]);
    } finally {
      await world.stop();
    }
  });

  it("refuses a directory that is not the project's, not the chat's, or not on its machine", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const { app, sdk, appDirectoryId } = await twoDirectories(world);
      const ada = await world.agent("Ada");
      mkdirSync(join(world.dataDir, "elsewhere"));
      const documents = (
        await world.call<ProjectResults["create"]>("projects", "create", {
          path: join(world.dataDir, "elsewhere"),
        })
      ).project;
      // Nothing that is not there.
      await refused(
        world.call("conversations", "create", {
          projectId: app.id,
          directoryIds: ["no-such-directory"],
        }),
        "unknown_directory",
      );
      await refused(
        world.call("conversations", "create", {
          projectId: "no-such-project",
          directoryIds: [appDirectoryId],
        }),
        "unknown_project",
      );
      // A directory of another project is not one of this project's, and is not silently dropped.
      await refused(
        world.call("conversations", "create", {
          projectId: app.id,
          directoryIds: [expectPresent(documents.primaryDirectoryId)],
        }),
        "directory_not_in_project",
      );
      await refused(
        world.call("projects", "reorderDirectories", {
          projectId: app.id,
          directoryIds: [sdk.id],
        }),
        "directories_incomplete",
      );
      await refused(
        world.call("projects", "setPrimaryDirectory", {
          projectId: app.id,
          directoryId: expectPresent(documents.primaryDirectoryId),
        }),
        "directory_not_in_project",
      );
      // Every directory of a project is on the project's machine.
      world.host.store.run(
        "INSERT INTO machine (id, kind, name, created_at) VALUES ('m-else', 'ssh', 'else', 0)",
      );
      await refused(
        world.call("projects", "addDirectory", {
          projectId: app.id,
          path: "/srv/there",
          machineId: "m-else",
        }),
        "directory_other_machine",
      );
      // A historical topic still restricts a task to its original selection.
      const conversation = await world.legacyTopic(
        app.id,
        undefined,
        [appDirectoryId],
        [ada.id],
      );
      await refused(
        world.call("tasks", "create", {
          conversationId: conversation.id,
          directoryIds: [sdk.id],
          tasks: [{ title: "Not this chat's", assignee: ada.id }],
        }),
        "directory_not_in_conversation",
      );
      // A project with no directory cannot start a chat or a task until it has one.
      await world.call("projects", "removeDirectory", {
        projectId: documents.id,
        directoryId: expectPresent(documents.primaryDirectoryId),
      });
      await refused(
        world.call("conversations", "create", { projectId: documents.id }),
        "project_has_no_directory",
      );
      await refused(
        world.call("tasks", "create", {
          projectId: documents.id,
          tasks: [{ title: "Nowhere", assignee: ada.id }],
        }),
        "project_has_no_directory",
      );
      // A directory that is no repository is a project's too, and its tasks work in it in place.
      expect(
        (
          await world.call<ProjectResults["addDirectory"]>(
            "projects",
            "addDirectory",
            {
              projectId: documents.id,
              path: join(world.dataDir, "elsewhere"),
            },
          )
        ).directory.name,
      ).toBe("elsewhere");
      // Nothing of all this is a row of the project's.
      expect(
        expectPresent(expectPresent(projectOf(world, app.id)).directories).map(
          (one) => one.id,
        ),
      ).toEqual([appDirectoryId, sdk.id]);
    } finally {
      await world.stop();
    }
  });

  it("reads an old client's projectIds as the primary directories of those projects, and drops none", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      // Two projects as an older client knew them: two plain directories.
      mkdirSync(join(world.dataDir, "one"));
      const first = (
        await world.call<ProjectResults["create"]>("projects", "create", {
          path: join(world.dataDir, "one"),
        })
      ).project;
      mkdirSync(join(world.dataDir, "two"));
      const second = (
        await world.call<ProjectResults["create"]>("projects", "create", {
          path: join(world.dataDir, "two"),
        })
      ).project;
      const ada = await world.agent("Ada");
      // A chat of both: `projectId` the first, `projectIds` both, as the old page sent them.
      const { conversation } = await world.call<ConversationResults["create"]>(
        "conversations",
        "create",
        {
          projectId: first.id,
          projectIds: [first.id, second.id],
          agentIds: [ada.id],
        },
      );
      expect(conversation).toMatchObject({
        projectId: first.id,
        projectIds: [first.id],
        directoryIds: [first.primaryDirectoryId, second.primaryDirectoryId],
      });
      // The second project's directory is one of the first project's now, so the chat's own list
      // stays a selection of its project's directories; the second project is a project still.
      expect(
        expectPresent(
          expectPresent(projectOf(world, first.id)).directories,
        ).map((one) => one.id),
      ).toEqual([first.primaryDirectoryId, second.primaryDirectoryId]);
      expect(second.primaryDirectoryId).toBeDefined();
      const documents = expectPresent(
        projectsOf(world).find((one) => one.id === second.id),
      );
      expect(expectPresent(documents.directories).map((one) => one.id)).toEqual(
        [second.primaryDirectoryId],
      );
      // A task of that chat: the projects it names stand for their own directories.
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        conversationId: conversation.id,
        projectIds: [first.id, second.id],
        tasks: [{ title: "Both again", assignee: ada.id }],
      });
      expect(made.tasks[0]).toMatchObject({
        projectId: first.id,
        projectIds: [first.id],
        directoryIds: [first.primaryDirectoryId, second.primaryDirectoryId],
      });
      // A chat that names no project at all is still a chat in its sole agent's own home, which is
      // no code project, and works in that one directory.
      const free = await world.call<ConversationResults["create"]>(
        "conversations",
        "create",
        { agentIds: [ada.id] },
      );
      expect(free.conversation).toMatchObject({
        projectId: ada.homeProjectId,
        projectIds: [ada.homeProjectId],
      });
      expect(free.conversation.directoryIds).toHaveLength(1);
      const home = expectPresent(
        projectsOf(world).find((p) => p.id === ada.homeProjectId),
      );
      await refused(
        world.call("projects", "addDirectory", {
          projectId: first.id,
          path: home.path,
        }),
        "not_your_home",
      );
      await refused(
        world.call("projects", "addDirectory", {
          projectId: home.id,
          path: first.path,
        }),
        "not_your_home",
      );
      expect(
        projectsOf(world).find((one) => one.id === ada.homeProjectId)?.kind,
      ).toBe("agent_home");
    } finally {
      await world.stop();
    }
  });

  it("keeps a project whose directories are all gone until one is added, and says so in a sentence", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const dir = mkdtempSync(join(tmpdir(), "yuki-directory-"));
      const project = (
        await world.call<ProjectResults["create"]>("projects", "create", {
          path: dir,
        })
      ).project;
      const empty = await world.call<ProjectResults["removeDirectory"]>(
        "projects",
        "removeDirectory",
        {
          projectId: project.id,
          directoryId: expectPresent(project.primaryDirectoryId),
        },
      );
      // The project is there, with no directory: its `path` is empty, and it says so.
      expect(empty.project).toMatchObject({
        id: project.id,
        path: "",
        primaryDirectoryId: null,
        directories: [],
      });
      expect(existsSync(dir)).toBe(true);
      const sentence = await world
        .call("conversations", "create", { projectId: project.id })
        .then(
          () => "",
          (error: { message: string }) => error.message,
        );
      expect(sentence).toContain("works in no directory");
      // One added back, and a chat starts there.
      const again = await world.call<ProjectResults["addDirectory"]>(
        "projects",
        "addDirectory",
        { projectId: project.id, path: dir },
      );
      expect(again.project.primaryDirectoryId).toBeDefined();
      const ada = await world.agent("Ada");
      const { conversation } = await world.call<ConversationResults["create"]>(
        "conversations",
        "create",
        { projectId: project.id, agentIds: [ada.id] },
      );
      expect(conversation.directoryIds).toEqual([
        again.project.primaryDirectoryId,
      ]);
      rmSync(dir, { recursive: true, force: true });
    } finally {
      await world.stop();
    }
  });
});

it("reads PR details only for the chosen conversation directory and current branch", async () => {
  const world = await World.start({
    runtimes: registryOf(CLAUDE),
    taskRuns: false,
  });
  try {
    const { app, sdk, appDirectoryId } = await twoDirectories(world);
    const agent = await world.agent("Ada");
    const chat = await world.legacyTopic(
      app.id,
      "Checks",
      [appDirectoryId, sdk.id],
      [agent.id],
    );
    const read = (directoryId: string) =>
      world.call("taskWorkspace", "pullRequestDetails", {
        conversationId: chat.id,
        directoryId,
        branch: "main",
      });
    git(app.path, "checkout", "-qb", "topic");
    expect(await read(appDirectoryId)).toEqual({
      details: null,
      error: "branch_changed",
    });
    expect(await read(sdk.id)).toEqual({ details: null });
    await refused(read("unbound"), "no_workspace");
  } finally {
    await world.stop();
  }
});

it("retains comparison branches across host restart and isolates a shared checkout by project", async () => {
  const options = { runtimes: registryOf(CLAUDE), taskRuns: false };
  let world = await World.start(options);
  try {
    const { app, sdkProject, sdk, appDirectoryId } =
      await twoDirectories(world);
    for (const path of [app.path, sdk.path]) {
      git(path, "branch", "release");
      git(path, "remote", "add", "origin", path);
      git(path, "fetch", "-q", "origin");
      git(path, "remote", "set-head", "origin", "main");
    }
    const agent = await world.agent("Ada");
    const chat = await world.legacyTopic(
      app.id,
      "Review",
      [appDirectoryId, sdk.id],
      [agent.id],
    );
    const other = await world.conversation(sdkProject.id, [agent.id]);
    const first = { conversationId: chat.id, directoryId: appDirectoryId };
    const second = { conversationId: chat.id, directoryId: sdk.id };
    const shared = { conversationId: other.id, directoryId: sdk.id };
    const read = async (target: typeof first) =>
      (await world.call<WorkspaceStatusView>("taskWorkspace", "status", target))
        .comparison;
    await world.call("taskWorkspace", "setComparison", {
      ...first,
      branch: "origin/main",
    });
    await world.call("taskWorkspace", "setComparison", {
      ...second,
      branch: "origin/release",
    });
    expect(await read(shared)).toMatchObject({
      custom: false,
      target: "origin/main",
    });
    await world.halt();
    world = await World.start({ ...options, dataDir: world.dataDir });
    expect(await read(second)).toMatchObject({
      custom: true,
      target: "origin/release",
    });
    expect(await read(first)).toMatchObject({
      custom: true,
      target: "origin/main",
    });
    expect(await read(shared)).toMatchObject({
      custom: false,
      target: "origin/main",
    });
  } finally {
    await world.stop();
  }
}, 15_000);
