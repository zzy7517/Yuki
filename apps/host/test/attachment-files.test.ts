/*
 * A file a message or a comment carries, from the page to the agent, through the host: what
 * `attach` makes of the chunks a client sends, what `send` and `comment` do with its id, what the
 * port answers for it, and what the agent that wakes is told of it (`attachments.ts`, and the
 * briefing and the runner that read it).
 */
import { expectPresent } from "../../../test/expect-present";
import {
  type AttachmentView,
  type TaskResults,
  ATTACH_CHUNK_BYTES,
} from "@yuki/client-contracts";

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { until } from "./client";
import { refused, registryOf, runtimeOf, World } from "./world";

const PICTURE = Buffer.from("\u0089PNG\r\n\u001a\n a picture, in the end");

/** A file uploaded the way a client uploads one, in chunks; the attachment its last chunk made. */
async function attach(
  world: World,
  owner: "conversations" | "tasks",
  id: string,
  uploadId: string,
  bytes: Buffer,
  over: { name?: string; contentType?: string } = {},
): Promise<AttachmentView> {
  const ownerField = owner === "conversations" ? "conversationId" : "taskId";
  let made: AttachmentView | null = null;
  for (
    let offset = 0, index = 0;
    offset < bytes.length || index === 0;
    offset += ATTACH_CHUNK_BYTES, index++
  ) {
    const part = bytes.subarray(offset, offset + ATTACH_CHUNK_BYTES);
    const result = await world.call<{ attachment: AttachmentView | null }>(
      owner,
      "attach",
      {
        [ownerField]: id,
        uploadId,
        name: over.name ?? "shot.png",
        contentType: over.contentType ?? "image/png",
        index,
        last: offset + ATTACH_CHUNK_BYTES >= bytes.length,
        data: part.toString("base64"),
      },
    );
    made = result.attachment;
  }
  return expectPresent(made);
}

