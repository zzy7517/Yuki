/*
 * What happens when a run cannot go on: the runtime fails, is not there, loses the conversation,
 * or the host itself goes away under a reply.
 */
import type { CredentialProblem, FailureClass, Runtime } from "@botiverse/oar";
import { SessionNotFoundError } from "@botiverse/oar";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import type {
  AgentResults,
  ConversationResults,
  ConversationSummary,
} from "@eta/client-contracts";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { section, until } from "./client";
import { reads } from "./sentence";
import { explain, machineInSentence } from "../src/sessions/failure";
import {
  CLAUDE,
  World,
  WAITING,
  puppet,
  registryOf,
  refused,
  runtimeOf,
  type Say,
} from "./world";

describe("a reply that could not run", () => {
  it("says why the run failed in a sentence a page reads, with a code it can act on, and keeps the runtime's own words", async () => {
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf(
          "claude",
          () => {
            throw new Error("the model refused");
          },
          "Claude Code",
        ),
      ),
    });
    try {
      const { agent, conversation } = await world.chat();
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "go",
      });
      const row = await world.settled(
        conversation.id,
        replies[0]!.id,
        "failed",
      );
      expect(row.data.code).toBe("run_failed");
      // A script's throw is a failure nobody sorted: said as what it is. The page would hide the
      // words themselves (a lone code, to its rule), so they are not what the row holds.
      expect(row.text).toBe(
        "Claude Code stopped before this reply finished. Its own words are in the host's log.",
      );
      expect(reads(row.text)).toBe(true);
      // They are kept for whoever looks further: on the row, and in the host's log.
      expect(String(row.data.error)).toContain("the model refused");
      expect(world.logs.join("\n")).toMatch(
        /\[conversations\] Ada on claude failed: .*the model refused/,
      );
      await until(
        () => world.agents()[0]?.status === "idle",
        "the agent to be idle",
      );
      expect(agent.status).toBe("idle");
    } finally {
      await world.stop();
    }
  });

  it("says a failure by what kind it was and what to do about it, while the row keeps what the runtime said", async () => {
    // oar's classes, with the runtime's own words as they come (a status, a request id): the row
    // gets a sentence for each, and those words.
    const said: [failure: FailureClass, extra: Say, text: string][] = [
      [
        "rate_limited",
        {},
        "Puppet was rate limited by its model service. Wait a little, then retry.",
      ],
      [
        "auth",
        { credential: "missing" },
        "Puppet has no sign-in on this machine. Sign in to it (or set its key) in a terminal, then retry.",
      ],
      [
        "auth",
        { credential: "rejected" },
        "The model service refused Puppet's sign-in or key. Check it, then retry.",
      ],
      [
        "auth",
        {},
        "Puppet could not sign in to its model service. Check its sign-in or key, then retry.",
      ],
      [
        "quota",
        {},
        "Puppet used up a limit on its model service. Retry when the limit has reset.",
      ],
      [
        "input_too_large",
        {},
        "This conversation no longer fits the model's context window. Reset the context, then retry.",
      ],
      [
        "runtime_exited",
        {},
        "Puppet closed before this reply finished. Retry.",
      ],
    ];
    const p = puppet("pi");
    const world = await World.start({ runtimes: registryOf(p.runtime) });
    try {
      const { conversation } = await world.freeChat("Ada", "pi");
      for (const [failure, extra, text] of said) {
        const own = `failed: exceeded retry limit, last status: 429 Too Many Requests, request id: ${failure}`;
        p.play((emit) => {
          // What it had written before it failed is not the reply: why it failed is.
          emit({ kind: "text_delta", text: "half a", messageId: "m1" });
          emit({
            kind: "turn_ended",
            outcome: { kind: "failed", failure, reason: own, ...extra },
          });
        });
        const { replies } = await world.send({
          conversationId: conversation.id,
          text: "go",
        });
        const row = await world.settled(
          conversation.id,
          replies[0]!.id,
          "failed",
        );
        expect(row, failure).toMatchObject({
          status: "failed",
          text,
          data: { code: "run_failed", error: `${failure}: ${own}` },
        });
        expect(reads(row.text), text).toBe(true);
      }
    } finally {
      await world.stop();
    }
  });

  it("says the runtime is not there, when it is not", async () => {
    const nowhere: Runtime = {
      ...CLAUDE,
      installation: async () => ({ kind: "not_found" }),
    };
    const world = await World.start({ runtimes: registryOf(nowhere) });
    try {
      const { conversation } = await world.chat();
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "go",
      });
      const row = await world.settled(
        conversation.id,
        replies[0]!.id,
        "failed",
      );
      expect(row.data.code).toBe("unavailable");
      expect(row.text).toContain("not installed");
      // The message was not lost: the lane is free and the next one runs when the runtime is back.
      expect(
        world.row(conversation.id, replies[0]!.id)?.replyToId,
      ).toBeTruthy();
    } finally {
      await world.stop();
    }
  });

  it("a bot keeps its last member and its one seat, and naming another agent swaps it", async () => {
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", WAITING)),
    });
    try {
      const bob = await world.agent("Bob");
      // A bot is a free chat with one agent. (A project's chats have no seat: who answers them
      // is the project's Leader's to be.)
      const { agent: ada, conversation } = await world.freeChat("Ada");
      await refused(
        world.call("conversations", "remove", {
          conversationId: conversation.id,
          agentId: ada.id,
        }),
        "one_agent",
      );
      // A bot with no steward would have nobody to answer.
      await refused(
        world.call("conversations", "setSteward", {
          conversationId: conversation.id,
          agentId: null,
        }),
        "steward_required",
      );
      expect(
        world
          .conversations()
          .find((one) => one.id === conversation.id)
          ?.participants.map((member) => member.agentId),
      ).toEqual([ada.id]);
      const sent = await world.send({
        conversationId: conversation.id,
        text: "hold on",
      });
      await world.settled(conversation.id, sent.replies[0]!.id, "working");
      const adaSession = await world.session(conversation.id, ada.id);
      const swapped = await world.call<ConversationResults["setSteward"]>(
        "conversations",
        "setSteward",
        { conversationId: conversation.id, agentId: bob.id },
      );
      expect(swapped.conversation.stewardId).toBe(bob.id);
      expect(
        world.host.store.get<{ retired: number }>(
          "SELECT retired FROM session WHERE id = ?",
          adaSession,
        )?.retired,
      ).toBe(1);
      expect(
        swapped.conversation.participants.map((member) => member.agentId),
      ).toEqual([bob.id]);
      await world.settled(conversation.id, sent.replies[0]!.id, "stopped");
      await refused(
        world.call("conversations", "remove", {
          conversationId: conversation.id,
          agentId: bob.id,
        }),
        "one_agent",
      );
    } finally {
      await world.stop();
    }
  });

  it("a project's chat takes another agent's part under a reply, its Leader changes without stopping anything, and with no Leader nobody answers nobody", async () => {
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", WAITING)),
    });
    try {
      const ada = await world.agent("Ada");
      const bob = await world.agent("Bob");
      const { project } = await world.project();
      const conversation = await world.legacyGroup(project.id, [ada.id]);
      const sent = await world.send({
        conversationId: conversation.id,
        text: "hold on",
      });
      await world.settled(conversation.id, sent.replies[0]!.id, "working");
      const adaSession = await world.session(conversation.id, ada.id);
      // A second agent is recorded as having taken part under the reply in flight: it goes on,
      // in the chat it was in.
      const invited = await world.call<ConversationResults["invite"]>(
        "conversations",
        "invite",
        { conversationId: conversation.id, agentId: bob.id },
      );
      expect(
        invited.conversation.participants.map((member) => member.agentId),
      ).toEqual([ada.id, bob.id]);
      // The Leadership changes hands, and nobody is stopped or rebuilt for it: what was accepted
      // stays with who it was given to.
      await world.call("projects", "setLeader", {
        projectId: project.id,
        agentId: bob.id,
      });
      expect(
        world.conversations().find((one) => one.id === conversation.id)
          ?.stewardId,
      ).toBe(bob.id);
      expect(world.row(conversation.id, sent.replies[0]!.id)?.status).toBe(
        "working",
      );
      expect(world.row(conversation.id, sent.replies[0]!.id)?.agentId).toBe(
        ada.id,
      );
      expect(
        world.host.store.get<{ retired: number }>(
          "SELECT retired FROM session WHERE id = ?",
          adaSession,
        )?.retired,
      ).toBe(0);
      await world.settled(conversation.id, sent.replies[0]!.id, "working");
      await world.call("conversations", "stop", {
        conversationId: conversation.id,
      });
      await world.settled(conversation.id, sent.replies[0]!.id, "stopped");
      // Named, the agent it names answers; the new Leader answers what names nobody.
      const toBob = await world.send({
        conversationId: conversation.id,
        text: "bob?",
        mentions: [bob.id],
      });
      expect(toBob.replies.map((row) => row.agentId)).toEqual([bob.id]);
      await world.settled(conversation.id, toBob.replies[0]!.id, "working");
      await world.call("conversations", "stop", {
        conversationId: conversation.id,
      });
      await world.settled(conversation.id, toBob.replies[0]!.id, "stopped");
      // No Leader at all: a message that names nobody wakes nobody — refused whole, nothing
      // written — and says why.
      await world.call("projects", "setLeader", {
        projectId: project.id,
        agentId: null,
      });
      const rows = world.timeline(conversation.id).length;
      await refused(
        world.send({ conversationId: conversation.id, text: "anyone?" }),
        "leader_required",
      );
      expect(world.timeline(conversation.id)).toHaveLength(rows);
    } finally {
      await world.stop();
    }
  });
});

