import { sqlText, sqlNullableText, rowOf } from "@yuki/host-core/store";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { TaskResults } from "@yuki/client-contracts";
import { World, registryOf, runtimeOf, until } from "./world";

describe("durable conversation steers", () => {
  it.each([
    "chat",
    "task",
    "unacknowledged",
    "accepted",
    "rejected",
    "joined",
    "legacy",
    "malformed",
    "other-reply",
  ])("recovers a steer across a crash (%s)", async (kind) => {
    const finish = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const preparing = kind === "chat" || kind === "task";
    let atBoundary = false;
    let active = false;
    const src = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          active = true;
          turn.say("working");
          await finish.promise;
        }),
      ),
    });
    const dataDir = mkdtempSync(join(tmpdir(), "yuki-steer-recovery-"));
    let restored: World | undefined = undefined;
    let pending: ReturnType<World["send"]> | undefined = undefined;
    try {
      let conversationId = "";
      if (kind === "task") {
        const { project } = await src.project();
        const worker = await src.agent("Worker");
        const { tasks } = await src.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            tasks: [{ title: "Start", assignee: worker.id }],
          },
        );
        const created = tasks[0];
        if (created === undefined) {
          throw new Error("Missing task");
        }
        const id = src.host.product.tasks.board.detail(
          created.id,
        )?.executionConversationId;
        if (id === undefined) {
          throw new Error("Missing task chat");
        }
        conversationId = id;
      } else {
        const { conversation } = await src.chat();
        conversationId = conversation.id;
        await src.send({ conversationId, text: "Start" });
      }
      await until(() => active, "the first turn to start");
      const { engine, attachments } = src.host.product;
      if (preparing) {
        await src.call("conversations", "attach", {
          conversationId,
          uploadId: "waiting-file",
          name: "context-note.txt",
          contentType: "text/plain",
          index: 0,
          last: true,
          data: Buffer.from("Pending file").toString("base64"),
        });
      }
      const original = attachments.tell.bind(attachments);
      const prepared = vi
        .spyOn(attachments, "tell")
        .mockImplementationOnce(async (...args) => {
          if (preparing) {
            await release.promise;
          }
          return original(...args);
        });
      const submit = src.host.product.sessions.steer.bind(
        src.host.product.sessions,
      );
      const steer = vi
        .spyOn(src.host.product.sessions, "steer")
        .mockImplementationOnce(async (...args) => {
          if (kind === "accepted") {
            await submit(...args);
          }
          if (kind === "rejected") {
            args[4]?.receipt("test-rejected", "rejected");
          }
          atBoundary = true;
          await release.promise;
          return kind !== "rejected";
        });
      const input = {
        conversationId,
        text: "Unique steering instruction",
        clientId: "follow-up",
        ...(preparing ? { attachments: ["waiting-file"] } : {}),
      };
      pending = src.send(input);
      await until(
        () => (preparing ? prepared.mock.calls.length === 1 : atBoundary),
        "steer in flight",
      );
      expect(steer).toHaveBeenCalledTimes(preparing ? 0 : 1);
      const intent = src.host.store.readOne(
        rowOf({
          agent_id: sqlText,
          reply_id: sqlText,
          input_id: sqlNullableText,
          outcome: sqlNullableText,
        }),
        "SELECT agent_id,reply_id,input_id,outcome FROM steer_intent WHERE message_id=?",
        input.clientId,
      );
      if (!intent) {
        throw new Error("Missing pending steer");
      }
      if (kind === "accepted") {
        expect(intent.input_id).toMatch(/^[0-9a-f-]{36}$/u);
        expect(intent.outcome).toBe("accepted");
      }
      if (
        kind === "joined" ||
        kind === "legacy" ||
        kind === "malformed" ||
        kind === "other-reply"
      ) {
        const row = engine.timeline.get(input.clientId);
        if (!row) {
          throw new Error("Missing user message");
        }
        engine.timeline.setData(row.id, {
          ...row.data,
          joined: [intent.agent_id],
          ...(kind === "legacy"
            ? {}
            : {
                joinedReplies: {
                  [intent.agent_id]:
                    kind === "malformed"
                      ? null
                      : kind === "other-reply"
                        ? "some-other-turn"
                        : intent.reply_id,
                },
              }),
        });
      }
      // Take a consistent snapshot without draining the original engine's callbacks.
      src.host.store.db
        .prepare("VACUUM INTO ?")
        .run(join(dataDir, "yuki.sqlite"));
      if (preparing) {
        cpSync(join(src.dataDir, "attachments"), join(dataDir, "attachments"), {
          recursive: true,
        });
      }
      const prompts: string[] = [];
      restored = await World.start({
        dataDir,
        runtimes: registryOf(
          runtimeOf("claude", async (turn) => {
            prompts.push(turn.input);
            turn.say("recovered");
          }),
        ),
      });
      const retried = await restored.send(input);
      expect(
        restored.host.store.value("SELECT COUNT(*) FROM steer_intent"),
      ).toBe(0);
      if (kind === "malformed" || kind === "other-reply") {
        // The historical recipient list alone must not override an explicit entry.
        expect(retried.replies).toMatchObject([
          { status: "failed", data: { code: "delivery_unknown" } },
        ]);
        expect(prompts).toEqual([]);
        return;
      }
      if (kind === "accepted" || kind === "joined" || kind === "legacy") {
        expect(retried.joined).toEqual([intent.agent_id]);
        expect(retried.message.data.joinedReplies).toEqual({
          [intent.agent_id]: intent.reply_id,
        });
        expect(retried.replies).toEqual([]);
        // A confirmed steer can safely resume a crashed native turn, with only "continue".
        expect(prompts.filter((text) => text !== "continue")).toEqual([]);
        return;
      }
      expect(retried.joined).toEqual([]);
      expect(retried.message.data.joinedReplies).toBeUndefined();
      if (kind === "unacknowledged") {
        expect(retried.replies).toMatchObject([
          { status: "failed", data: { code: "delivery_unknown" } },
        ]);
        expect(prompts).toEqual([]);
        await restored.send({
          conversationId,
          text: "Independent follow-up",
        });
        await until(() => prompts.length > 0, "new turn");
        expect(prompts[0]).not.toContain(input.text);
      } else {
        await until(
          () => prompts.some((text) => text.includes(input.text)),
          "undelivered input to reach a new turn",
        );
        if (preparing) {
          expect(retried.message.data.attachments).toHaveLength(1);
          expect(prompts.find((text) => text.includes(input.text))).toContain(
            "context-note.txt",
          );
        }
        await restored.send(input);
        expect(
          prompts.filter((text) => text.includes(input.text)),
        ).toHaveLength(1);
      }
    } finally {
      release.resolve();
      finish.resolve();
      await pending?.catch(() => {});
      vi.restoreAllMocks();
      await restored?.stop();
      rmSync(dataDir, { recursive: true, force: true });
      await src.stop();
    }
  });
});

