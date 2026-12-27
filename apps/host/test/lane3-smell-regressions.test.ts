import { MemoryLogSource } from "../src/memory/log-source";
import { expectPresent } from "../../../test/expect-present";
import type {
  AgentResults,
  ConversationResults,
  MachineView,
  ProjectResults,
  ScheduleResults,
  ScheduleView,
  SkillLibraryResults,
  TaskResults,
  WorkspacesScanResult,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationQueue } from "../src/conversations/queue";
import { Timeline } from "../src/conversations/store";
import { MemoryLogStore } from "../src/plugins/memory-log/store";
import { Projects } from "../src/projects";
import { RustAccelerationService } from "../src/rust-acceleration";
import { Settings } from "../src/settings";
import { boardSettings } from "../src/tasks/archiver";
import { TaskConversation } from "../src/tasks/conversation";
import {
  formatProjectMachineWhere,
  whyAgentIneligibleForProject,
} from "../src/tasks/discovery";
import { TaskRunStore } from "../src/tasks/runs";
import { section, until } from "./client";
import { yard } from "./sshyard";
import { CLAUDE, World, refused, registryOf } from "./world";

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

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(expectPresent(dirs.pop()), { recursive: true, force: true });
  }
});

describe("Lane 3 architecture & smell regressions", () => {
  it("supports Git-mode projects end to end: deduplicated add, project chat, task execution & cleanup, schedules, skills, and deleted cleanup", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
    });
    try {
      world.client.wire.subscribe("schedules");
      const ada = await world.agent("Ada");
      const root = tempDir("yuki-git-e2e-");
      const repoDir = join(root, "setsuna-git");
      makeRepoWithRemote(repoDir, "https://github.com/org/setsuna.git");

      // 1. projects.add({ asGit: true }) creates once and deduplicates on repeat (even if archived)
      const first = await world.call<ProjectResults["add"]>("projects", "add", {
        path: repoDir,
        asGit: true,
      });
      expect(first.existed).toBe(false);
      expect(first.project.mode).toBe("git");

      await world.call("projects", "update", {
        projectId: first.project.id,
        archived: true,
      });
      const second = await world.call<ProjectResults["add"]>(
        "projects",
        "add",
        {
          path: repoDir,
          asGit: true,
        },
      );
      expect(second.existed).toBe(true);
      expect(second.project.id).toBe(first.project.id);
      expect(second.project.archived).toBe(false);

      // 2. Opening a project chat on a Git project resolves checkout directories on the agent's machine
      const openedChat = await world.call<
        ConversationResults["openProjectChat"]
      >("conversations", "openProjectChat", {
        projectId: first.project.id,
        agentId: ada.id,
      });
      expect(openedChat.conversation.projectId).toBe(first.project.id);
      world.client.wire.subscribe(
        `conversations.${openedChat.conversation.id}`,
      );
      const sent = await world.send({
        conversationId: openedChat.conversation.id,
        text: "Hello Git project chat",
      });
      await world.settled(
        openedChat.conversation.id,
        expectPresent(sent.replies[0]).id,
        "done",
      );

      // 3. Discovery eligibility and machine formatting handle Git projects accurately
      const primaryId =
        expectPresent(
          section<MachineView[]>(world.client, "machines", "list")?.[0],
        ).id ?? "";
      const gitRecord = new Projects(world.host.store).require(
        first.project.id,
      );
      expect(
        whyAgentIneligibleForProject({
          project: gitRecord,
          agentMachineId: primaryId,
          machineName: () => "LocalHost",
          isMachineOnline: () => true,
        }),
      ).toBeUndefined();
      expect(
        whyAgentIneligibleForProject({
          project: gitRecord,
          agentMachineId: "other-ssh",
          machineName: (id) => String(id),
          isMachineOnline: () => true,
        }),
      ).toContain("has no bound checkout");
      expect(
        formatProjectMachineWhere(gitRecord, null, () => "LocalHost"),
      ).toBe("on LocalHost");

      // 4. Creating a task and scanning workspace cleanup resolves Git project checkout directory
      const createdTask = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: first.project.id,
          status: "backlog",
          tasks: [{ title: "Git task", assignee: ada.id }],
        },
      );
      expect(expectPresent(createdTask.tasks[0]).directoryIds).toEqual([
        expectPresent(expectPresent(first.project.checkouts)[0]).directory.id,
      ]);
      const scanned = await world.call<WorkspacesScanResult>(
        "workspaces",
        "scan",
        {},
      );
      expect(scanned).toBeDefined();

      // 5. Creating and manually running a schedule on a Git project succeeds
      const createdSched = await world.call<ScheduleResults["create"]>(
        "schedules",
        "create",
        {
          name: "Git schedule",
          prompt: "Inspect Git checkout",
          projectId: first.project.id,
          agentId: ada.id,
          cron: "0 9 * * *",
          timezone: "UTC",
        },
      );
      expect(createdSched.schedule.cwd).toBe(repoDir);
      const ranSched = await world.call<ScheduleResults["runNow"]>(
        "schedules",
        "runNow",
        { id: createdSched.schedule.id },
      );
      expect(ranSched.run?.status).toBe("succeeded");
      expect(ranSched.run?.cwd).toBe(repoDir);

      // Active schedule blocks unbinding the Git checkout (`directory_in_use`)
      await refused(
        world.call("projects", "unbindCheckout", {
          projectId: first.project.id,
          repoId: expectPresent(expectPresent(first.project.repos)[0]).id,
        }),
        "directory_in_use",
      );

      // 6. Skills placement on a Git project places symlink in checkout and cleans up on soft-delete
      const createdSkill = await world.call<SkillLibraryResults["create"]>(
        "skills",
        "create",
        { name: "git-helper", description: "Helper skill" },
      );
      await world.call<SkillLibraryResults["addToProject"]>(
        "skills",
        "addToProject",
        {
          projectId: first.project.id,
          id: createdSkill.skill.id,
        },
      );
      const placedPath = join(repoDir, ".claude", "skills", "git-helper");
      expect(existsSync(placedPath)).toBe(true);

      // Cancel backlog task, archive project (which pauses the active schedule!), then soft-delete
      await world.call("tasks", "update", {
        taskId: expectPresent(createdTask.tasks[0]).id,
        status: "cancelled",
      });
      await world.call("projects", "update", {
        projectId: first.project.id,
        archived: true,
      });
      await until(
        () =>
          (
            section<ScheduleView[]>(world.client, "schedules", "list") ?? []
          ).find((s) => s.id === createdSched.schedule.id)?.status === "paused",
        "schedule paused after project archive",
      );

      // Resuming while project is archived is refused
      await refused(
        world.call("schedules", "resume", { id: createdSched.schedule.id }),
        "bad_state",
      );

      await world.call("projects", "delete", { projectId: first.project.id });
      await until(
        () =>
          !(
            section<ScheduleView[]>(world.client, "schedules", "list") ?? []
          ).some((s) => s.id === createdSched.schedule.id),
        "schedule hidden after project soft-delete",
      );

      // Placed skill link is already cleaned up when projects.delete resolves
      expect(existsSync(placedPath)).toBe(false);
    } finally {
      await world.stop();
    }
  }, 20_000);

  it("clears project_machine_config.default_agent_id, preserves historical agent_home, and pauses agent schedules on agent soft-delete", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
    });
    try {
      world.client.wire.subscribe("schedules");
      const ada = await world.agent("Ada");
      const root = tempDir("yuki-agent-cleanup-");
      const repoDir = join(root, "repo");
      makeRepoWithRemote(repoDir, "https://github.com/org/cleanup.git");

      const { project } = await world.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: repoDir, asGit: true },
      );
      await world.call("projects", "setMachineConfig", {
        projectId: project.id,
        defaultAgentId: ada.id,
      });
      const sched = await world.call<ScheduleResults["create"]>(
        "schedules",
        "create",
        {
          name: "Ada schedule",
          prompt: "Run as Ada",
          projectId: project.id,
          agentId: ada.id,
          cron: "0 12 * * *",
          timezone: "UTC",
        },
      );
      expect(sched.schedule.status).toBe("active");

      await world.call<AgentResults["delete"]>("agents", "delete", {
        agentId: ada.id,
      });

      // 1. Deleted agent's home project stays intact for historical DM chats (#251)
      expect(
        world.projects().find((p) => p.id === ada.homeProjectId)?.ownerAgentId,
      ).toBe(ada.id);

      // 2. project_machine_config.default_agent_id was cleared to null
      const updatedProject = expectPresent(
        world.projects().find((p) => p.id === project.id),
      );
      expect(updatedProject.machineConfigs?.[0]?.defaultAgentId).toBeNull();

      // 3. Schedule assigned to Ada was paused with explanatory lastError
      await until(
        () =>
          (
            section<ScheduleView[]>(world.client, "schedules", "list") ?? []
          ).find((s) => s.id === sched.schedule.id)?.status === "paused",
        "schedule paused after agent soft-delete",
      );
      const schedules =
        section<ScheduleView[]>(world.client, "schedules", "list") ?? [];
      const paused = schedules.find((s) => s.id === sched.schedule.id);
      expect(paused?.status).toBe("paused");
      expect(paused?.lastError).toContain("deleted");
    } finally {
      await world.stop();
    }
  });

  it("falls through per-machine rustAcceleration 'inherit' to project.rustAcceleration before global host setting", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
    });
    try {
      const primary = expectPresent(
        section<MachineView[]>(world.client, "machines", "list")?.[0],
      );
      const service = new RustAccelerationService({
        dataDir: world.dataDir,
        primary: {
          id: primary.id,
          kind: "primary",
          name: primary.name,
          status: "online",
          home: null,
          os: "linux",
          fingerprint: null,
          createdAt: 0,
          lastSeenAt: 0,
        },
        settings: new Settings(world.host.store),
        ssh: world.host.ssh,
        wire: {
          stateOf: () => () => undefined,
          handle: () => () => undefined,
          push: () => undefined,
          pushNow: () => undefined,
          event: () => undefined,
          state: {} as never,
          dispose: () => undefined,
        } as never,
      });

      // Global setting is OFF by default; project is "enabled", machineConfig is "inherit".
      const resolvedEnabled = await service.resolveForProject(
        {
          id: "p1",
          kind: "project",
          mode: "git",
          machineId: null,
          rustAcceleration: "enabled",
          machineConfigs: [
            {
              projectId: "p1",
              machineId: primary.id,
              defaultAgentId: null,
              rustAcceleration: "inherit",
              lastUsedAt: null,
              updatedAt: 0,
            },
          ],
        },
        primary.id,
      );
      expect(resolvedEnabled.desired).toBe(true);

      // Project is "disabled", machineConfig is "inherit" -> desired must be false.
      const resolvedDisabled = await service.resolveForProject(
        {
          id: "p1",
          kind: "project",
          mode: "git",
          machineId: null,
          rustAcceleration: "disabled",
          machineConfigs: [
            {
              projectId: "p1",
              machineId: primary.id,
              defaultAgentId: null,
              rustAcceleration: "inherit",
              lastUsedAt: null,
              updatedAt: 0,
            },
          ],
        },
        primary.id,
      );
      expect(resolvedDisabled.desired).toBe(false);
    } finally {
      await world.stop();
    }
  });

  it("fails closed on corrupt archiveAfterDays settings and on worktree schedule creation failure", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
    });
    try {
      const settings = new Settings(world.host.store);
      // Unset defaults to 7 days
      expect(boardSettings(settings).archiveAfterDays).toBe(7);

      // Corrupt stored value fails closed to null (off) instead of auto-archiving after 7 days
      world.host.store.run(
        "INSERT OR REPLACE INTO setting (key, value, updated_at) VALUES ('tasks.archiveAfterDays', ?, 0)",
        JSON.stringify("corrupted-value"),
      );
      expect(boardSettings(settings).archiveAfterDays).toBeNull();

      // Worktree schedule on a non-git plain directory fails the run instead of running in primary cwd
      const ada = await world.agent("Ada");
      const plainDir = tempDir("yuki-sched-non-git-");
      const { project } = await world.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: plainDir, name: "PlainNotes" },
      );
      const sched = await world.call<ScheduleResults["create"]>(
        "schedules",
        "create",
        {
          name: "Isolated check",
          prompt: "Must not run unisolated",
          projectId: project.id,
          agentId: ada.id,
          cron: "0 9 * * *",
          timezone: "UTC",
          isolation: "worktree",
        },
      );
      const ran = await world.call<ScheduleResults["runNow"]>(
        "schedules",
        "runNow",
        { id: sched.schedule.id },
      );
      expect(ran.run?.status).toBe("failed");
      expect(ran.run?.error).toContain("Worktree isolation requested");
      // Schedule itself remains active (not permanently marked completed)
      expect(ran.schedule.status).toBe("active");
    } finally {
      await world.stop();
    }
  });

  it("preserves later queued messages via throughSeq bound and derives TaskConversation.reported from TaskRunStore", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
    });
    try {
      const store = world.host.store;
      const ada = await world.agent("Ada");
      const timeline = new Timeline(store);
      const queue = new ConversationQueue(store);
      const dir = tempDir("yuki-task-conv-");
      const { project } = await world.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: dir },
      );
      const created = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          status: "backlog",
          tasks: [{ title: "Queue bound task", assignee: ada.id }],
        },
      );
      const task = expectPresent(created.tasks[0]);
      const execChatId = expectPresent(
        expectPresent(world.host.product.tasks.board.detail(task.id))
          .executionConversationId,
      );
      const lane = { taskId: task.id, agentId: null };

      const m1 = timeline.append({
        conversationId: execChatId,
        kind: "message",
        author: "user",
        text: "first input",
      });
      queue.leave(lane, { messageId: m1.id });
      const highWater = queue.maxSeq(lane);
      expect(highWater).toBeGreaterThan(0);

      const m2 = timeline.append({
        conversationId: execChatId,
        kind: "message",
        author: "user",
        text: "arrived during startup/stop",
      });
      queue.leave(lane, { messageId: m2.id });

      // Bounded inputs & clear only consume up to `highWater`, preserving `m2`
      expect(
        queue.inputs(execChatId, null, highWater).map((row) => row.message_id),
      ).toEqual([m1.id]);
      queue.clear(lane, false, highWater);
      expect(
        queue.inputs(execChatId, null).map((row) => row.message_id),
      ).toEqual([m2.id]);

      // TaskConversation.reported derives from TaskRunStore.isReported(runId)
      const runs = new TaskRunStore(store);
      const run = runs.create(task.id, null);
      runs.start(run.id);
      const conv = new TaskConversation(
        { runs } as never,
        run,
        (() => "") as never,
        () => false,
        false,
      );
      expect(conv.reported).toBe(false);
      runs.reported(run.id);
      expect(conv.reported).toBe(true);
    } finally {
      await world.stop();
    }
  });

  it("hides archived tasks' execution conversations in MemoryLogStore.syncFromHost", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
    });
    try {
      const ada = await world.agent("Ada");
      const dir = tempDir("yuki-memlog-arch-");
      const { project } = await world.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: dir, name: "MemProj" },
      );
      const created = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          status: "backlog",
          tasks: [{ title: "Archivable task", assignee: ada.id }],
        },
      );
      const task = expectPresent(created.tasks[0]);
      const detail = expectPresent(
        world.host.product.tasks.board.detail(task.id),
      );
      const execChatId = expectPresent(detail.executionConversationId);
      expect(execChatId).toBeTruthy();

      world.host.product.engine.timeline.append({
        conversationId: execChatId,
        kind: "message",
        author: "agent",
        agentId: ada.id,
        text: "Secret execution transcript output",
        status: "done",
      });

      const memPath = join(world.dataDir, "test-mem-arch.db");
      const memStore = new MemoryLogStore(memPath);
      try {
        const resolvers = {
          conversationScope: (c: { projectId: string }) =>
            `project:${c.projectId}`,
          taskScope: (t: { projectId: string | null; archived: number }) =>
            t.archived === 1 || t.projectId === null || t.projectId === ""
              ? undefined
              : `project:${t.projectId}`,
        };
        memStore.syncFromHost(
          new MemoryLogSource(world.host.store.db),
          resolvers,
        );
        expect(
          memStore.history
            .listSessions([`project:${project.id}`])
            .some((s) => s.id === `conv:${execChatId}`),
        ).toBe(true);

        // Archive the task (note: execution conversation row itself keeps conversation.archived = 0)
        await world.call("tasks", "update", {
          taskId: task.id,
          status: "cancelled",
        });
        await world.call("tasks", "archive", { taskId: task.id });

        memStore.syncFromHost(
          new MemoryLogSource(world.host.store.db),
          resolvers,
        );
        expect(
          memStore.history
            .listSessions([`project:${project.id}`])
            .some((s) => s.id === `conv:${execChatId}`),
        ).toBe(false);

        const rawDb = new DatabaseSync(memPath, { readOnly: true });
        try {
          const row = rawDb
            .prepare("SELECT archived FROM sessions WHERE id = ?")
            .get(`conv:${execChatId}`) as { archived: number } | undefined;
          expect(row?.archived).toBe(1);
        } finally {
          rawDb.close();
        }
      } finally {
        memStore.close();
      }
    } finally {
      await world.stop();
    }
  });

  it("never probes unrelated unbound SSH hosts during projects.listRemoteBranches", async () => {
    const lab = await yard({}, (remoteHome) => {
      // Leave a sentinel marker if git ls-remote is ever invoked on this unrelated SSH host.
      mkdirSync(join(remoteHome, "bin"), { recursive: true });
    });
    try {
      const added = await lab.lab({ name: "unrelated-ssh" });
      await lab.connect(added.host.id);
      await lab.standing(added.host.id, "connected");

      // Create a Git project with NO checkouts and NO machineConfig on `unrelated-ssh`,
      // pointing to an unreachable localhost port so primary fails fast.
      const { project } = await lab.world.call<ProjectResults["createGit"]>(
        "projects",
        "createGit",
        { repos: [{ remoteUrl: "https://127.0.0.1:1/org/private-repo.git" }] },
      );
      const repoId = expectPresent(expectPresent(project.repos)[0]).id;

      let sshGitInvoked = false;
      const origProgram = lab.world.host.ssh.program.bind(lab.world.host.ssh);
      lab.world.host.ssh.program = ((machineId: string) => {
        const prog = origProgram(machineId);
        if (!prog || machineId !== added.host.machineId) {
          return prog;
        }
        return new Proxy(prog, {
          get(target, prop) {
            if (prop === "request") {
              return async (
                method: string,
                params: unknown,
                timeout?: number,
              ) => {
                if (method === "git.run") {
                  sshGitInvoked = true;
                }
                return (
                  target.request as (
                    m: string,
                    p: unknown,
                    t?: number,
                  ) => Promise<unknown>
                )(method, params, timeout);
              };
            }
            const value: unknown = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }) as typeof lab.world.host.ssh.program;

      await expect(
        lab.world.call("projects", "listRemoteBranches", {
          projectId: project.id,
          repoId,
        }),
      ).rejects.toBeDefined();

      expect(sshGitInvoked).toBe(false);
    } finally {
      await lab.close();
    }
  }, 30_000);
});