describe("a message with a file", () => {
  it("sends it, serves it back, and gives the agent a path it can open", async () => {
    const told: string[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          told.push(turn.input);
          turn.say("I see it.");
        }),
      ),
    });
    try {
      const { conversation } = await world.chat();
      const made = await attach(
        world,
        "conversations",
        conversation.id,
        "upload-1",
        PICTURE,
      );
      expect(made).toEqual({
        id: "upload-1",
        name: "shot.png",
        contentType: "image/png",
        size: PICTURE.byteLength,
      });
      // No words, only the file: a screenshot with no caption is a message.
      const sent = await world.send({
        conversationId: conversation.id,
        text: "",
        attachments: [made.id],
      });
      expect(sent.message.data.attachments).toEqual([made]);
      expect(sent.replies).toHaveLength(1);
      // The agent is told where it is, on its own machine.
      await until(() => told.length > 0, "the reply's first words");
      expect(told[0]).toContain("It carries this file:");
      expect(told[0]).toContain(
        `- shot.png (image/png, ${PICTURE.byteLength} B): open it at ${join(
          world.dataDir,
          "attachments",
          conversation.id,
          `${made.id}-shot.png`,
        )}`,
      );
      // The port gives the bytes back as the picture it is.
      const answered = await fetch(`${world.host.url}/attachments/${made.id}`);
      expect(answered.status).toBe(200);
      expect(answered.headers.get("content-type")).toBe("image/png");
      expect(answered.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await answered.arrayBuffer())).toEqual(PICTURE);
    } finally {
      await world.stop();
    }
  });

  it("names each image when the runtime takes none, and the turn still runs", async () => {
    const told: string[] = [];
    const seen: number[] = [];
    const scripted = runtimeOf("claude", (turn) => {
      told.push(turn.input);
      seen.push(turn.images.length);
      turn.say("I cannot see it, and the turn went on.");
    });
    // The scripted runtime takes images. This one declares it does not, which is what refuses a
    // prompt that carries them: the turn must still finish, with each file named.
    const runtime = {
      ...scripted,
      sessionCapabilities: () => ({ images: false, steer: true }),
    };
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const { conversation } = await world.chat();
      const made = await attach(
        world,
        "conversations",
        conversation.id,
        "upload-no-images",
        PICTURE,
      );
      const sent = await world.send({
        conversationId: conversation.id,
        text: "look",
        attachments: [made.id],
      });
      const reply = expectPresent(sent.replies[0]);
      const settled = await world.settled(conversation.id, reply.id, "done");
      expect(settled.status).toBe("done");
      expect(told[0]).toContain(
        `- shot.png (image/png, ${PICTURE.byteLength} B): this runtime takes no images`,
      );
      expect(told[0]).not.toContain("open it at");
      expect(seen).toEqual([0]);
    } finally {
      await world.stop();
    }
  });

  it("defers image capability to the opened session handshake when sessionCapabilities omits images", async () => {
    const told: string[] = [];
    const seen: number[] = [];
    const scripted = runtimeOf("antigravity", (turn) => {
      told.push(turn.input);
      seen.push(turn.images.length);
      turn.say("I see the negotiated image.");
    });
    // OAR ACP runtimes (e.g. Antigravity) omit `images` before open and report it on
    // `session.capabilities.images` after `initialize`.
    const runtime = {
      ...scripted,
      sessionCapabilities: () => ({ steer: true }),
    };
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const agent = await world.agent("Neon", "antigravity");
      const { project } = await world.project();
      const conversation = await world.conversation(project.id, [agent.id]);
      const firstFile = await attach(
        world,
        "conversations",
        conversation.id,
        "upload-acp-1",
        PICTURE,
      );
      // Cold session: no session is open before sending the first image.
      const first = await world.send({
        conversationId: conversation.id,
        text: "what is this?",
        mentions: [agent.id],
        attachments: [firstFile.id],
      });
      expect(
        (
          await world.settled(
            conversation.id,
            expectPresent(first.replies[0]).id,
            "done",
          )
        ).status,
      ).toBe("done");
      expect(told[0]).toContain(
        `- shot.png (image/png, ${PICTURE.byteLength} B): open it at `,
      );
      expect(told[0]).not.toContain("this runtime takes no images");
      expect(seen).toEqual([1]);

      // Warm session: subsequent image also uses the opened session capability.
      const secondFile = await attach(
        world,
        "conversations",
        conversation.id,
        "upload-acp-2",
        PICTURE,
      );
      const second = await world.send({
        conversationId: conversation.id,
        text: "and this one?",
        mentions: [agent.id],
        attachments: [secondFile.id],
      });
      expect(
        (
          await world.settled(
            conversation.id,
            expectPresent(second.replies[0]).id,
            "done",
          )
        ).status,
      ).toBe("done");
      expect(told[1]).toContain("open it at");
      expect(seen).toEqual([1, 1]);
    } finally {
      await world.stop();
    }
  });

  it("drops images when sessionCapabilities omits images and the opened session reports images: false", async () => {
    const told: string[] = [];
    const seen: number[] = [];
    const scripted = runtimeOf("antigravity", (turn) => {
      told.push(turn.input);
      seen.push(turn.images.length);
      turn.say("No image capability on this handshake.");
    });
    const runtime = {
      ...scripted,
      sessionCapabilities: () => ({ steer: true }),
      session: async (
        installation: Parameters<typeof scripted.session>[0],
        options: Parameters<typeof scripted.session>[1],
      ) => {
        const opened = await scripted.session(installation, options);
        return {
          ...opened,
          capabilities: { ...opened.capabilities, images: false },
        };
      },
    };
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const agent = await world.agent("Neon", "antigravity");
      const { project } = await world.project();
      const conversation = await world.conversation(project.id, [agent.id]);
      const made = await attach(
        world,
        "conversations",
        conversation.id,
        "upload-acp-no-img",
        PICTURE,
      );
      const sent = await world.send({
        conversationId: conversation.id,
        text: "look",
        mentions: [agent.id],
        attachments: [made.id],
      });
      expect(
        (
          await world.settled(
            conversation.id,
            expectPresent(sent.replies[0]).id,
            "done",
          )
        ).status,
      ).toBe("done");
      expect(told[0]).toContain(
        `- shot.png (image/png, ${PICTURE.byteLength} B): this runtime takes no images`,
      );
      expect(told[0]).not.toContain("open it at");
      expect(seen).toEqual([0]);
    } finally {
      await world.stop();
    }
  });

  it("passes description and comment images to a task executor whose runtime omits sessionCapabilities.images", async () => {
    const told: string[] = [];
    const seen: number[] = [];
    const scripted = runtimeOf("antigravity", (turn) => {
      told.push(turn.input);
      seen.push(turn.images.length);
      turn.say("Seen on task.");
    });
    const runtime = {
      ...scripted,
      sessionCapabilities: () => ({ steer: true }),
    };
    const world = await World.start({
      runtimes: registryOf(runtime),
      isRepository: async () => false,
    });
    try {
      const agent = await world.agent("Neon", "antigravity");
      const work = join(world.dataDir, "work-acp");
      mkdirSync(work, { recursive: true });
      const { project } = await world.project(work);
      const made = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: project.id,
            tasks: [{ title: "Inspect screenshot", assignee: agent.id }],
          })
        ).tasks[0],
      );
      const file = await attach(
        world,
        "tasks",
        made.id,
        "upload-task-acp",
        PICTURE,
      );
      await world.sendTask(made.id, {
        text: "check this image",
        attachments: [file.id],
      });
      await until(
        () => told.some((one) => one.includes("open it at")),
        "the task comment's image to reach the antigravity executor",
      );
      expect(told.at(-1)).not.toContain("this runtime takes no images");
      expect(seen.some((count) => count > 0)).toBe(true);
    } finally {
      await world.stop();
    }
  });

  it("serves anything that is not a picture as bytes to save, never as a page", async () => {
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          turn.say("ok");
        }),
      ),
    });
    try {
      const { conversation } = await world.chat();
      const made = await attach(
        world,
        "conversations",
        conversation.id,
        "upload-2",
        Buffer.from("<script>alert(1)</script>"),
        { name: "page.html", contentType: "text/html" },
      );
      const answered = await fetch(`${world.host.url}/attachments/${made.id}`);
      expect(answered.status).toBe(200);
      expect(answered.headers.get("content-type")).toBe(
        "application/octet-stream",
      );
      expect(answered.headers.get("content-disposition")).toBe(
        `attachment; filename="page.html"; filename*=UTF-8''page.html`,
      );
      // A file no message carries is a draft's, and the port knows nothing of it.
      const gone = await fetch(`${world.host.url}/attachments/nobody`);
      expect(gone.status).toBe(404);
    } finally {
      await world.stop();
    }
  });

  it("takes files back to their own conversation, and to a message's only once", async () => {
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          turn.say("ok");
        }),
      ),
    });
    try {
      const first = await world.chat("Ada");
      const second = await world.chat("Bo");
      const made = await attach(
        world,
        "conversations",
        first.conversation.id,
        "upload-3",
        PICTURE,
      );
      // Another conversation cannot send it.
      await refused(
        world.send({
          conversationId: second.conversation.id,
          text: "here",
          attachments: [made.id],
        }),
        "unknown_attachment",
      );
      // Nor can it be sent twice.
      await world.send({
        conversationId: first.conversation.id,
        text: "here",
        attachments: [made.id],
      });
      await refused(
        world.send({
          conversationId: first.conversation.id,
          text: "again",
          attachments: [made.id],
        }),
        "already_sent",
      );
      // A draft's file goes when the draft takes it back.
      const spare = await attach(
        world,
        "conversations",
        first.conversation.id,
        "upload-4",
        PICTURE,
      );
      const taken = await world.call<{ removed: boolean }>(
        "conversations",
        "unattach",
        { conversationId: first.conversation.id, attachmentId: spare.id },
      );
      expect(taken.removed).toBe(true);
      await refused(
        world.send({
          conversationId: first.conversation.id,
          text: "now?",
          attachments: [spare.id],
        }),
        "unknown_attachment",
      );
    } finally {
      await world.stop();
    }
  });
});