describe("why a run failed, as the timeline reads it", () => {
  const classes: readonly FailureClass[] = [
    "auth",
    "quota",
    "rate_limited",
    "billing",
    "model_unavailable",
    "input_too_large",
    "model_refused",
    "invalid_request",
    "overloaded",
    "provider",
    "runtime_exited",
    "limit_reached",
    "output_schema",
    "unknown",
  ];

  it("is a sentence for every kind of failure, in the terms a page reads", () => {
    for (const failure of classes) {
      for (const credential of [undefined, "missing", "rejected"] as const) {
        const { text } = explain(
          { status: "failed", error: "raw words", failure, credential },
          "Codex",
        );
        expect(reads(text), `${failure} (${credential})`).toBe(true);
        // What to do is said where something can be done.
        expect(text.endsWith("."), failure).toBe(true);
      }
    }
  });

  it("names the runtime, which the runtime's own words do not", () => {
    const raw =
      "rate_limited: failed: exceeded retry limit, last status: 429 Too Many Requests";
    // Why the row does not hold them: a page keeps a status off the timeline.
    expect(reads(raw)).toBe(false);
    const { text, detail } = explain(
      { status: "failed", error: raw, failure: "rate_limited" },
      "Codex",
    );
    expect(text).toBe(
      "Codex was rate limited by its model service. Wait a little, then retry.",
    );
    expect(detail).toBe(raw);
    // A run the host itself could not carry has no class, and is said as what it is.
    expect(
      explain({ status: "failed", error: "spawn codex ENOENT" }, "Codex").text,
    ).toBe(
      "Codex stopped before this reply finished. Its own words are in the host's log.",
    );
    // A sign-in failure says which one only when the runtime did.
    expect(
      explain(
        {
          status: "failed",
          error: "auth: x",
          failure: "auth",
          credential: "missing" as CredentialProblem,
        },
        "Codex",
      ).text,
    ).toMatch(/^Codex has no sign-in/);
    // On an SSH host the sentence names the machine, and says where to sign in; a name that
    // would not read in a sentence is "that machine".
    const elsewhere = explain(
      {
        status: "failed",
        error: "auth: x",
        failure: "auth",
        credential: "missing" as CredentialProblem,
      },
      "Codex",
      "Lab",
    ).text;
    expect(elsewhere).toBe(
      "Codex has no sign-in on Lab. Sign in to it in a terminal on that machine (or set its key there), then retry.",
    );
    expect(reads(elsewhere)).toBe(true);
    expect(machineInSentence("Lab")).toBe("Lab");
    expect(machineInSentence("lab@dev-400")).toBe("that machine");
    expect(machineInSentence("")).toBe("that machine");
  });
});

