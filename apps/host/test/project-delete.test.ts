import { sqlNumber, sqlNullableNumber } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type {
  DeletedProjectView,
  ProjectResults,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryLogStore } from "../src/plugins/memory-log/store";
import { MemoryLogSource } from "../src/memory/log-source";
import { Projects } from "../src/projects";
import { formatProjectsList, resolveCodeProject } from "../src/tasks/discovery";
import { section } from "./client";
import { CLAUDE, World, registryOf } from "./world";

const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...WHO, ...args], {
    encoding: "utf8",
  }).trim();

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeRepoWithRemote(
  dir: string,
  remoteUrl: string,
  branch = "main",
): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "-b", branch);
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "First");
  git(dir, "remote", "add", "origin", remoteUrl);
}

const deletedProjects = (world: World): DeletedProjectView[] =>
  section<DeletedProjectView[]>(world.client, "projects", "deleted") ?? [];

async function refusalOf(
  promise: Promise<unknown>,
  code: string,
): Promise<{ message: string; params?: Record<string, string> | undefined }> {
  const caught = (await promise.catch((error: unknown) => error)) as {
    message?: string;
    problem?: { code?: string; params?: Record<string, string> };
  };
  expect(caught?.problem?.code).toBe(code);
  return {
    message: caught.message ?? "",
    params: caught.problem?.params,
  };
}

