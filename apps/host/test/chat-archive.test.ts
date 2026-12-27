import { expectPresent } from "../../../test/expect-present";
import type { ConversationSummary } from "@yuki/client-contracts";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { Conversations } from "../src/conversations/store";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "@yuki/host-core/store";
import { section } from "./client";
import { projectRows } from "./project-rows";
import { CLAUDE, refused, registryOf, World } from "./world";

const day = 86_400_000;
const archive = (world: World, conversationId: string, archived = true) =>
  world.call("conversations", "update", { conversationId, archived });
const remove = (world: World, ...conversationIds: string[]) =>
  world.call("conversations", "deleteArchived", { conversationIds });
const retain = (world: World, deleteAfterDays: number | null) =>
  world.call("conversations", "setArchiveSettings", { deleteAfterDays });
const archived = (world: World) =>
  section<ConversationSummary[]>(
    world.client,
    "archivedConversations",
    "list",
  )?.map((row) => row.id);

it("hides selected archives in Yuki, keeps their data and opens a fresh project chat", async () => {
  const world = await World.start({ runtimes: registryOf(CLAUDE) });
  try {
    const { agent, conversation } = await world.chat();
    const { id, projectId } = conversation;
    const other = (await world.freeChat("Ben")).conversation.id;
    const restored = (await world.freeChat("Cara")).conversation.id;
    const { engine, attachments } = world.host.product;
    const owner = { kind: "conversation" as const, id };
    const bytes = Buffer.from("archived attachment");
    const file = await attachments.save(owner, { name: "note.txt", bytes });
    const { message, replies } = await world.send({
      conversationId: id,
      text: "Keep this message",
      attachments: [file.id],
    });
    await world.settled(id, expectPresent(replies[0]).id, "done");
    const sessionId = await world.session(id, agent.id);
    await world.follow("archivedConversations");
    for (const chat of [id, other, restored]) {
      await archive(world, chat);
    }
    await archive(world, restored, false);
    expect(archived(world)).toContain(id);
    expect(await remove(world, id, restored, id, "unknown")).toEqual({
      deleted: [id],
    });
    expect(archived(world)).toEqual([other]);
    expect(section(world.client, "conversations", "archiveCounts")).toEqual({
      chat: 1,
      group: 0,
    });
    expect(world.conversations().map((chat) => chat.id)).toEqual([restored]);
    expect(world.client.state().missing[`conversations.${id}`]).toBeTruthy();
    await refused(archive(world, id, false), "unknown_conversation");
    await refused(
      world.call("conversations", "history", { conversationId: id }),
      "unknown_conversation",
    );
    expect(await remove(world, id)).toEqual({ deleted: [] });
    const next = await world.workerChat(projectId, agent.id);
    expect(next.id).not.toBe(id);
    expect(next.lastSeq).toBe(0);
    // Project chats no longer enforce a single conversation per (project, agent): each open creates a fresh independent chat.
    const another = await world.workerChat(projectId, agent.id);
    expect(another.id).not.toBe(next.id);
    expect(another.lastSeq).toBe(0);
    expect(engine.timeline.get(message.id)).toEqual(message);
    const kept = await attachments.read(file.id);
    expect(kept?.attachment).toEqual(file);
    expect(await readFile(expectPresent(kept).path)).toEqual(bytes);
    expect(engine.conversations.participant(id, agent.id)?.sessionId).toBe(
      sessionId,
    );
    expect(world.host.product.sessions.require(sessionId).id).toBe(sessionId);
    expect(
      world.host.store.value(
        "SELECT count(*) FROM conversation WHERE id = ?",
        id,
      ),
    ).toBe(1);
  } finally {
    await world.stop();
  }
});

it("skips work in flight for manual and automatic cleanup, then hides idle chats together", async () => {
  let now = Date.UTC(2026, 11, 1);
  const world = await World.start({
    runtimes: registryOf(CLAUDE),
    now: () => now,
    timer: false,
  });
  try {
    const { conversation, agent } = await world.freeChat();
    const { id } = conversation;
    const { timeline } = world.host.product.engine;
    const prompt = timeline.append({
      conversationId: id,
      kind: "message",
      author: "user",
      text: "Review",
    });
    const reply = timeline.reply(id, agent.id, prompt);
    await world.follow("archivedConversations");
    await archive(world, id);
    now += 7 * day;
    await retain(world, 7);
    expect(await remove(world, id)).toEqual({ deleted: [] });
    expect(archived(world)).toEqual([id]);
    expect(timeline.get(reply.id)?.status).toBe("queued");
    timeline.finish(reply.id, { status: "done", text: "Reviewed" });
    const other = (await world.freeChat("Another")).conversation.id;
    await archive(world, other);
    await remove(world, id, other);
    expect(archived(world)).toEqual([]);
    expect(timeline.get(reply.id)?.text).toBe("Reviewed");
  } finally {
    await world.stop();
  }
});