it("ignores a late acceptance after stop withdrew the attempt", async () => {
  const release = Promise.withResolvers<void>();
  let active = false;
  const world = await World.start({
    runtimes: registryOf(
      runtimeOf("claude", async (turn) => {
        active = true;
        await new Promise<void>((resolve) => {
          turn.signal.addEventListener(
            "abort",
            () => {
              resolve();
            },
            {
              once: true,
            },
          );
        });
      }),
    ),
  });
  try {
    const { conversation } = await world.chat();
    const conversationId = conversation.id;
    await world.send({ conversationId, text: "Start" });
    await until(() => active, "running turn");
    const gate = vi
      .spyOn(world.host.product.sessions, "steer")
      .mockImplementationOnce(async (...args) => {
        await release.promise;
        args[4]?.receipt("late-accepted", "accepted");
        return true;
      });
    const pending = world.send({
      conversationId,
      text: "Withdrawn",
      clientId: "withdrawn",
    });
    await until(() => gate.mock.calls.length === 1, "in-flight steer");
    const stopping = world.host.product.engine.stop(conversationId);
    await until(
      () => world.host.store.value("SELECT 1 FROM steer_intent") === undefined,
      "intent withdrawn",
    );
    release.resolve();
    await stopping;
    expect(await pending).toMatchObject({ joined: [], replies: [] });
    expect(world.host.store.value("SELECT COUNT(*) FROM steer_intent")).toBe(0);
  } finally {
    release.resolve();
    vi.restoreAllMocks();
    await world.stop();
  }
});