describe("the runtime's side of a conversation", () => {
  it("is continued after the host restarts, and begun again when the runtime lost it", async () => {
    let firstTurn: ScriptedTurn | undefined;
    const inner = runtimeOf("claude", (turn) => {
      firstTurn ??= turn;
      turn.say(
        turn.options.resume === undefined
          ? "on a new session"
          : "on the old session",
      );
    });
    let lost = false;
    const flaky: Runtime = {
      ...inner,
      session: (installation, options, context) => {
        if (options.resume !== undefined && lost) {
          lost = false;
          return Promise.reject(
            new SessionNotFoundError(options.resume, "thread not found", {
              method: "resume",
              native: {},
            }),
          );
        }
        return inner.session(installation, options, context);
      },
    };
    const world = await World.start({ runtimes: registryOf(flaky) });
    const { agent, conversation } = await world.chat();
    try {
      const one = await world.send({
        conversationId: conversation.id,
        text: "one",
      });
      expect(
        (await world.settled(conversation.id, one.replies[0]!.id, "done")).text,
      ).toBe("on a new session");
      const firstSession = await world.session(conversation.id, agent.id);

      // The runtime's process ends between the turns. The next turn opens the conversation again,
      // which continues the runtime's own; the runtime no longer has it, so the side moves to a
      // new session, and the turn runs there.
      firstTurn!.exit(1);
      await until(
        () => world.core(firstSession)?.running === false,
        "the session to be idle",
      );
      lost = true;
      const two = await world.send({
        conversationId: conversation.id,
        text: "two",
      });
      const second = await world.settled(
        conversation.id,
        two.replies[0]!.id,
        "done",
      );
      expect(second.text).toBe("on a new session");
      const secondSession = await world.session(conversation.id, agent.id);
      expect(secondSession).not.toBe(firstSession);
      expect(world.logs.join("\n")).toMatch(/no longer has session/);
      // The old session is not followed any more; what it said stays in the host's records.
      await expect(
        world.call("sessions", "resync", { session: firstSession }),
      ).rejects.toThrow(/no session/);
      expect(
        world.transcript(secondSession).map((entry) => entry.message.role),
      ).toEqual(["user", "assistant"]);
    } finally {
      await world.halt();
    }

    // After a restart the side is continued: the runtime's conversation is resumed, not begun.
    const again = await World.start({
      runtimes: registryOf(flaky),
      dataDir: world.dataDir,
    });
    try {
      again.client.wire.subscribe(`conversations.${conversation.id}`);
      const three = await again.send({
        conversationId: conversation.id,
        text: "three",
      });
      const row = await again.settled(
        conversation.id,
        three.replies[0]!.id,
        "done",
      );
      expect(row.text).toBe("on the old session");
      // The same side as before the restart, with everything it ever said in order.
      const session = await again.session(conversation.id, agent.id);
      expect(world.logs.join("\n")).not.toMatch(/could not open/);
      void session;
      const rows = again.host.store.all<{ seq: number }>(
        "SELECT seq FROM session_entry WHERE session_id = ? ORDER BY seq",
        session,
      );
      expect(rows.map((row) => Number(row.seq))).toEqual([1, 2, 3, 4]);
    } finally {
      await again.stop();
    }
  });

  it("ends as interrupted by the restart when the host goes away under it", async () => {
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", WAITING)),
    });
    const { conversation } = await world.chat();
    const { replies } = await world.send({
      conversationId: conversation.id,
      text: "go",
    });
    const replyId = replies[0]!.id;
    await world.settled(conversation.id, replyId, "working");
    const dataDir = world.dataDir;
    const conversationId = conversation.id;

    // The host is told to stop under the reply: the reply keeps what it said, and says a restart
    // took it.
    await world.halt();
    const again = await World.start({
      runtimes: registryOf(runtimeOf("claude", WAITING)),
      dataDir,
    });
    try {
      again.client.wire.subscribe(`conversations.${conversationId}`);
      await until(
        () => again.row(conversationId, replyId) !== undefined,
        "the timeline",
      );
      const row = again.row(conversationId, replyId);
      expect(row).toMatchObject({ status: "failed", text: "so far" });
      expect(row?.data.code).toBe("restart");
      // The runtime's process went with the host; a new host resumes the conversation.
      const next = await again.send({ conversationId, text: "once more" });
      await again.settled(conversationId, next.replies[0]!.id, "working");
      await again.call("conversations", "stop", { conversationId });
      await again.settled(conversationId, next.replies[0]!.id, "stopped");
    } finally {
      await again.halt();
    }

    // A host that did not stop at all (a crash, a kill -9) leaves rows in flight behind: the
    // next one ends them, as interrupted, instead of a row that says `working` for ever.
    const db = new DatabaseSync(join(dataDir, "yuki.sqlite"));
    db.prepare("UPDATE message SET status = 'working' WHERE id = ?").run(
      replyId,
    );
    db.close();
    const third = await World.start({
      runtimes: registryOf(runtimeOf("claude", WAITING)),
      dataDir,
    });
    try {
      third.client.wire.subscribe(`conversations.${conversationId}`);
      await until(
        () => third.row(conversationId, replyId) !== undefined,
        "the timeline",
      );
      const row = third.row(conversationId, replyId);
      expect(row).toMatchObject({
        status: "failed",
        text: "The host restarted before this reply finished.",
      });
      expect(row?.data.code).toBe("restart");
    } finally {
      await third.stop();
    }
  });

  it("lets an edit through when the agent is idle, and refuses one under an answer", async () => {
    const gate = { release: (): void => undefined };
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          turn.say("working");
          await new Promise<void>((resolve) =>
            turn.signal.addEventListener("abort", () => resolve()),
          );
          gate.release();
        }),
      ),
    });
    try {
      const { agent, conversation } = await world.chat();
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "go",
      });
      await world.settled(conversation.id, replies[0]!.id, "working");
      // How it answers cannot change under an answer; what it is called can.
      await refused(
        world.call("agents", "update", {
          agentId: agent.id,
          model: "claude:opus",
        }),
        "busy",
      );
      const renamed = await world.call<AgentResults["update"]>(
        "agents",
        "update",
        { agentId: agent.id, name: "Ada L." },
      );
      expect(renamed.agent.name).toBe("Ada L.");

      await world.call("conversations", "stop", {
        conversationId: conversation.id,
      });
      await world.settled(conversation.id, replies[0]!.id, "stopped");
      // Idle again: the model is changed, and its open process is let go so the next turn opens
      // on it.
      const before = await world.session(conversation.id, agent.id);
      const edited = await world.call<AgentResults["update"]>(
        "agents",
        "update",
        {
          agentId: agent.id,
          model: "claude:opus",
          instructions: "Answer in French.",
        },
      );
      expect(edited.agent).toMatchObject({
        model: "claude:opus",
        instructions: "Answer in French.",
      });
      const after = await world.session(conversation.id, agent.id);
      expect(after).toBe(before);

      // Taken away: it stops being anybody's Leader, a chat it was alone in is put away, and its
      // directory stays on disk as a project. An agent that leads a project is not deleted while
      // it does: the project is left to wait for a choice first.
      const solo = await world.conversation(agent.homeProjectId, [agent.id]);
      await world.call("projects", "setLeader", {
        projectId: conversation.projectId,
        agentId: null,
      });
      await world.call("agents", "delete", { agentId: agent.id });
      expect(world.agents()).toEqual([]);
      expect(world.projects()).toContainEqual(
        expect.objectContaining({
          id: agent.homeProjectId,
          ownerAgentId: null,
        }),
      );
      expect(world.conversations().some((one) => one.id === solo.id)).toBe(
        false,
      );
      world.client.wire.subscribe("archivedConversations");
      const archive = () =>
        section<ConversationSummary[]>(
          world.client,
          "archivedConversations",
          "list",
        );
      await until(() => archive() !== undefined, "archived chats");
      expect(archive()?.find((one) => one.id === solo.id)).toMatchObject({
        archived: true,
      });
      // Its history stays bound to the deleted agent and cannot follow a new Leader.
      expect(
        archive()?.find((one) => one.id === conversation.id),
      ).toMatchObject({ directAgentId: agent.id, isMain: false });
      await refused(
        world.call("agents", "update", { agentId: agent.id, name: "Back" }),
        "unknown_agent",
      );
    } finally {
      await world.stop();
    }
  });
});