it("starts old archives at upgrade, includes task-workspace free chats in retention, and excludes task execution chats", () => {
  const db = openDatabase(":memory:");
  try {
    const migrations = loadMigrations(
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    );
    applyMigrations(
      db,
      migrations.filter((one) => one.id < "0049"),
    );
    db.exec(
      "INSERT INTO machine (id, kind, name, created_at) VALUES ('m', 'primary', 'Here', 0)",
    );
    projectRows(db, {
      id: "p",
      machineId: "m",
      path: "/project",
      name: "Project",
    });
    db.exec(`
      INSERT INTO task (id, title, project_id, archived_at, created_at, updated_at) VALUES ('t', 'Keep', 'p', 123, 1, 1);
      INSERT INTO conversation (id, project_id, name, kind, archived, created_at, updated_at, task_id, workspace_task_id)
      VALUES ('old', 'p', 'Old', 'group', 1, 1, 1, NULL, NULL),
             ('run', 'p', 'Task', 'group', 1, 1, 1, 't', NULL),
             ('tmp', 'p', 'Temporary', 'group', 1, 1, 1, NULL, 't');
    `);
    applyMigrations(db, migrations);
    const store = new Store(db);
    const chats = new Conversations(store);
    const start = expectPresent(chats.require("old").archivedAt);
    const tmpStart = expectPresent(chats.require("tmp").archivedAt);
    expect(start).toBeGreaterThan(1);
    expect(tmpStart).toBeGreaterThan(1);
    expect(
      chats.deleteArchived({ through: Math.min(start, tmpStart) - 1 }),
    ).toEqual([]);
    // Task-workspace free chats participate in unified archive deletion; task execution chats never do.
    expect(chats.deleteArchived({ ids: ["tmp", "run"] })).toEqual(["tmp"]);
    expect(chats.deleteArchived({ through: start })).toEqual(["old"]);
    expect(chats.get("tmp")).toBeUndefined();
    expect(chats.require("run").taskId).toBe("t");
    expect(store.value("SELECT archived_at FROM task WHERE id = 't'")).toBe(
      123,
    );
  } finally {
    db.close();
  }
});

it("counts from the latest archive, survives restarts, and respects never and the exact cutoff", async () => {
  let now = Date.UTC(2026, 11, 1);
  const options = { runtimes: registryOf(CLAUDE), now: () => now };
  let world = await World.start(options);
  const restart = async () => {
    await world.halt();
    world = await World.start({ ...options, dataDir: world.dataDir });
    await world.follow("archivedConversations");
  };
  try {
    const { id } = (await world.freeChat()).conversation;
    const other = (await world.freeChat("Bob")).conversation.id;
    const policy = () =>
      section(world.client, "conversations", "archiveSettings");
    expect(policy()).toEqual({ deleteAfterDays: 7 });
    await archive(world, id);
    await archive(world, other);
    now += 6 * day;
    await archive(world, id);
    await world.call("conversations", "update", {
      conversationId: id,
      name: "Renamed",
    });
    await archive(world, other, false);
    await archive(world, other);
    now += day - 1;
    await restart();
    expect(archived(world)).toContain(id);
    now++;
    await restart();
    expect(archived(world)).toEqual([other]);
    await retain(world, null);
    now += 90 * day;
    await restart();
    expect(policy()).toEqual({ deleteAfterDays: null });
    expect(archived(world)).toEqual([other]);
    await expect(retain(world, -1)).rejects.toThrow();
    expect(policy()).toEqual({ deleteAfterDays: null });
    await retain(world, 30);
    expect(archived(world)).toEqual([]);
    expect(policy()).toEqual({ deleteAfterDays: 30 });
  } finally {
    await world.stop();
  }
});
