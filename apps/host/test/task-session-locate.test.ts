/*
 * On-demand native agent session location and progressive disclosure for the global Leader:
 *
 * - L0 overview and L1 list_tasks never inject session ids, native ids or file paths, and state
 *   what remains unloaded and how to drill down;
 * - L2 get_task(detail="summary") returns compact metadata plus an indexed Runs list without
 *   dumping full descriptions, timelines or native paths;
 * - L3 locate_task_session is global-Leader-only (never exposed to project chats, free chats or
 *   Workers), returns verified paths when live, persists verified paths so post-restart lookups
 *   stay cached_unverified without waking the CLI, returns id_only without guessing paths for
 *   runtimes lacking nativeSessionFile, and enforces remote machine scoping + offline fallbacks.
 */
import { expectPresent } from "../../../test/expect-present";
import type { Runtime, Session } from "@botiverse/oar";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import type {
  ConversationResults,
  ProjectView,
  TaskResults,
  TaskRunView,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DISPATCH_INSTRUCTIONS } from "../src/tasks/conversation-tools";
import {
  locateTaskSessionTool,
  type SessionLocationDeps,
} from "../src/tasks/locate-session";
import { until } from "./client";
import { toolsOf } from "./tools";
import { World, registryOf, runtimeOf } from "./world";

const SECRET_TRANSCRIPT = "PRIVATE-TRANSCRIPT-BODY-9f2c";

function repository(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.com",
        ...args,
      ],
      { encoding: "utf8" },
    );
  git("init", "--quiet", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "First");
}

function makeBrain(
  id: string,
  options: {
    nativeFileOnTurn?: (dir: string, sessionId: string) => string;
    onOpen?: () => void;
    workerTools?: string[];
  } = {},
) {
  const createdFiles = new Map<string, string>();
  let fileDir = "";
  const base = runtimeOf(id, async (said: ScriptedTurn) => {
    const tools = expectPresent(await toolsOf(said));
    const names = (await tools.names()).sort();
    if (names.includes("finish_task")) {
      options.workerTools?.push(...names);
      const asked = /REPORT (in_review|blocked) (.+)/u.exec(said.input);
      const reply = await tools.call("finish_task", {
        summary: asked?.[2] ?? `${SECRET_TRANSCRIPT} done`,
        status: asked?.[1] ?? "in_review",
      });
      said.say(`${SECRET_TRANSCRIPT} ${reply.text}`);
      return;
    }
    const last = said.input.trimEnd().split("\n").at(-1) ?? "";
    const call = /^CALL (\S+)(?: (.*))?$/u.exec(last);
    if (call !== null) {
      const reply = await tools.call(
        expectPresent(call[1]),
        call[2] === undefined ? {} : JSON.parse(call[2]),
      );
      said.say(reply.text);
      return;
    }
    if (last === "RAW") {
      said.say(said.input);
      return;
    }
    if (last === "TOOLS") {
      said.say(names.join("\n"));
      return;
    }
    said.say(`ok: ${last}`);
  });
  const runtime: Runtime = {
    ...base,
    session: async (installation, sessionOptions, context) => {
      options.onOpen?.();
      const session = await base.session(installation, sessionOptions, context);
      if (options.nativeFileOnTurn === undefined) {
        return session;
      }
      const wrapped: Session = {
        ...session,
        prompt: async (input, promptOptions) => {
          if (fileDir !== "" && !createdFiles.has(session.id)) {
            const filePath = options.nativeFileOnTurn!(fileDir, session.id);
            writeFileSync(filePath, `{"secret":"${SECRET_TRANSCRIPT}"}\n`);
            createdFiles.set(session.id, filePath);
          }
          return session.prompt(input, promptOptions);
        },
        nativeSessionFile() {
          return Promise.resolve(createdFiles.get(this.id) ?? null);
        },
      };
      return wrapped;
    },
  };
  return {
    runtime,
    setFileDir(dir: string) {
      fileDir = dir;
    },
  };
}

async function askIn(
  world: World,
  conversationId: string,
  text: string,
): Promise<string> {
  const sent = await world.send({ conversationId, text });
  const reply = expectPresent(sent.replies.at(-1));
  await world.settled(conversationId, reply.id, "done");
  return (
    world.timeline(conversationId).find((row) => row.id === reply.id)?.text ??
    ""
  );
}