describe("soft-deleting archived projects", () => {
  let world: World | undefined;

  afterEach(async () => {
    await world?.stop();
    world = undefined;
    while (dirs.length > 0) {
      rmSync(expectPresent(dirs.pop()), { recursive: true, force: true });
    }
  });

  it("soft-deletes an archived local project, preserves history and disk files, and filters lists", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const repoDir = tempDir("yuki-proj-del-local-");
    const markerFile = join(repoDir, "keep-me.txt");
    writeFileSync(markerFile, "never delete disk files");

    const { project } = await world.call<ProjectResults["add"]>(
      "projects",
      "add",
      { path: repoDir, name: "LegacyApp" },
    );

    // Create historical chat, message, session, task, run, and activity
    const directChat = await world.workerChat(project.id, ada.id);
    const sent = await world.send({
      conversationId: directChat.id,
      text: "Review LegacyApp",
    });
    await world.settled(
      directChat.id,
      expectPresent(sent.replies[0]).id,
      "done",
    );
    const sessionId = await world.session(directChat.id, ada.id);
    expect(sessionId).toBeTruthy();

    const store = world.host.store;
    const now = Date.now();
    store.run(
      `INSERT INTO task (id, title, status, created_by_agent, assignee_agent, project_id, created_at, updated_at)
       VALUES ('task-proj-hist', 'Historical task', 'done', ?, ?, ?, ?, ?)`,
      ada.id,
      ada.id,
      project.id,
      now,
      now,
    );
    store.run(
      `INSERT INTO task_run (id, task_id, agent_id, status, session_id, created_at, started_at, finished_at)
       VALUES ('run-proj-hist', 'task-proj-hist', ?, 'completed', ?, ?, ?, ?)`,
      ada.id,
      expectPresent(sessionId),
      now,
      now,
      now,
    );
    store.run(
      `INSERT INTO task_activity (id, task_id, run_id, kind, actor, actor_agent, body, created_at)
       VALUES ('act-proj-hist', 'task-proj-hist', 'run-proj-hist', 'comment', 'agent', ?, 'Done', ?)`,
      ada.id,
      now,
    );

    // Sync into memory-log before deletion
    const memoryLogPath = join(world.dataDir, "memory-log.db");
    const memoryLog = new MemoryLogStore(memoryLogPath);
    const source = new MemoryLogSource(store.db);
    const projectsModel = new Projects(store);
    try {
      memoryLog.syncFromHost(source, {
        conversationScope: (c) => `project:${c.projectId}`,
        taskScope: (t) => (t.projectId ? `project:${t.projectId}` : undefined),
      });
      expect(
        memoryLog.history.listSessions([`project:${project.id}`]).length,
      ).toBeGreaterThanOrEqual(1);

      // Archive then soft-delete
      await world.call("projects", "update", {
        projectId: project.id,
        archived: true,
      });
      const result = await world.call<ProjectResults["delete"]>(
        "projects",
        "delete",
        { projectId: project.id },
      );
      expect(result.deleted).toEqual([project.id]);

      // Hidden from active/archived lists, list_projects, and discovery; published in projects.deleted
      expect(world.projects().some((one) => one.id === project.id)).toBe(false);
      expect(deletedProjects(world)).toEqual([
        expect.objectContaining({
          id: project.id,
          name: "LegacyApp",
          mode: "local",
        }),
      ]);
      expect(projectsModel.get(project.id)).toBeUndefined();
      expect(projectsModel.nameOf(project.id)).toBe("LegacyApp");
      expect(
        formatProjectsList({
          projects: projectsModel,
          machineName: () => "This machine",
          isMachineOnline: () => true,
        }),
      ).not.toContain("LegacyApp");
      expect(() => resolveCodeProject(projectsModel, project.id)).toThrow(
        /no project is/u,
      );

      // Historical DB rows survive intact with deleted_at stamped
      expect(
        store.readValue(
          sqlNullableNumber,
          "SELECT deleted_at FROM project WHERE id = ?",
          project.id,
        ),
      ).toBeGreaterThan(0);
      expect(
        store.readValue(
          sqlNumber,
          "SELECT count(*) FROM conversation WHERE id = ?",
          directChat.id,
        ),
      ).toBe(1);
      expect(
        store.readValue(
          sqlNumber,
          "SELECT count(*) FROM session WHERE id = ?",
          expectPresent(sessionId),
        ),
      ).toBe(1);
      expect(
        store.readValue(
          sqlNumber,
          "SELECT count(*) FROM task WHERE id = 'task-proj-hist' AND project_id = ?",
          project.id,
        ),
      ).toBe(1);
      expect(
        store.readValue(
          sqlNumber,
          "SELECT count(*) FROM task_run WHERE id = 'run-proj-hist'",
        ),
      ).toBe(1);
      expect(
        store.readValue(
          sqlNumber,
          "SELECT count(*) FROM task_activity WHERE id = 'act-proj-hist'",
        ),
      ).toBe(1);

      // Disk files untouched
      expect(existsSync(markerFile)).toBe(true);
      expect(readFileSync(markerFile, "utf8")).toBe("never delete disk files");

      // memory-log sync marks conversations and tasks of deleted project as deleted
      memoryLog.syncFromHost(source, {
        conversationScope: (c) => `project:${c.projectId}`,
        taskScope: (t) => (t.projectId ? `project:${t.projectId}` : undefined),
      });
      expect(memoryLog.history.listSessions([`project:${project.id}`])).toEqual(
        [],
      );
      const memDb = new DatabaseSync(memoryLogPath, { readOnly: true });
      try {
        const memRows = memDb
          .prepare(
            "SELECT id, deleted FROM sessions WHERE id IN (?, ?) ORDER BY id",
          )
          .all(`conv:${directChat.id}`, "task:task-proj-hist") as {
          id: string;
          deleted: number;
        }[];
        expect(memRows).toEqual(
          expect.arrayContaining([
            { id: `conv:${directChat.id}`, deleted: 1 },
            { id: "task:task-proj-hist", deleted: 1 },
          ]),
        );
      } finally {
        memDb.close();
      }
    } finally {
      memoryLog.close();
    }
  });

  it("soft-deletes archived Git projects and supports batch deletion", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const localDir = tempDir("yuki-proj-del-batch-local-");
    const gitDir = tempDir("yuki-proj-del-batch-git-");
    makeRepoWithRemote(gitDir, "https://github.com/org/batch-repo.git");

    const { project: localProj } = await world.call<ProjectResults["add"]>(
      "projects",
      "add",
      { path: localDir, name: "BatchLocal" },
    );
    const { project: gitProj } = await world.call<ProjectResults["add"]>(
      "projects",
      "add",
      { path: gitDir, name: "BatchGit", asGit: true },
    );

    await world.call("projects", "update", {
      projectId: localProj.id,
      archived: true,
    });
    await world.call("projects", "update", {
      projectId: gitProj.id,
      archived: true,
    });

    const result = await world.call<ProjectResults["delete"]>(
      "projects",
      "delete",
      { projectIds: [localProj.id, gitProj.id] },
    );
    expect(result.deleted).toEqual([localProj.id, gitProj.id]);
    expect(world.projects().some((p) => p.id === localProj.id)).toBe(false);
    expect(world.projects().some((p) => p.id === gitProj.id)).toBe(false);
    expect(deletedProjects(world)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: localProj.id,
          name: "BatchLocal",
          mode: "local",
        }),
        expect.objectContaining({
          id: gitProj.id,
          name: "BatchGit",
          mode: "git",
        }),
      ]),
    );
    // Git checkout and README remain on disk
    expect(existsSync(join(gitDir, "README.md"))).toBe(true);
    expect(
      world.host.store.readValue(
        sqlNumber,
        "SELECT count(*) FROM project_repo WHERE project_id = ?",
        gitProj.id,
      ),
    ).toBe(1);
    expect(
      world.host.store.readValue(
        sqlNumber,
        "SELECT count(*) FROM project_repo_checkout WHERE project_id = ?",
        gitProj.id,
      ),
    ).toBe(1);
  });

  it("allows re-adding the same local path and Git repository after soft-delete without unique conflicts", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const localDir = tempDir("yuki-proj-readd-local-");
    const gitDir = tempDir("yuki-proj-readd-git-");
    makeRepoWithRemote(gitDir, "https://github.com/org/readd-repo.git");

    // Local project: add -> archive -> delete -> re-add same path via projects.add & projects.create
    const { project: local1 } = await world.call<ProjectResults["add"]>(
      "projects",
      "add",
      { path: localDir, name: "ReaddLocal" },
    );
    await world.call("projects", "update", {
      projectId: local1.id,
      archived: true,
    });
    await world.call("projects", "delete", { projectId: local1.id });

    const readdedLocal = await world.call<ProjectResults["add"]>(
      "projects",
      "add",
      { path: localDir, name: "ReaddLocalV2" },
    );
    expect(readdedLocal.existed).toBe(false);
    expect(readdedLocal.project.id).not.toBe(local1.id);
    expect(readdedLocal.project.archived).toBe(false);
    expect(readdedLocal.project.name).toBe("ReaddLocalV2");
    expect(world.projects().some((p) => p.id === readdedLocal.project.id)).toBe(
      true,
    );
    expect(world.projects().some((p) => p.id === local1.id)).toBe(false);

    // Git project: add asGit -> archive -> delete -> re-add same Git repo and bind same checkout
    const { project: git1 } = await world.call<ProjectResults["add"]>(
      "projects",
      "add",
      { path: gitDir, name: "ReaddGit", asGit: true },
    );
    await world.call("projects", "update", {
      projectId: git1.id,
      archived: true,
    });
    await world.call("projects", "delete", { projectId: git1.id });

    const readdedGit = await world.call<ProjectResults["add"]>(
      "projects",
      "add",
      { path: gitDir, name: "ReaddGitV2", asGit: true },
    );
    expect(readdedGit.existed).toBe(false);
    expect(readdedGit.project.id).not.toBe(git1.id);
    expect(readdedGit.project.mode).toBe("git");
    expect(readdedGit.project.checkouts?.length).toBe(1);
    expect(readdedGit.project.checkouts?.[0]?.directory.path).toBe(gitDir);
  });

  it("refuses active projects, agent home directories, unknown ids, and atomic batch failures", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const dir1 = tempDir("yuki-proj-refuse-1-");
    const dir2 = tempDir("yuki-proj-refuse-2-");

    const { project: activeProj } = await world.call<ProjectResults["add"]>(
      "projects",
      "add",
      { path: dir1, name: "ActiveOne" },
    );
    const { project: archivedProj } = await world.call<ProjectResults["add"]>(
      "projects",
      "add",
      { path: dir2, name: "ArchivedOne" },
    );
    await world.call("projects", "update", {
      projectId: archivedProj.id,
      archived: true,
    });

    // Active project refused
    const notArchived = await refusalOf(
      world.call("projects", "delete", { projectId: activeProj.id }),
      "project_not_archived",
    );
    expect(notArchived.message).toContain("ActiveOne");

    // Agent home project refused (even if archived bit were set directly)
    world.host.store.run(
      "UPDATE project SET archived = 1 WHERE id = ?",
      ada.homeProjectId,
    );
    await refusalOf(
      world.call("projects", "delete", { projectId: ada.homeProjectId }),
      "not_your_home",
    );

    // Empty / missing refused
    await refusalOf(world.call("projects", "delete", {}), "bad_args");
    await refusalOf(
      world.call("projects", "delete", { projectId: "does-not-exist" }),
      "unknown_project",
    );

    // Batch with one archived + one active refuses atomically: archivedProj stays intact!
    await refusalOf(
      world.call("projects", "delete", {
        projectIds: [archivedProj.id, activeProj.id],
      }),
      "project_not_archived",
    );
    expect(world.projects().some((p) => p.id === archivedProj.id)).toBe(true);
  });

  it("refuses archived projects with work in flight across messages, task runs, questions, requests, and schedules", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const dir = tempDir("yuki-proj-busy-");
    const { project } = await world.call<ProjectResults["add"]>(
      "projects",
      "add",
      { path: dir, name: "BusyProj" },
    );
    const chat = await world.workerChat(project.id, ada.id);
    await world.call("projects", "update", {
      projectId: project.id,
      archived: true,
    });

    const store = world.host.store;
    const now = Date.now();

    // 1. In-flight chat reply
    store.run(
      `INSERT INTO message (id, conversation_id, seq, kind, author, agent_id, text, thinking, status, revision, mentions, root_message_id, reply_to_id, data, created_at, updated_at)
       VALUES ('msg-busy', ?, 1, 'message', 'agent', ?, '', '', 'working', 1, '[]', 'msg-busy', NULL, '{}', ?, ?)`,
      chat.id,
      ada.id,
      now,
      now,
    );
    await refusalOf(
      world.call("projects", "delete", { projectId: project.id }),
      "project_in_use",
    );
    store.run("UPDATE message SET status = 'done' WHERE id = 'msg-busy'");

    // 2. Running task run
    store.run(
      `INSERT INTO task (id, title, status, created_by_agent, assignee_agent, project_id, created_at, updated_at)
       VALUES ('task-busy', 'In flight', 'in_progress', ?, ?, ?, ?, ?)`,
      ada.id,
      ada.id,
      project.id,
      now,
      now,
    );
    store.run(
      `INSERT INTO task_run (id, task_id, agent_id, status, created_at, started_at)
       VALUES ('run-busy', 'task-busy', ?, 'running', ?, ?)`,
      ada.id,
      now,
      now,
    );
    await refusalOf(
      world.call("projects", "delete", { projectId: project.id }),
      "project_in_use",
    );
    store.run(
      "UPDATE task_run SET status = 'completed', finished_at = ? WHERE id = 'run-busy'",
      now,
    );

    // 3. Pending task question
    store.run(
      `INSERT INTO task_question (id, task_id, run_id, agent_id, prompt, status, created_at, updated_at)
       VALUES ('q-busy', 'task-busy', 'run-busy', ?, 'Need decision?', 'pending', ?, ?)`,
      ada.id,
      now,
      now,
    );
    await refusalOf(
      world.call("projects", "delete", { projectId: project.id }),
      "project_in_use",
    );
    store.run(
      "UPDATE task_question SET status = 'answered' WHERE id = 'q-busy'",
    );

    // 4. Queued / working agent_request
    store.run(
      `INSERT INTO agent_request (id, kind, status, text, depth, from_agent_id, from_project_id, to_agent_id, to_project_id, created_at, updated_at)
       VALUES ('req-busy', 'consult', 'working', 'Check', 0, ?, ?, ?, ?, ?, ?)`,
      ada.id,
      project.id,
      ada.id,
      project.id,
      now,
      now,
    );
    await refusalOf(
      world.call("projects", "delete", { projectId: project.id }),
      "project_in_use",
    );
    store.run(
      "UPDATE agent_request SET status = 'answered' WHERE id = 'req-busy'",
    );

    // 5. Running schedule_run
    const primaryDirId = expectPresent(project.primaryDirectoryId);
    store.run(
      `INSERT INTO schedule (id, name, prompt, project_id, directory_id, machine_id, cron, timezone, status, created_at, updated_at)
       VALUES ('sched-busy', 'Nightly', 'Run checks', ?, ?, ?, '0 0 * * *', 'UTC', 'active', ?, ?)`,
      project.id,
      primaryDirId,
      expectPresent(project.machineId),
      now,
      now,
    );
    store.run(
      `INSERT INTO schedule_run (id, schedule_id, trigger, scheduled_for, started_at, status)
       VALUES ('srun-busy', 'sched-busy', 'schedule', ?, ?, 'running')`,
      now,
      now,
    );
    await refusalOf(
      world.call("projects", "delete", { projectId: project.id }),
      "project_in_use",
    );
    store.run(
      "UPDATE schedule_run SET status = 'completed', finished_at = ? WHERE id = 'srun-busy'",
      now,
    );

    // Once all work settles, deletion succeeds!
    const deleted = await world.call<ProjectResults["delete"]>(
      "projects",
      "delete",
      { projectId: project.id },
    );
    expect(deleted.deleted).toEqual([project.id]);
  });
});
