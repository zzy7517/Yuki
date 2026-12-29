import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Agents } from "../src/agents";
import { machineAt } from "../src/machine-work";
import { MemoryLogSource } from "../src/memory/log-source";
import { Projects } from "../src/projects";
import { WorkspaceBindings } from "../src/tasks/workspace-bindings";
import { registryOf, runtimeOf, until, World } from "./world";

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["init", "--quiet", "-b", "main"], { cwd: dir, env });
  mkdirSync(join(dir, "packages", "sub"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  writeFileSync(
    join(dir, "packages", "sub", "file.ts"),
    "export const x = 1;\n",
  );
  execFileSync("git", ["add", "."], { cwd: dir, env });
  execFileSync("git", ["commit", "--quiet", "-m", "initial"], {
    cwd: dir,
    env,
  });
}

function buildRegistry(world: World, primaryId: string) {
  const projects = new Projects(world.host.store);
  const agents = new Agents(world.host.store, projects, {
    primary: { id: primaryId },
    home: world.host.dataDir,
    installed: () => true,
    refused: () => undefined,
  });
  return { projects, agents };
}

describe("Swarm host isolation guards (memory-log, multi-dir bindings, removeDirectory)", () => {
  const worlds: World[] = [];

  const startWorld = async (taskRuns = true): Promise<World> => {
    const runtimes = registryOf(
      runtimeOf("claude", (turn) => {
        turn.say("acknowledged");
      }),
    );
    const world = await World.start({ runtimes, timer: false, taskRuns });
    worlds.push(world);
    return world;
  };

  afterEach(async () => {
    while (worlds.length > 0) {
      const world = worlds.pop();
      if (world !== undefined) {
        await world.stop();
      }
    }
  });

  it("excludes hidden Swarm worker chats from MemoryLogSource and memory-log project indexing", async () => {
    const world = await startWorld(true);
    const { agent, project, conversation: ordinary } = await world.chat("Ada");
    const primaryId = project.project.machineId ?? "";
    expect(primaryId).not.toBe("");
    const { projects, agents } = buildRegistry(world, primaryId);
    const projectRecord = projects.require(project.project.id);
    const conversations = world.host.product.engine.conversations;
    const timeline = world.host.product.engine.timeline;

    const worker = conversations.create(
      {
        name: "worker-mem",
        agentIds: [agent.id],
        stewardId: agent.id,
        ownContext: true,
        swarmId: "sw_1122334455",
        directoryIds: projectRecord.directories.map((dir) => dir.id),
      },
      {
        project: projectRecord,
        directories: projectRecord.directories,
        agentOf: (id) => agents.get(id),
      },
    );

    timeline.append({
      conversationId: ordinary.id,
      kind: "message",
      author: "user",
      text: "ORDINARY_PROJECT_CANARY_ALPHA",
    });
    timeline.append({
      conversationId: worker.id,
      kind: "message",
      author: "user",
      text: "SWARM_WORKER_SECRET_CANARY_OMEGA",
    });

    const sourceRows = new MemoryLogSource(world.host.store.db).conversations();
    expect(sourceRows.map((row) => row.id)).toContain(ordinary.id);
    expect(sourceRows.map((row) => row.id)).not.toContain(worker.id);

    await world.call("conversations", "setMemory", { logIndexEnabled: true });
    await until(
      () => world.host.product.memoryLog.active,
      "memory-log plugin activates",
    );
    world.host.product.memoryLog.syncStrict();

    const scope = `project-${project.project.id}`;
    const ordinaryHits = world.host.product.memoryLog.search(
      [scope],
      "ORDINARY_PROJECT_CANARY_ALPHA",
      10,
    );
    expect(ordinaryHits.length).toBeGreaterThan(0);

    const workerHits = world.host.product.memoryLog.search(
      [scope],
      "SWARM_WORKER_SECRET_CANARY_OMEGA",
      10,
    );
    expect(workerHits).toEqual([]);
  });

  it("maps multi-directory Swarm workers to the matching project directory (inherit, share, branch) and ignores worker chats in removeDirectory", async () => {
    const world = await startWorld(false);
    const dirA = join(world.dataDir, "repo-a");
    const dirB = join(world.dataDir, "repo-b");
    initRepo(dirA);
    initRepo(dirB);

    const created = await world.call<{
      project: {
        id: string;
        primaryDirectoryId: string | null;
        machineId: string | null;
      };
    }>("projects", "create", { path: dirA });
    const added = await world.call<{ directory: { id: string } }>(
      "projects",
      "addDirectory",
      { projectId: created.project.id, path: dirB },
    );
    const projectId = created.project.id;
    const dirAId = created.project.primaryDirectoryId ?? "";
    const dirBId = added.directory.id;
    const primaryId = created.project.machineId ?? "";
    expect(dirAId).not.toBe("");
    expect(dirBId).not.toBe("");
    expect(primaryId).not.toBe("");

    const agent = await world.agent("MultiDirWorker");
    const { projects, agents } = buildRegistry(world, primaryId);
    const projectRecord = projects.require(projectId);

    const shareWorktree = join(
      world.dataDir,
      "swarms",
      "sw_a1b2c3d4e5",
      "work",
      "share-b",
    );
    const branchClone = join(
      world.dataDir,
      "swarms",
      "sw_a1b2c3d4e5",
      "work",
      "branch-b",
    );
    mkdirSync(join(world.dataDir, "swarms", "sw_a1b2c3d4e5", "work"), {
      recursive: true,
    });
    execFileSync(
      "git",
      ["worktree", "add", "-b", "swarm/share-b", shareWorktree, "HEAD"],
      { cwd: dirB },
    );
    execFileSync(
      "git",
      ["clone", "--no-hardlinks", "--local", dirB, branchClone],
      {
        cwd: world.dataDir,
      },
    );

    const locations = new Map<string, { readonly cwd: string }>();
    const machineOf = (machineId: string) =>
      machineAt(machineId, {
        primary: {
          id: primaryId,
          kind: "primary",
          name: "local",
          status: "online",
          fingerprint: null,
          home: world.dataDir,
          os: process.platform,
          createdAt: 0,
          lastSeenAt: 0,
        },
        places: world.host.product.places,
        projects,
        git: "git",
        worktreesDir: join(world.dataDir, "worktrees"),
        agentsHome: agents.home,
        warn: () => undefined,
        ssh: world.host.ssh,
      });

    const bindings = new WorkspaceBindings({
      dataDir: world.dataDir,
      primaryId,
      warn: () => undefined,
      task: () => undefined,
      projects: () => projects.list(),
      machineOf,
      swarmLocation: (id) => locations.get(id),
      chat: () => ({
        kind: "group",
        projectId,
        directoryIds: [dirAId, dirBId],
        members: [agent.id],
      }),
    });

    const cases: readonly { readonly id: string; readonly cwd: string }[] = [
      { id: "worker-inherit", cwd: join(dirB, "packages", "sub") },
      { id: "worker-share", cwd: shareWorktree },
      { id: "worker-branch", cwd: branchClone },
    ];
    for (const entry of cases) {
      locations.set(entry.id, { cwd: entry.cwd });

      // Default resolution (no directoryId) targets dirB with the worker checkout.
      const defaultBound = await bindings.resolve(
        { conversationId: entry.id },
        undefined,
        { probe: false },
      );
      expect(defaultBound.directoryId).toBe(dirBId);
      expect(realpathSync(defaultBound.path)).toBe(realpathSync(entry.cwd));

      // Explicit dirB targets the worker checkout.
      const dirBBound = await bindings.resolve(
        { conversationId: entry.id },
        dirBId,
        { probe: false },
      );
      expect(dirBBound.directoryId).toBe(dirBId);
      expect(realpathSync(dirBBound.path)).toBe(realpathSync(entry.cwd));

      // Explicit dirA stays untouched on dirA's own checkout.
      const dirABound = await bindings.resolve(
        { conversationId: entry.id },
        dirAId,
        { probe: false },
      );
      expect(dirABound.directoryId).toBe(dirAId);
      expect(realpathSync(dirABound.path)).toBe(realpathSync(dirA));
    }

    locations.set("unmatched", { cwd: join(world.dataDir, "unrelated") });
    await expect(
      bindings.resolve({ conversationId: "unmatched" }, undefined, {
        probe: false,
      }),
    ).rejects.toThrow();

    // Create a hidden Swarm worker chat referencing both directories in `conversation_directory`,
    // then verify it NEVER blocks `projects.removeDirectory` for dirB.
    const workerChat = world.host.product.engine.conversations.create(
      {
        name: "hidden-worker",
        agentIds: [agent.id],
        stewardId: agent.id,
        ownContext: true,
        swarmId: "sw_a1b2c3d4e5",
        directoryIds: [dirAId, dirBId],
      },
      {
        project: projectRecord,
        directories: projectRecord.directories,
        agentOf: (id) => agents.get(id),
      },
    );
    expect(workerChat.directoryIds).toEqual([dirAId, dirBId]);
    expect(projects.usesOf(projectId, dirBId)).toEqual({
      conversations: 0,
      tasks: 0,
      schedules: 0,
    });

    const removed = await world.call<{
      project: { directories?: { id: string }[] };
    }>("projects", "removeDirectory", { projectId, directoryId: dirBId });
    expect(removed.project.directories?.map((dir) => dir.id)).toEqual([dirAId]);
  });
});