describe("a message that carries a file and no words", () => {
  it("is told to the bot's agent, file and all", async () => {
    const told: string[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          told.push(turn.input);
          turn.say("Noted.");
        }),
      ),
    });
    try {
      const ada = await world.agent("Ada");
      const { project } = await world.project();
      const conversation = await world.conversation(project.id, [ada.id]);
      const made = await attach(
        world,
        "conversations",
        conversation.id,
        "upload-6",
        PICTURE,
      );
      const first = await world.send({
        conversationId: conversation.id,
        text: "",
        mentions: [ada.id],
        attachments: [made.id],
      });
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      // A file and no words is still a message: the bot's agent is told where the file is.
      expect(told.at(-1)).toContain("It carries this file");
      expect(told.at(-1)).toContain("shot.png");
    } finally {
      await world.stop();
    }
  });
});

describe("a comment with a file", () => {
  it("records it, and tells the executor where it is", async () => {
    const told: string[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          told.push(turn.input);
          // A comment reaches a run that is going as a steer: read both, as a model does.
          for (let waited = 0; waited < 300 && !turn.signal.aborted; waited++) {
            told.push(...turn.steered);
            await new Promise((resolve) => {
              setTimeout(resolve, 10);
            });
          }
          turn.say("Reading it now.");
        }),
      ),
      isRepository: async () => false,
    });
    try {
      const agent = await world.agent("Ada");
      const work = join(world.dataDir, "work");
      mkdirSync(work, { recursive: true });
      const { project } = await world.project(work);
      const made = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: project.id,
            tasks: [{ title: "Look at the screenshot", assignee: agent.id }],
          })
        ).tasks[0],
      );
      const file = await attach(world, "tasks", made.id, "upload-5", PICTURE);
      const { message } = await world.sendTask(made.id, {
        text: "",
        attachments: [file.id],
      });
      expect(message.data.attachments).toEqual([file]);
      // The comment reaches the executor — as words of the run it woke, or into the turn that is
      // going — and what it carries is a path the agent can open.
      await until(
        () => told.some((one) => one.includes("It carries this file:")),
        "the comment's file to reach the run",
      );
      const carried = expectPresent(
        told.find((one) => one.includes("It carries this file:")),
      );
      expect(carried).toContain(
        `open it at ${join(world.dataDir, "attachments", `task-${made.id}`, `${file.id}-shot.png`)}`,
      );
      // A comment cannot name a file of another task's, or one nobody uploaded.
      const other = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: project.id,
            tasks: [{ title: "Another one", assignee: agent.id }],
          })
        ).tasks[0],
      );
      await refused(
        world.sendTask(other.id, { text: "here", attachments: [file.id] }),
        "unknown_attachment",
      );
      // The picture is read back as the port serves it, by both doors.
      const read = await world.call<{ contentType: string; data: string }>(
        "tasks",
        "attachment",
        { taskId: made.id, attachmentId: file.id },
      );
      expect(read.contentType).toBe("image/png");
      expect(Buffer.from(read.data, "base64")).toEqual(PICTURE);
    } finally {
      await world.stop();
    }
  });

  it("keeps materialized attachment paths on unread earlier messages folded into Since you last looked", async () => {
    const told: string[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          told.push(turn.input);
          turn.say("Got it.");
        }),
      ),
    });
    try {
      const ada = await world.agent("Ada");
      const bob = await world.agent("Bob");
      const { project } = await world.project();
      const group = await world.legacyGroup(project.id, [ada.id, bob.id]);
      // Open Bob's session first so subsequent wakes go through `Since you last looked:`.
      const warmup = await world.send({
        conversationId: group.id,
        mentions: [bob.id],
        text: "warmup",
      });
      await world.settled(
        group.id,
        expectPresent(warmup.replies[0]).id,
        "done",
      );

      const shot = await attach(
        world,
        "conversations",
        group.id,
        "upload-earlier",
        PICTURE,
      );
      const first = await world.send({
        conversationId: group.id,
        mentions: [ada.id],
        text: "see attached",
        attachments: [shot.id],
      });
      await world.settled(group.id, expectPresent(first.replies[0]).id, "done");

      // Now wake Bob: the earlier user message with the attachment is folded into `Since you last looked:`.
      const second = await world.send({
        conversationId: group.id,
        mentions: [bob.id],
        text: "please check the earlier screenshot",
      });
      await world.settled(
        group.id,
        expectPresent(second.replies[0]).id,
        "done",
      );
      const bobPrompt = expectPresent(told.at(-1));
      expect(bobPrompt).toContain("Since you last looked:");
      expect(bobPrompt).toContain(
        `open it at ${join(world.dataDir, "attachments", group.id, `${shot.id}-shot.png`)}`,
      );
      expect(bobPrompt).not.toContain("(with 1 file)");
    } finally {
      await world.stop();
    }
  });
});