describe("on-demand task session location and progressive disclosure", () => {
  let world: World;
  afterEach(async () => {
    await world?.stop();
  });

  it("persists verified native files on first turn, uses cached_unverified after restart without waking the CLI, and never guesses paths for id_only runtimes", async () => {
    let codexOpens = 0;
    const workerTools: string[] = [];
    const codex = makeBrain("codex", {
      onOpen: () => {
        codexOpens++;
      },
      nativeFileOnTurn: (dir, sessionId) =>
        join(dir, `rollout-${sessionId}.jsonl`),
      workerTools,
    });
    const claude = makeBrain("claude", { workerTools });
    const runtimes = registryOf(codex.runtime, claude.runtime);

    world = await World.start({ runtimes });
    const nativeDir = join(world.dataDir, "mock-codex-sessions");
    mkdirSync(nativeDir, { recursive: true });
    codex.setFileDir(nativeDir);

    const leaderId = (
      await world.call<{ agent: { id: string } }>("agents", "create", {
        name: "Leader",
        runtime: "claude",
      })
    ).agent.id;
    const codexWorkerId = (
      await world.call<{ agent: { id: string } }>("agents", "create", {
        name: "WorkerCodex",
        runtime: "codex",
      })
    ).agent.id;
    const claudeWorkerId = (
      await world.call<{ agent: { id: string } }>("agents", "create", {
        name: "WorkerClaude",
        runtime: "claude",
      })
    ).agent.id;

    const repo = join(world.dataDir, "repo-alpha");
    repository(repo);
    const { project } = await world.call<{ project: ProjectView }>(
      "projects",
      "create",
      { path: repo },
    );

    const { globalLeader } = await world.call<
      ConversationResults["ensureGlobalLeader"]
    >("conversations", "ensureGlobalLeader", { agentId: leaderId });
    const door = globalLeader.conversationId;
    await world.follow(`conversations.${door}`);

    const board = world.host.product.tasks.board;
    const { tasks: created } = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        projectId: project.id,
        tasks: [
          {
            title: "Codex work",
            assignee: codexWorkerId,
            description: `REPORT in_review ${SECRET_TRANSCRIPT} finished codex`,
          },
          {
            title: "Claude work",
            assignee: claudeWorkerId,
            description: `REPORT in_review ${SECRET_TRANSCRIPT} finished claude`,
          },
        ],
      },
    );
    const codexTask = expectPresent(created[0]);
    const claudeTask = expectPresent(created[1]);
    const createdTasks = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        projectId: project.id,
        status: "backlog",
        tasks: [
          {
            title: "Never started",
            assignee: codexWorkerId,
            description: "Still in backlog",
          },
        ],
      },
    );
    const backlogTask = expectPresent(createdTasks.tasks[0]);

    await until(
      () => board.find(codexTask.id)?.status === "in_review",
      "codex task to report",
    );
    await until(
      () => board.find(claudeTask.id)?.status === "in_review",
      "claude task to report",
    );

    // Workers must never receive locate_task_session.
    expect(workerTools).not.toContain("locate_task_session");
    expect(workerTools).toContain("get_task");

    // Project chat and ordinary free chat must never receive locate_task_session.
    const projectChat = await world.workerChat(project.id, claudeWorkerId);
    expect(await askIn(world, projectChat.id, "TOOLS")).not.toContain(
      "locate_task_session",
    );
    const { conversation: freeChat } = await world.call<{
      conversation: { id: string };
    }>("conversations", "create", { agentIds: [claudeWorkerId] });
    await world.follow(`conversations.${freeChat.id}`);
    expect(await askIn(world, freeChat.id, "TOOLS")).not.toContain(
      "locate_task_session",
    );

    // Global Leader sees locate_task_session in its door, and never receives inspect_repository.
    const doorTools = await askIn(world, door, "TOOLS");
    expect(doorTools).toContain("locate_task_session");
    expect(doorTools).not.toContain("inspect_repository");

    // L0: Default overview header has compact non-zero counts only (progressive disclosure lives in appendSystemPrompt), no session ids or file paths.
    const rawPrompt = await askIn(world, door, "RAW");
    expect(rawPrompt).toContain("[projects — you are the global Leader");
    expect(rawPrompt).not.toContain("These are summary counts only");
    expect(rawPrompt).not.toContain("rollout-");
    expect(rawPrompt).not.toContain(SECRET_TRANSCRIPT);
    expect(DISPATCH_INSTRUCTIONS).not.toContain("locate_task_session");

    // L1: list_tasks has layered footer and never leaks session ids or paths.
    const listed = await askIn(
      world,
      door,
      'CALL list_tasks {"scope":"leading","view":"open"}',
    );
    expect(listed).toContain("[layer: task_index");
    expect(listed).toContain("unloaded:");
    expect(listed).toContain("locate_task_session");
    expect(listed).not.toContain("rollout-");
    expect(listed).not.toContain(SECRET_TRANSCRIPT);

    // L2: get_task(detail="summary") omits full description/timeline, gives indexed runs.
    const summary = await askIn(
      world,
      door,
      `CALL get_task ${JSON.stringify({ task: `#${codexTask.number}`, detail: "summary" })}`,
    );
    expect(summary).toContain("[layer: task_summary");
    expect(summary).toContain("Runs (1 total, oldest first):");
    expect(summary).toContain("#1 ");
    expect(summary).toContain("[executor |");
    expect(summary).toContain("session:yes");
    expect(summary).toContain("locate_task_session");
    expect(summary).not.toContain(SECRET_TRANSCRIPT);
    expect(summary).not.toContain("rollout-");

    // L3 (live codex): returns verified_file and never leaks transcript body.
    const codexLive = JSON.parse(
      await askIn(
        world,
        door,
        `CALL locate_task_session ${JSON.stringify({ task: `#${codexTask.number}` })}`,
      ),
    );
    expect(codexLive.executionMachine).toMatchObject({
      scope: "local",
      online: true,
    });
    expect(codexLive.yukiSession).toMatchObject({
      runtime: "codex",
      live: true,
      retired: false,
      hostTranscriptStore: {
        kind: "yuki_host_sqlite",
        table: "session_entry",
        machineScope: "host_primary",
        readAccessGranted: false,
      },
    });
    expect(codexLive.nativeLocation).toMatchObject({
      locationStatus: "verified_file",
      reason: "verified_live",
      storageKind: "local_file",
      verificationSource: "live_native_session_file",
    });
    expect(codexLive.nativeLocation.path).toContain(
      `rollout-${codexLive.yukiSession.nativeId}.jsonl`,
    );
    expect(codexLive.access.contentReadGranted).toBe(false);
    expect(JSON.stringify(codexLive)).not.toContain(SECRET_TRANSCRIPT);

    // L3 (live claude): no nativeSessionFile -> id_only, never fabricates a path.
    const claudeLoc = JSON.parse(
      await askIn(
        world,
        door,
        `CALL locate_task_session ${JSON.stringify({ task: `#${claudeTask.number}` })}`,
      ),
    );
    expect(claudeLoc.yukiSession.runtime).toBe("claude");
    expect(claudeLoc.yukiSession.nativeId).toBeTruthy();
    expect(claudeLoc.nativeLocation).toMatchObject({
      locationStatus: "id_only",
      reason: "runtime_no_file_locator",
      storageKind: "id_only_opaque",
      path: null,
      displayPath: null,
      verificationSource: "none",
    });

    // Never-run task returns not_found / never_run.
    const neverRun = JSON.parse(
      await askIn(
        world,
        door,
        `CALL locate_task_session ${JSON.stringify({ task: `#${backlogTask.number}` })}`,
      ),
    );
    expect(neverRun.nativeLocation).toMatchObject({
      locationStatus: "not_found",
      reason: "never_run",
      path: null,
    });

    // Restart the host so no runtime session process is live.
    const opensBeforeRestart = codexOpens;
    const savedDataDir = world.dataDir;
    await world.halt();
    world = await World.start({ dataDir: savedDataDir, runtimes });
    await world.follow(`conversations.${door}`);

    // L3 after restart: returns cached_unverified from persisted DB without waking codex CLI.
    const codexCached = JSON.parse(
      await askIn(
        world,
        door,
        `CALL locate_task_session ${JSON.stringify({ task: `#${codexTask.number}` })}`,
      ),
    );
    expect(codexOpens).toBe(opensBeforeRestart);
    expect(codexCached.yukiSession.live).toBe(false);
    expect(codexCached.nativeLocation).toMatchObject({
      locationStatus: "cached_unverified",
      reason: "session_not_live",
      storageKind: "local_file",
      path: codexLive.nativeLocation.path,
      verificationSource: "persisted_from_live",
    });
    expect(codexCached.nativeLocation.verifiedAt).toBeTruthy();

    // Multi-run: switch executor + rerun creates a second session while preserving run #1's metadata.
    const execChatId = expectPresent(
      expectPresent(world.host.product.tasks.board.detail(codexTask.id))
        .executionConversationId,
    );
    await world.call("conversations", "switchTaskAgent", {
      conversationId: execChatId,
      previousAgentId: codexWorkerId,
      agentId: claudeWorkerId,
    });
    await world.call("tasks", "rerun", { taskId: codexTask.id });
    await until(
      () =>
        expectPresent(
          world.host.product.tasks.board.detail(codexTask.id),
        ).runs.at(-1)?.status === "completed",
      "rerun on switched executor to finish",
    );

    const latestRunLoc = JSON.parse(
      await askIn(
        world,
        door,
        `CALL locate_task_session ${JSON.stringify({ task: `#${codexTask.number}` })}`,
      ),
    );
    expect(latestRunLoc.selection).toMatchObject({
      rule: "latest_with_session",
      runIndex: 2,
      totalRuns: 2,
      distinctSessions: 2,
      agent: { id: claudeWorkerId, name: "WorkerClaude" },
    });
    expect(latestRunLoc.yukiSession.runtime).toBe("claude");
    expect(latestRunLoc.nativeLocation.locationStatus).toBe("id_only");
    expect(latestRunLoc.otherRuns).toHaveLength(1);
    expect(latestRunLoc.otherRuns[0]).toMatchObject({
      runIndex: 1,
      sameSession: false,
    });

    // Explicit run="1" still resolves the original codex run and its cached file path.
    const firstRunLoc = JSON.parse(
      await askIn(
        world,
        door,
        `CALL locate_task_session ${JSON.stringify({ task: `#${codexTask.number}`, run: "1" })}`,
      ),
    );
    expect(firstRunLoc.selection).toMatchObject({
      rule: "explicit_run",
      runIndex: 1,
      agent: { id: codexWorkerId, name: "WorkerCodex" },
    });
    expect(firstRunLoc.yukiSession.runtime).toBe("codex");
    expect(firstRunLoc.nativeLocation.locationStatus).toBe("cached_unverified");
    expect(firstRunLoc.nativeLocation.path).toBe(codexLive.nativeLocation.path);

    // Archived project is forbidden.
    await world.call("projects", "update", {
      projectId: project.id,
      archived: true,
    });
    const forbidden = JSON.parse(
      await askIn(
        world,
        door,
        `CALL locate_task_session ${JSON.stringify({ task: `#${codexTask.number}` })}`,
      ),
    );
    expect(forbidden.nativeLocation.locationStatus).toBe("forbidden");
    expect(forbidden.nativeLocation.reason).toBe("outside_managed_projects");
  }, 60_000);

  it("handles SSH remote scope, offline fallback, queued/plan/missing states, reviewer lanes, and antigravity id_only accurately", async () => {
    const project: ProjectView = {
      id: "proj-remote",
      name: "remote-api",
      machineId: "ssh-1",
      path: "/home/dev/remote-api",
      kind: "project",
      archived: false,
      createdAt: 1,
      updatedAt: 1,
      directories: [],
      primary: null,
      shareReports: false,
      mainConversationId: null,
    } as unknown as ProjectView;

    const runs: TaskRunView[] = [
      {
        id: "run-1",
        agentId: null,
        status: "completed",
        queueReason: null,
        machineId: "ssh-1",
        sessionId: "sess-ag",
        continuesRunId: null,
        workspace: "/home/dev/.yuki-remote/worktrees/task-198",
        nudged: false,
        error: null,
        createdAt: 1000,
        startedAt: 1001,
        finishedAt: 2000,
      },
      {
        id: "run-2",
        agentId: "agent-rev",
        status: "completed",
        queueReason: null,
        machineId: "ssh-1",
        sessionId: "sess-codex",
        continuesRunId: null,
        workspace: "/home/dev/.yuki-remote/worktrees/task-198",
        nudged: false,
        error: null,
        createdAt: 2100,
        startedAt: 2101,
        finishedAt: 2500,
      },
      {
        id: "run-3",
        agentId: null,
        status: "queued",
        queueReason: "machine_offline",
        machineId: "ssh-1",
        sessionId: null,
        continuesRunId: "run-1",
        workspace: null,
        nudged: false,
        error: null,
        createdAt: 3000,
        startedAt: null,
        finishedAt: null,
      },
    ];

    let online = true;
    let probeCalls = 0;
    const deps: SessionLocationDeps = {
      board: {
        find: (ref) =>
          ref === "#198" || ref === "task-198"
            ? ({
                id: "task-198",
                number: 198,
                projectId: "proj-remote",
              } as never)
            : ref === "#200"
              ? ({
                  id: "task-200",
                  number: 200,
                  projectId: "proj-remote",
                } as never)
              : undefined,
        detail: (id) =>
          id === "task-198"
            ? ({
                id: "task-198",
                number: 198,
                projectId: "proj-remote",
                assigneeAgentId: "agent-ag",
                runs,
              } as never)
            : id === "task-200"
              ? ({
                  id: "task-200",
                  number: 200,
                  projectId: "proj-remote",
                  assigneeAgentId: null,
                  runs: [],
                } as never)
              : undefined,
        isPlan: (id) => id === "task-200",
      },
      projects: {
        get: (id) => (id === "proj-remote" ? (project as never) : undefined),
      },
      agentOf: (id) =>
        id === "agent-ag"
          ? { name: "NeonWorker" }
          : id === "agent-rev"
            ? { name: "CodexReviewer" }
            : undefined,
      primary: { id: "local-1", name: "LocalHost" },
      machineName: (id) => (id === "ssh-1" ? "devbox-linux" : "LocalHost"),
      machineOnline: (id) => (id === "ssh-1" ? online : true),
      machineHome: (id) => (id === "ssh-1" ? "/home/dev" : "/Users/me"),
      sessionOf: (id) =>
        id === "sess-ag"
          ? ({
              id: "sess-ag",
              agentId: "agent-ag",
              conversationId: "conv-198",
              projectId: null,
              taskId: "task-198",
              purpose: "chat",
              runtime: "antigravity",
              nativeId: "ag-native-uuid-1234",
              nativeSessionFile: null,
              nativeFileVerifiedAt: null,
              cwd: "/home/dev/.yuki-remote/worktrees/task-198",
              model: "neon",
              retired: false,
              createdAt: 1001,
              updatedAt: 2000,
              lastSeq: 10,
              context: null,
              remoteSeq: 10,
            } as const)
          : id === "sess-codex"
            ? ({
                id: "sess-codex",
                agentId: "agent-rev",
                conversationId: "conv-198",
                projectId: null,
                taskId: "task-198",
                purpose: "chat",
                runtime: "codex",
                nativeId: "codex-thread-9999",
                nativeSessionFile:
                  "/home/dev/.codex/sessions/2026/12/21/rollout-9999.jsonl",
                nativeFileVerifiedAt: 2499,
                cwd: "/home/dev/.yuki-remote/worktrees/task-198",
                model: "gpt-5.4",
                retired: false,
                createdAt: 2101,
                updatedAt: 2500,
                lastSeq: 4,
                context: null,
                remoteSeq: 4,
              } as const)
            : undefined,
      probeNativeFile: async (sessionId) => {
        probeCalls++;
        if (sessionId === "sess-codex") {
          return {
            kind: "verified",
            path: "/home/dev/.codex/sessions/2026/12/21/rollout-9999.jsonl",
            verifiedAt: 5000,
          };
        }
        return { kind: "not_live" };
      },
      tempSessionCount: (id) => (id === "task-198" ? 2 : 0),
    };

    let authorized = true;
    const tool = locateTaskSessionTool(deps, () => {
      if (!authorized) {
        throw new Error("Not a managed project");
      }
    });
    const invoke = async (args: Record<string, unknown>) => {
      const res = await tool.handler(args, {} as never);
      if (typeof res === "string") {
        return { body: JSON.parse(res), isError: false };
      }
      const first = res.content[0];
      const text =
        first !== undefined && first.type === "text" ? first.text : "";
      return {
        body: JSON.parse(text),
        isError: res.isError === true,
      };
    };

    // Default selector skips queued run-3 (no session) and selects run-1 (antigravity), with an explicit note.
    const def = await invoke({ task: "#198" });
    expect(def.isError).toBe(false);
    expect(def.body.task.tempWorkspaceSessions).toBe(2);
    expect(def.body.selection.selectedRunId).toBe("run-1");
    expect(def.body.selection.note).toContain("run-3");
    expect(def.body.executionMachine).toEqual({
      id: "ssh-1",
      label: "devbox-linux",
      scope: "ssh",
      online: true,
    });
    expect(def.body.nativeLocation).toMatchObject({
      locationStatus: "id_only",
      reason: "runtime_no_file_locator",
      storageKind: "local_db_opaque",
      path: null,
      displayPath: null,
    });
    // Never fabricates a path from antigravity nativeId.
    expect(def.body.nativeLocation.path).toBeNull();

    // selector="latest" returns run-3 as not_found / run_not_started.
    const latest = await invoke({ task: "#198", selector: "latest" });
    expect(latest.body.selection.selectedRunId).toBe("run-3");
    expect(latest.body.nativeLocation).toMatchObject({
      locationStatus: "not_found",
      reason: "run_not_started",
    });

    // selector="active" reports no_active_run cleanly.
    const active = await invoke({ task: "#198", selector: "active" });
    expect(active.body.nativeLocation).toMatchObject({
      locationStatus: "not_found",
      reason: "no_active_run",
    });

    // lane="reviewer" selects run-2 (codex on SSH) and shortens displayPath with remote home.
    const revOnline = await invoke({ task: "#198", lane: "reviewer" });
    expect(revOnline.body.selection.selectedRunId).toBe("run-2");
    expect(revOnline.body.nativeLocation).toMatchObject({
      locationStatus: "verified_file",
      path: "/home/dev/.codex/sessions/2026/12/21/rollout-9999.jsonl",
      displayPath: "~/.codex/sessions/2026/12/21/rollout-9999.jsonl",
      verificationSource: "live_native_session_file",
    });

    // When SSH machine goes offline, no live probe runs and status falls back to unavailable(machine_offline) while preserving persisted metadata.
    online = false;
    const beforeOffline = probeCalls;
    const revOffline = await invoke({ task: "#198", lane: "reviewer" });
    expect(probeCalls).toBe(beforeOffline);
    expect(revOffline.body.executionMachine.online).toBe(false);
    expect(revOffline.body.nativeLocation).toMatchObject({
      locationStatus: "unavailable",
      reason: "machine_offline",
      path: "/home/dev/.codex/sessions/2026/12/21/rollout-9999.jsonl",
      displayPath: "~/.codex/sessions/2026/12/21/rollout-9999.jsonl",
      verificationSource: "persisted_from_live",
    });

    online = true;
    const beforeErrors = probeCalls;
    const invalid = await invoke({ task: "#198", run: "2", lane: "unknown" });
    expect(invalid).toMatchObject({
      isError: true,
      body: { locationStatus: "not_found", reason: "invalid_argument" },
    });
    const absent = await invoke({ task: "#198", run: "99" });
    expect(absent.body.nativeLocation.reason).toBe("run_not_found");
    expect(absent.body.otherRuns).toHaveLength(3);
    expect(JSON.stringify(absent.body.otherRuns)).not.toContain("sess-codex");
    authorized = false;
    const denied = await invoke({ task: "#198", run: "2" });
    expect(denied.isError).toBe(true);
    expect(denied.body.task).toEqual({ id: "task-198", number: 198 });
    expect(denied.body.nativeLocation.reason).toBe("outside_managed_projects");
    expect(denied.body).not.toHaveProperty("otherRuns");
    expect(probeCalls).toBe(beforeErrors);
    authorized = true;

    // An explicit index ignores the lane. An unsuccessful probe must not expose its diagnostic.
    deps.probeNativeFile = async () => ({
      kind: "failed",
      reason: SECRET_TRANSCRIPT,
    });
    const failed = await invoke({ task: "#198", run: "#2", lane: "executor" });
    expect(failed.body.selection.selectedRunId).toBe("run-2");
    expect(failed.body.nativeLocation).toMatchObject({
      reason: "live_probe_failed",
      verificationSource: "persisted_from_live",
      displayPath: "~/.codex/sessions/2026/12/21/rollout-9999.jsonl",
    });
    expect(JSON.stringify(failed)).not.toContain(SECRET_TRANSCRIPT);

    deps.probeNativeFile = async () => ({ kind: "unsupported" });
    const unsupported = await invoke({ task: "#198", run: "run-2" });
    expect(unsupported.body.nativeLocation).toMatchObject({
      reason: "runtime_version_no_file_locator",
      verificationSource: "none",
      path: null,
    });

    // Plan task reports plan_has_no_runs; unknown task reports task_not_found.
    const plan = await invoke({ task: "#200" });
    expect(plan.body.nativeLocation).toMatchObject({
      locationStatus: "not_found",
      reason: "plan_has_no_runs",
    });
    const unknown = await invoke({ task: "#999" });
    expect(unknown.body.nativeLocation).toMatchObject({
      locationStatus: "not_found",
      reason: "task_not_found",
    });
  });
});
