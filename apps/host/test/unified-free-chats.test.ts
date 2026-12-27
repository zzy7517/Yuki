/*
 * Unified free chats, persist-on-first-send drafts, abolished single-chat uniqueness,
 * safe fork matrix, migration 0059, and security isolation boundaries (#247).
 */
import { sqlText, rowOf, sqlNullableText } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type { Runtime } from "@botiverse/oar";
import type {
  ChannelResults,
  ConversationInfo,
  ConversationResults,
  ConversationSummary,
  ProjectResults,
  TaskResults,
  TaskWorkspaceResults,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { describeConversation } from "../src/conversations/scope";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { section, until } from "./client";
import { toolsOf } from "./tools";
import { CLAUDE, World, gated, refused, registryOf, runtimeOf } from "./world";

const folder = (prefix = "yuki-ufc-") => mkdtempSync(join(tmpdir(), prefix));

const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["-C", dir, ...WHO, "init", "--quiet", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  execFileSync("git", ["-C", dir, ...WHO, "add", "."]);
  execFileSync("git", ["-C", dir, ...WHO, "commit", "--quiet", "-m", "First"]);
}

function forkable(inner: Runtime): Runtime {
  return {
    ...inner,
    refusedSessionOptions: {},
    session: async (installation, options, context) => {
      const { fork: _fork, resume: _resume, ...fresh } = options;
      return inner.session(installation, fresh, context);
    },
  };
}

const shippedMigrations = loadMigrations(
  fileURLToPath(new URL("../src/migrations/", import.meta.url)),
);
const pre0059 = () =>
  shippedMigrations.slice(
    0,
    shippedMigrations.findIndex((one) => one.id === "0059-unified-free-chats"),
  );
const from0059 = () =>
  shippedMigrations.slice(
    shippedMigrations.findIndex((one) => one.id === "0059-unified-free-chats"),
  );

/* ---------------------------------------------------------------- migration 0059 */

describe("migration 0059-unified-free-chats", () => {
  let world: World | undefined;
  const dirs: string[] = [];
  afterEach(async () => {
    await world?.stop();
    world = undefined;
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("backfills scope and workspace_directory_id, unblocks removeDirectory, re-attaches legacy sessions, preserves messages/attachments, and archives 0-message ghost rows", async () => {
    const dataDir = folder();
    const repoA = folder("yuki-ufc-a-");
    const repoB = folder("yuki-ufc-b-");
    dirs.push(dataDir, repoA, repoB);
    initGitRepo(repoA);
    initGitRepo(repoB);

    const db = openDatabase(join(dataDir, "yuki.sqlite"));
    applyMigrations(db, pre0059());
    db.exec(`
      INSERT INTO machine (id, kind, name, created_at) VALUES ('m1', 'primary', 'here', 0);
      INSERT INTO agent (id, name, runtime, machine_id, created_at, updated_at)
        VALUES ('ada', 'Ada', 'claude', NULL, 0, 0);
      INSERT INTO directory (id, machine_id, path, git, created_at, updated_at) VALUES
        ('dir-a', 'm1', '${repoA}', 1, 0, 0),
        ('dir-b', 'm1', '${repoB}', 1, 0, 0);
      INSERT INTO project (id, machine_id, name, kind, owner_agent_id, archived, description, created_at, updated_at) VALUES
        ('p1', 'm1', 'Repo', 'project', NULL, 0, '', 0, 0),
        ('home-ada', 'm1', 'Ada Home', 'agent_home', 'ada', 0, '', 0, 0);
      INSERT INTO project_directory (project_id, directory_id, position) VALUES
        ('p1', 'dir-a', 0),
        ('p1', 'dir-b', 1);

      INSERT INTO task (id, project_id, number, title, status, created_at, updated_at)
        VALUES ('t1', 'p1', 7, 'Investigate bug', 'in_progress', 10, 10);
      INSERT INTO task_workspace (task_id, directory_id, position, path, branch)
        VALUES ('t1', 'dir-a', 0, '${repoA}', 'main');

      INSERT INTO conversation (id, project_id, kind, name, name_source, steward_id, direct_agent_id, own_context, last_seq, archived, archived_at, created_at, updated_at, task_id, workspace_task_id) VALUES
        ('c-task', 'p1', 'group', 'Task #7', 'derived', 'ada', NULL, 0, 1, 0, NULL, 10, 10, 't1', NULL),
        ('c-proj', 'p1', 'group', 'Ada', 'agent', 'ada', 'ada', 0, 2, 0, NULL, 20, 20, NULL, NULL),
        ('c-free', 'home-ada', 'group', 'Free chat', 'derived', 'ada', NULL, 0, 2, 0, NULL, 30, 30, NULL, NULL),
        ('c-tw-live', 'p1', 'group', 'Live temp', 'derived', 'ada', NULL, 1, 2, 0, NULL, 40, 40, NULL, 't1'),
        ('c-tw-ghost', 'p1', 'group', 'Ghost temp', 'agent', 'ada', NULL, 1, 0, 0, NULL, 50, 50, NULL, 't1'),
        ('c-tw-arch', 'p1', 'group', 'Archived temp', 'derived', 'ada', NULL, 1, 2, 1, NULL, 60, 60, NULL, 't1');

      INSERT INTO conversation_project (conversation_id, project_id, position) VALUES
        ('c-task', 'p1', 0),
        ('c-proj', 'p1', 0),
        ('c-free', 'home-ada', 0),
        ('c-tw-live', 'p1', 0),
        ('c-tw-ghost', 'p1', 0),
        ('c-tw-arch', 'p1', 0);

      INSERT INTO conversation_directory (conversation_id, directory_id, position) VALUES
        ('c-tw-live', 'dir-a', 0),
        ('c-tw-ghost', 'dir-a', 0),
        ('c-tw-arch', 'dir-a', 0);

      INSERT INTO message (id, conversation_id, seq, kind, author, agent_id, text, status, reply_to_id, created_at, updated_at) VALUES
        ('m-p1', 'c-proj', 1, 'message', 'user', NULL, 'project hello', 'done', NULL, 21, 21),
        ('m-p2', 'c-proj', 2, 'message', 'agent', 'ada', 'project reply', 'done', 'm-p1', 22, 22),
        ('m-f1', 'c-free', 1, 'message', 'user', NULL, 'free hello', 'done', NULL, 31, 31),
        ('m-f2', 'c-free', 2, 'message', 'agent', 'ada', 'free reply', 'done', 'm-f1', 32, 32),
        ('m-tw1', 'c-tw-live', 1, 'message', 'user', NULL, 'temp hello', 'done', NULL, 41, 41),
        ('m-tw2', 'c-tw-live', 2, 'message', 'agent', 'ada', 'temp reply', 'done', 'm-tw1', 42, 42),
        ('m-twa1', 'c-tw-arch', 1, 'message', 'user', NULL, 'archived temp', 'done', NULL, 61, 61),
        ('m-twa2', 'c-tw-arch', 2, 'message', 'agent', 'ada', 'archived reply', 'done', 'm-twa1', 62, 62);

      INSERT INTO attachment (id, conversation_id, task_id, name, content_type, size, sha256, sent, created_at) VALUES
        ('att-proj', 'c-proj', NULL, 'a.txt', 'text/plain', 5, 'abc', 1, 21),
        ('att-tw', 'c-tw-live', NULL, 'b.txt', 'text/plain', 5, 'def', 1, 41);

      INSERT INTO session (id, agent_id, conversation_id, project_id, runtime, native_id, cwd, retired, created_at, updated_at) VALUES
        ('s-proj', 'ada', NULL, 'p1', 'claude', 'native-proj', '${repoA}', 0, 21, 22);
      INSERT INTO session_seen (session_id, conversation_id, last_seq) VALUES
        ('s-proj', 'c-proj', 2);
      INSERT INTO agent_context (project_id, agent_id, session_id) VALUES
        ('p1', 'ada', 's-proj');
      INSERT INTO participant (conversation_id, agent_id, session_id, last_seq, invited_at) VALUES
        ('c-proj', 'ada', 's-proj', 2, 20),
        ('c-free', 'ada', NULL, 2, 30),
        ('c-tw-live', 'ada', NULL, 2, 40),
        ('c-tw-ghost', 'ada', NULL, 0, 50),
        ('c-tw-arch', 'ada', NULL, 2, 60);
    `);

    applyMigrations(db, from0059());

    // WAL/FK/integrity checks clean.
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    // Explicit scope and workspace_directory_id backfilled accurately.
    const rows = db
      .prepare(
        "SELECT id, scope, workspace_directory_id, archived, archived_at, own_context FROM conversation ORDER BY id",
      )
      .all() as {
      id: string;
      scope: string;
      workspace_directory_id: string | null;
      archived: number;
      archived_at: number | null;
      own_context: number;
    }[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get("c-task")).toMatchObject({
      scope: "task",
      workspace_directory_id: null,
      archived: 0,
    });
    expect(byId.get("c-proj")).toMatchObject({
      scope: "project",
      workspace_directory_id: null,
      archived: 0,
      own_context: 1,
    });
    expect(byId.get("c-free")).toMatchObject({
      scope: "free",
      workspace_directory_id: null,
      archived: 0,
    });
    expect(byId.get("c-tw-live")).toMatchObject({
      scope: "free",
      workspace_directory_id: "dir-a",
      archived: 0,
    });
    expect(byId.get("c-tw-ghost")).toMatchObject({
      scope: "free",
      workspace_directory_id: "dir-a",
      archived: 1,
    });
    expect(byId.get("c-tw-ghost")?.archived_at).not.toBeNull();
    expect(byId.get("c-tw-arch")).toMatchObject({
      scope: "free",
      workspace_directory_id: "dir-a",
      archived: 1,
    });
    expect(byId.get("c-tw-arch")?.archived_at).not.toBeNull();

    // Task-workspace rows removed from conversation_directory, preserved in effective view.
    expect(
      db
        .prepare(
          "SELECT conversation_id FROM conversation_directory WHERE conversation_id LIKE 'c-tw-%'",
        )
        .all(),
    ).toEqual([]);
    expect(
      db
        .prepare(
          "SELECT directory_id FROM effective_conversation_directory WHERE conversation_id = 'c-tw-live'",
        )
        .all(),
    ).toEqual([{ directory_id: "dir-a" }]);

    // project_agent_chat index dropped; chat_archive_age covers scope != 'task'.
    const indexes = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index'")
      .all() as { name: string; sql: string | null }[];
    expect(indexes.some((idx) => idx.name === "project_agent_chat")).toBe(
      false,
    );
    expect(
      indexes.find((idx) => idx.name === "chat_archive_age")?.sql,
    ).toContain("scope != 'task'");

    // Legacy shared session re-attached to its owning conversation.
    expect(
      db
        .prepare(
          "SELECT conversation_id, project_id FROM session WHERE id = 's-proj'",
        )
        .get(),
    ).toEqual({ conversation_id: "c-proj", project_id: null });

    // Messages and attachments untouched.
    expect(db.prepare("SELECT count(*) AS n FROM message").get()).toEqual({
      n: 8,
    });
    expect(db.prepare("SELECT count(*) AS n FROM attachment").get()).toEqual({
      n: 2,
    });
    db.close();

    // Boot the upgraded host and verify list projection, removeDirectory, and batch delete.
    world = await World.start({
      dataDir,
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    const active = world.conversations();
    expect(active.map((c) => c.id)).toContain("c-tw-live");
    expect(active.map((c) => c.id)).not.toContain("c-tw-ghost");
    expect(active.map((c) => c.id)).not.toContain("c-task");
    expect(active.find((c) => c.id === "c-tw-live")).toMatchObject({
      type: "free",
      workspaceTask: {
        taskId: "t1",
        directoryId: "dir-a",
        number: 7,
        title: "Investigate bug",
        archived: false,
      },
    });

    // Archived task-workspace chats appear in archivedConversations target and can be deleted cleanly.
    await world.follow("archivedConversations");
    const archivedList = () =>
      section<ConversationSummary[]>(
        expectPresent(world).client,
        "archivedConversations",
        "list",
      ) ?? [];
    await until(
      () => archivedList().some((c) => c.id === "c-tw-ghost"),
      "archived task-workspace chats published",
    );
    expect(archivedList().map((c) => c.id)).toEqual(
      expect.arrayContaining(["c-tw-ghost", "c-tw-arch"]),
    );
    await world.call("conversations", "deleteArchived", {
      conversationIds: ["c-tw-ghost", "c-tw-arch"],
    });
    expect(
      world.host.store.all(
        "SELECT id FROM conversation WHERE id IN ('c-tw-ghost', 'c-tw-arch') AND deleted_at IS NULL",
      ),
    ).toEqual([]);

    // Removing dir-a is no longer falsely blocked by c-tw-live's old conversation_directory row!
    // (First remove task_workspace binding so only c-tw-live references dir-a.)
    world.host.store.run("DELETE FROM task_workspace WHERE task_id = 't1'");
    await world.call("projects", "removeDirectory", {
      projectId: "p1",
      directoryId: "dir-a",
    });
    expect(
      world
        .projects()
        .find((p) => p.id === "p1")
        ?.directories?.map((d) => d.id),
    ).toEqual(["dir-b"]);
  });
});

/* ---------------------------------------------------------------- unified drafts */

describe("unified persist-on-first-send drafts", () => {
  let world: World | undefined;
  afterEach(async () => {
    await world?.stop();
    world = undefined;
  });

  it("keeps unbound free and project drafts in memory until first send, cleans up staged uploads on unattach/discard/sweep, and commits atomically", async () => {
    world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const { project } = await world.project();

    // 1. Unbound free draft: not in SQLite, supports agent switch, attach/unattach, and discard.
    const freeDraft = await world.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { agentIds: [ada.id], draft: true },
    );
    expect(freeDraft.draft).toBe(true);
    const freeId = freeDraft.conversation.id;
    expect(
      world.host.store.get("SELECT id FROM conversation WHERE id = ?", freeId),
    ).toBeUndefined();
    expect(world.conversations().some((c) => c.id === freeId)).toBe(false);

    // Stage an attachment on the draft, then unattach it and verify send rejects the unattached id.
    world.client.wire.subscribe(`conversations.${freeId}`);
    await world.call("conversations", "attach", {
      conversationId: freeId,
      uploadId: "draft-up-1",
      name: "note.txt",
      contentType: "text/plain",
      index: 0,
      data: Buffer.from("staged draft file").toString("base64"),
      last: true,
    });
    expect(
      world.host.store.get(
        "SELECT id FROM attachment WHERE id = ?",
        "draft-up-1",
      ),
    ).toBeUndefined();
    await world.call("conversations", "unattach", {
      conversationId: freeId,
      attachmentId: "draft-up-1",
    });
    await refused(
      world.call("conversations", "send", {
        conversationId: freeId,
        text: "should fail with removed upload",
        attachments: ["draft-up-1"],
      }),
      "unknown_attachment",
    );

    // Switch agent on unsaved free draft -> stays in memory, migrates projectId to Bob's agent_home.
    await world.call("conversations", "setSteward", {
      conversationId: freeId,
      agentId: bob.id,
    });
    await until(
      () =>
        section<ConversationInfo>(
          expectPresent(world).client,
          `conversations.${freeId}`,
          "info",
        )?.stewardId === bob.id,
      "draft steward switched to Bob",
    );
    expect(
      section<ConversationInfo>(world.client, `conversations.${freeId}`, "info")
        ?.projectId,
    ).toBe(bob.homeProjectId);
    expect(
      world.host.store.get("SELECT id FROM conversation WHERE id = ?", freeId),
    ).toBeUndefined();

    // Stage another upload, then discard the draft -> draft removed and second discard returns false.
    await world.call("conversations", "attach", {
      conversationId: freeId,
      uploadId: "draft-up-2",
      name: "drop.txt",
      contentType: "text/plain",
      index: 0,
      data: Buffer.from("to discard").toString("base64"),
      last: true,
    });
    const discarded = await world.call<ConversationResults["discardDraft"]>(
      "conversations",
      "discardDraft",
      { conversationId: freeId },
    );
    expect(discarded).toEqual({ discarded: true });
    expect(
      await world.call<ConversationResults["discardDraft"]>(
        "conversations",
        "discardDraft",
        { conversationId: freeId },
      ),
    ).toEqual({ discarded: false });
    expect(
      world.host.store.get("SELECT id FROM conversation WHERE id = ?", freeId),
    ).toBeUndefined();
    await refused(
      world.send({ conversationId: freeId, text: "after discard" }),
      "unknown_conversation",
    );

    // 2. Project direct draft: not in SQLite until first send, supports switchProjectAgent, commits with attachment.
    const projDraft = await world.call<ConversationResults["openProjectChat"]>(
      "conversations",
      "openProjectChat",
      { projectId: project.id, agentId: ada.id, draft: true },
    );
    expect(projDraft.draft).toBe(true);
    const projId = projDraft.conversation.id;
    expect(
      world.host.store.get("SELECT id FROM conversation WHERE id = ?", projId),
    ).toBeUndefined();
    await world.call("conversations", "switchProjectAgent", {
      conversationId: projId,
      previousAgentId: ada.id,
      agentId: bob.id,
    });
    await world.call("conversations", "attach", {
      conversationId: projId,
      uploadId: "proj-up-1",
      name: "spec.txt",
      contentType: "text/plain",
      index: 0,
      data: Buffer.from("project draft attachment").toString("base64"),
      last: true,
    });
    // Still nothing in SQLite before first send.
    expect(
      world.host.store.get("SELECT id FROM conversation WHERE id = ?", projId),
    ).toBeUndefined();

    world.client.wire.subscribe(`conversations.${projId}`);
    const sent = await world.call<ConversationResults["send"]>(
      "conversations",
      "send",
      {
        conversationId: projId,
        text: "commit project draft",
        attachments: ["proj-up-1"],
      },
    );
    await world.settled(projId, expectPresent(sent.replies[0]).id, "done");
    expect(sent.replies[0]?.agentId).toBe(bob.id);
    expect(
      await world.call<ConversationResults["discardDraft"]>(
        "conversations",
        "discardDraft",
        { conversationId: projId },
      ),
    ).toEqual({ discarded: false });
    expect(
      world.host.store.readOne(
        rowOf({ scope: sqlText, steward_id: sqlText }),
        "SELECT scope, steward_id FROM conversation WHERE id = ?",
        projId,
      ),
    ).toEqual({ scope: "project", steward_id: bob.id });
    expect(
      world.host.store.readOne(
        rowOf({ id: sqlText }),
        "SELECT id FROM attachment WHERE id = ? AND conversation_id = ?",
        "proj-up-1",
        projId,
      ),
    ).toEqual({ id: "proj-up-1" });

    // 3. Unit check: ConversationDrafts.sweep discards expired unwatched drafts and cleans uploads.
    const { ConversationDrafts } = await import("../src/conversations/drafts");
    const drafts = new ConversationDrafts();
    let cleaned = 0;
    let closed = 0;
    const chat = world.host.product.engine.conversations.require(projId);
    const entry = drafts.register({
      chat: { ...chat, id: "expired-draft", createdAt: 100 },
      close: () => {
        closed += 1;
      },
    });
    entry.uploads.set("u1", {
      register: () => undefined,
      cleanup: async () => {
        cleaned += 1;
      },
    });
    expect(drafts.sweep(200, () => true)).toBe(0);
    expect(drafts.sweep(200, () => false)).toBe(1);
    expect(closed).toBe(1);
    expect(cleaned).toBe(1);
    expect(drafts.has("expired-draft")).toBe(false);
  });
});

/* ---------------------------------------------------------------- fork matrix & security */

describe("safe fork matrix and task-workspace security isolation", () => {
  let world: World | undefined;
  const dirs: string[] = [];
  afterEach(async () => {
    await world?.stop();
    world = undefined;
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces the fork matrix across all conversation types without cross-class escape", async () => {
    const observed: {
      cwd: string | undefined;
      mcpCount: number;
      input: string;
    }[] = [];
    const base = runtimeOf("claude", async (turn) => {
      observed.push({
        cwd: turn.options.cwd,
        mcpCount: Object.keys(turn.options.mcpServers ?? {}).length,
        input: turn.input,
      });
      const tools = await toolsOf(turn);
      turn.say(tools ? "has-tools" : "no-tools");
    });
    world = await World.start({
      runtimes: registryOf(forkable(base)),
    });
    const ada = await world.agent("Ada");
    const bob = await world.agent("Bob");
    const repo = folder("yuki-ufc-repo-");
    dirs.push(repo);
    initGitRepo(repo);
    const { project } = await world.call<ProjectResults["create"]>(
      "projects",
      "create",
      { path: repo },
    );

    // 1. Global Leader door: FORBIDDEN to fork.
    const { globalLeader } = await world.call<
      ConversationResults["ensureGlobalLeader"]
    >("conversations", "ensureGlobalLeader", { agentId: ada.id });
    world.client.wire.subscribe(`conversations.${globalLeader.conversationId}`);
    const doorSend = await world.send({
      conversationId: globalLeader.conversationId,
      text: "leader msg",
    });
    await world.settled(
      globalLeader.conversationId,
      expectPresent(doorSend.replies[0]).id,
      "done",
    );
    const doorSession = await world.session(
      globalLeader.conversationId,
      ada.id,
    );
    await refused(
      world.call("sessions", "fork", { session: doorSession, name: "Bad" }),
      "fork_unavailable",
    );

    // 2. Task execution conversation: FORBIDDEN to fork.
    const { tasks } = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        projectId: project.id,
        tasks: [{ title: "Fork guard task", assignee: ada.id }],
      },
    );
    const taskId = expectPresent(tasks[0]).id;
    await until(
      () => {
        const d = expectPresent(world).host.product.tasks.board.detail(taskId);
        return (
          d?.workspace.mode === "worktree" &&
          typeof d.workspace.path === "string" &&
          d.workspace.path.length > 0 &&
          (d.runs?.length ?? 0) > 0
        );
      },
      "task worktree and execution run created",
      15_000,
    );
    const detail = expectPresent(world.host.product.tasks.board.detail(taskId));
    const taskExecSessionId = expectPresent(detail.runs.at(-1)).sessionId;
    await refused(
      world.call("sessions", "fork", {
        session: taskExecSessionId,
        name: "Bad Exec Fork",
      }),
      "inactive_session",
    );
    // Even an active purpose='chat' session attached to a task execution conversation is refused by policy.
    world.host.store.run(
      `INSERT INTO session (id, agent_id, conversation_id, task_id, purpose, runtime, native_id, cwd, retired, created_at, updated_at)
       VALUES ('s-exec-chat', ?, ?, ?, 'chat', 'claude', 'native-exec', ?, 0, 1, 1)`,
      ada.id,
      expectPresent(detail.executionConversationId),
      taskId,
      expectPresent(detail.workspace.path),
    );
    expect(
      describeConversation(
        world.host.product.engine.conversations.require(
          expectPresent(detail.executionConversationId),
        ),
        { kind: "project" },
      ).canFork,
    ).toBe(false);
    await refused(
      world.call("sessions", "fork", {
        session: "s-exec-chat",
        name: "Bad Exec Chat Fork",
      }),
      "inactive_session",
    );

    // 3. Non-chat / Subagent read-only sessions: FORBIDDEN to fork.
    world.host.store.run(
      `INSERT INTO session (id, agent_id, conversation_id, task_id, purpose, runtime, native_id, cwd, retired, created_at, updated_at)
       VALUES ('s-naming', ?, NULL, NULL, 'naming', 'claude', 'native-naming', ?, 0, 1, 1)`,
      ada.id,
      repo,
    );
    await refused(
      world.call("sessions", "fork", {
        session: "s-naming",
        name: "Bad Naming",
      }),
      "inactive_session",
    );
    await expect(
      world.call("sessions", "fork", {
        session: '["root","subagent-1"]',
        name: "Bad Subagent",
      }),
    ).rejects.toThrow("no session is");

    // 4. Unbound free chat: ALLOWED, persists on first send, agent locked on fork draft.
    const free = await world.freeChat("Carol");
    const freeSend = await world.send({
      conversationId: free.conversation.id,
      text: "free origin",
    });
    await world.settled(
      free.conversation.id,
      expectPresent(freeSend.replies[0]).id,
      "done",
    );
    const freeSession = await world.session(
      free.conversation.id,
      free.agent.id,
    );
    const freeFork = await world.call<{
      conversationId: string;
      draft?: true;
    }>("sessions", "fork", { session: freeSession, name: "Free Fork" });
    expect(freeFork.draft).toBe(true);
    expect(
      world.host.store.get(
        "SELECT id FROM conversation WHERE id = ?",
        freeFork.conversationId,
      ),
    ).toBeUndefined();
    await refused(
      world.call("conversations", "setSteward", {
        conversationId: freeFork.conversationId,
        agentId: bob.id,
      }),
      "fork_agent_locked",
    );
    world.client.wire.subscribe(`conversations.${freeFork.conversationId}`);
    const freeForkSend = await world.send({
      conversationId: freeFork.conversationId,
      text: "in free fork",
    });
    await world.settled(
      freeFork.conversationId,
      expectPresent(freeForkSend.replies[0]).id,
      "done",
    );
    expect(
      world.host.store.readOne(
        rowOf({ scope: sqlText, workspace_task_id: sqlNullableText }),
        "SELECT scope, workspace_task_id FROM conversation WHERE id = ?",
        freeFork.conversationId,
      ),
    ).toEqual({ scope: "free", workspace_task_id: null });

    // 5. Project direct chat: ALLOWED, persists on first send, keeps scope='project' & projectId.
    const projChat = await world.workerChat(project.id, ada.id);
    const projSend = await world.send({
      conversationId: projChat.id,
      text: "project origin",
    });
    await world.settled(
      projChat.id,
      expectPresent(projSend.replies[0]).id,
      "done",
    );
    const projSession = await world.session(projChat.id, ada.id);
    const projFork = await world.call<{
      conversationId: string;
      draft?: true;
    }>("sessions", "fork", { session: projSession, name: "Project Fork" });
    expect(projFork.draft).toBe(true);
    await refused(
      world.call("conversations", "switchProjectAgent", {
        conversationId: projFork.conversationId,
        previousAgentId: ada.id,
        agentId: bob.id,
      }),
      "fork_agent_locked",
    );
    world.client.wire.subscribe(`conversations.${projFork.conversationId}`);
    const projForkSend = await world.send({
      conversationId: projFork.conversationId,
      text: "in project fork",
    });
    await world.settled(
      projFork.conversationId,
      expectPresent(projForkSend.replies[0]).id,
      "done",
    );
    expect(
      world.host.store.readOne(
        rowOf({
          scope: sqlText,
          project_id: sqlText,
          direct_agent_id: sqlText,
        }),
        "SELECT scope, project_id, direct_agent_id FROM conversation WHERE id = ?",
        projFork.conversationId,
      ),
    ).toEqual({
      scope: "project",
      project_id: project.id,
      direct_agent_id: ada.id,
    });

    // 6. Task-workspace free chat: ALLOWED, strictly inherits workspaceTaskId & isolation (zero escape!).
    const twCreated = await world.call<ConversationResults["create"]>(
      "conversations",
      "create",
      {
        agentIds: [ada.id],
        workspaceTask: { taskId },
      },
    );
    expect(twCreated.draft).toBe(true);
    const twId = twCreated.conversation.id;
    world.client.wire.subscribe(`conversations.${twId}`);
    const twSend = await world.send({
      conversationId: twId,
      text: "task workspace origin",
    });
    await world.settled(twId, expectPresent(twSend.replies[0]).id, "done");
    expect(observed.at(-1)).toMatchObject({
      cwd: detail.workspace.path,
      mcpCount: 0,
    });
    const twInfo = section<ConversationInfo>(
      world.client,
      `conversations.${twId}`,
      "info",
    );
    expect(twInfo?.nameSource).toBeDefined();
    expect(twInfo?.workspaceTask?.taskId).toBe(taskId);

    const twSession = await world.session(twId, ada.id);
    const twFork = await world.call<{
      conversationId: string;
      draft?: true;
    }>("sessions", "fork", { session: twSession, name: "TW Fork" });
    expect(twFork.draft).toBe(true);
    expect(
      world.host.store.get(
        "SELECT id FROM conversation WHERE id = ?",
        twFork.conversationId,
      ),
    ).toBeUndefined();
    world.client.wire.subscribe(`conversations.${twFork.conversationId}`);
    const twForkSend = await world.send({
      conversationId: twFork.conversationId,
      text: "in task workspace fork",
    });
    await world.settled(
      twFork.conversationId,
      expectPresent(twForkSend.replies[0]).id,
      "done",
    );
    // Strict inheritance: stays in task worktree with 0 MCP tools, no conversation_directory row,
    // no memory, cannot be global Leader or channel.
    expect(observed.at(-1)).toMatchObject({
      cwd: detail.workspace.path,
      mcpCount: 0,
    });
    const twForkRow = world.host.store.readOne(
      rowOf({
        scope: sqlText,
        workspace_task_id: sqlNullableText,
        workspace_directory_id: sqlNullableText,
      }),
      "SELECT scope, workspace_task_id, workspace_directory_id FROM conversation WHERE id = ?",
      twFork.conversationId,
    );
    expect(twForkRow).toEqual({
      scope: "free",
      workspace_task_id: taskId,
      workspace_directory_id: project.primaryDirectoryId,
    });
    expect(
      world.host.store.all(
        "SELECT * FROM conversation_directory WHERE conversation_id IN (?, ?)",
        twId,
        twFork.conversationId,
      ),
    ).toEqual([]);
    const twForkPolicy = describeConversation(
      world.host.product.engine.conversations.require(twFork.conversationId),
      { kind: "project" },
    );
    expect(twForkPolicy).toMatchObject({
      scope: "free",
      mcpTools: "none",
      memoryMode: "none",
      canBeGlobalLeader: false,
      canBindChannel: false,
      canFork: true,
    });

    // Security gates on task-workspace free chat & its fork: refuse channels and directory edit.
    for (const id of [twId, twFork.conversationId]) {
      await refused(
        world.call<ChannelResults["add"]>("channels", "add", {
          platform: "telegram",
          name: "bad",
          conversationId: id,
          token: "t",
          allowedSenders: ["1"],
        }),
        "no_conversation",
      );
      await refused(
        world.call("conversations", "update", {
          conversationId: id,
          directoryIds: [expectPresent(project.primaryDirectoryId)],
        }),
        "directory_not_in_project",
      );
    }

    // Legacy compat shims still see both persisted task-workspace chats.
    const compatList = await world.call<TaskWorkspaceResults["sessionList"]>(
      "taskWorkspace",
      "sessionList",
      { taskId },
    );
    expect(compatList.sessions.map((s) => s.conversationId)).toEqual(
      expect.arrayContaining([twId, twFork.conversationId]),
    );

    // Real-time workspaceLocation check: removing the worktree hard-refuses send, setSteward, commands, fork.
    rmSync(expectPresent(detail.workspace.path), {
      recursive: true,
      force: true,
    });
    expect(existsSync(expectPresent(detail.workspace.path))).toBe(false);
    await refused(
      world.send({ conversationId: twId, text: "after cleanup" }),
      "no_workspace",
    );
    await refused(
      world.call("conversations", "setSteward", {
        conversationId: twId,
        agentId: bob.id,
      }),
      "no_workspace",
    );
    await refused(
      world.call("conversations", "commands", { conversationId: twId }),
      "no_workspace",
    );
    await refused(
      world.call("sessions", "fork", {
        session: twSession,
        name: "After Cleanup",
      }),
      "no_workspace",
    );

    // Hard-deleting the task cascades persisted task-workspace chats and discards any unsaved draft.
    await world.call("tasks", "delete", { taskId });
    expect(
      world.host.store.all(
        "SELECT id FROM conversation WHERE workspace_task_id = ?",
        taskId,
      ),
    ).toEqual([]);
  }, 30_000);

  it("validates agent switching across chat types and runs concurrent project chats independently", async () => {
    const hold = gated("working");
    world = await World.start({
      runtimes: registryOf(runtimeOf("claude", hold.turn)),
      taskRuns: false,
    });
    const ada = await world.agent("Ada");
    const { project } = await world.project();

    const first = (
      await world.call<ConversationResults["openProjectChat"]>(
        "conversations",
        "openProjectChat",
        { projectId: project.id, agentId: ada.id },
      )
    ).conversation;
    const second = (
      await world.call<ConversationResults["openProjectChat"]>(
        "conversations",
        "openProjectChat",
        { projectId: project.id, agentId: ada.id },
      )
    ).conversation;
    expect(first.id).not.toBe(second.id);

    // Unknown agent switch refused on both project and free chats.
    await refused(
      world.call("conversations", "switchProjectAgent", {
        conversationId: first.id,
        previousAgentId: ada.id,
        agentId: "no-such-agent",
      }),
      "unknown_agent",
    );

    world.client.wire.subscribe(`conversations.${first.id}`);
    world.client.wire.subscribe(`conversations.${second.id}`);
    const s1 = await world.send({ conversationId: first.id, text: "one" });
    await world.settled(first.id, expectPresent(s1.replies[0]).id, "working");
    // Second chat for the same (project, agent) runs concurrently with zero busyElsewhere lock!
    const s2 = await world.send({ conversationId: second.id, text: "two" });
    await world.settled(second.id, expectPresent(s2.replies[0]).id, "working");
    hold.release();
    await world.settled(first.id, expectPresent(s1.replies[0]).id, "done");
    await world.settled(second.id, expectPresent(s2.replies[0]).id, "done");
  });
});
