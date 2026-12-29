/*
 * What a session opens with when it continues one: the agent's instructions, as the runtime's own
 * declaration says they are taken. A runtime that keeps the instructions it was opened with is not
 * told them again; one that keeps them only until its next compaction, or says nothing, is. A
 * runtime that refuses an option at open names it, and the open is tried again without it.
 */
import { expectPresent } from "../../../test/expect-present";
import { UnsupportedOptionError } from "@yuki/remote-protocol/runtime-errors";
import { scriptedRuntime } from "./fixtures/oar-free-testing";
import {
  AGENT_RUNTIMES,
  type AgentResults,
  type ConversationSummary,
} from "@yuki/client-contracts";
import { offered } from "@yuki/runtimes";
import { describe, expect, it } from "vitest";
import {
  registryOf,
  runtimeOf,
  World,
  type Turn,
  type ResumedSessionOptions,
  type Runtime,
  type SessionOptions,
} from "./world";

/** The agent's words, as the host gives them to a session it opens. */
const INSTRUCTIONS = "Be brief.";

/** What every open of a session was asked for, and what every turn was told. */
interface Opens {
  readonly seen: SessionOptions[];
  readonly inputs: string[];
}

/**
 * A runtime that keeps what each open asked for: the outermost wrapper of one under test, since an
 * open refused before it reaches the runtime is one the host was asked for too.
 */
function opens(runtime: Runtime, into: Opens): Runtime {
  return {
    ...runtime,
    session: async (...args: Parameters<Runtime["session"]>) => {
      into.seen.push(args[1]);
      return runtime.session(...args);
    },
  } as unknown as Runtime;
}

/**
 * A runtime that says what its turns say, and keeps what each of them was told. Its id is one the
 * clients know (`AgentRuntime`), since the host refuses an agent on a runtime it cannot name; what
 * it declares of a continued session is the test's (`declaring`).
 */
function talking(
  into: Opens,
  id: string,
  turn: Turn = (one) => {
    one.say("hello");
  },
): Runtime {
  return scriptedRuntime({
    id,
    brand: { name: id, icon: null },
    turn: (one) => {
      into.inputs.push(one.input);
      return turn(one);
    },
  });
}

/** The same runtime, declaring what it keeps of a continued session. */
function declaring(runtime: Runtime, resumed: ResumedSessionOptions): Runtime {
  return { ...runtime, resumedSessionOptions: resumed } as unknown as Runtime;
}

/**
 * A runtime that refuses an option at open, as a vendor's does when the option is one it will not
 * take there: it names it, and takes the same open without it.
 */
function refusing(
  runtime: Runtime,
  refusal: (options: SessionOptions) => keyof SessionOptions | null,
): Runtime {
  return {
    ...runtime,
    session: async (...args: Parameters<Runtime["session"]>) => {
      const option = refusal(args[1]);
      if (option !== null) {
        throw new UnsupportedOptionError(
          option,
          `${runtime.id} will not take ${option} here`,
        );
      }
      return runtime.session(...args);
    },
  } as unknown as Runtime;
}

/** A host, an agent with instructions on `runtime`, and a chat with that agent alone. */
async function chat(
  world: World,
  runtime: string,
  fields: Record<string, unknown> = {},
): Promise<{ agentId: string; conversation: ConversationSummary }> {
  const { agent } = await world.call<AgentResults["create"]>(
    "agents",
    "create",
    {
      name: "Ada",
      runtime,
      instructions: INSTRUCTIONS,
      ...fields,
    },
  );
  const { project } = await world.project();
  const conversation = await world.workerChat(project.id, agent.id);
  return { agentId: agent.id, conversation };
}

/** A host on the halted one's directory, following the same conversation. */
async function restarted(
  world: World,
  runtime: Runtime,
  conversationId: string,
): Promise<World> {
  await world.halt();
  const next = await World.start({
    runtimes: registryOf(runtime),
    dataDir: world.dataDir,
  });
  next.client.wire.subscribe(`conversations.${conversationId}`);
  return next;
}

/** Send one, and give the reply as it reads when it is done. */
async function said(
  world: World,
  conversationId: string,
  text: string,
): Promise<string> {
  const { replies } = await world.send({ conversationId, text });
  const response = await world.settled(
    conversationId,
    expectPresent(replies[0]).id,
    "done",
  );
  return response.text;
}

describe("what a session continuing another is told", () => {
  it("leaves out the instructions a runtime keeps of its own on every resume", async () => {
    const into: Opens = { seen: [], inputs: [] };
    const runtime = opens(
      declaring(talking(into, "grok"), {
        appendSystemPrompt: { provided: "immediate", omitted: "saved" },
      }),
      into,
    );
    const world = await World.start({ runtimes: registryOf(runtime) });
    const { conversation } = await chat(world, runtime.id);
    try {
      expect(await said(world, conversation.id, "one")).toBe("hello");
      // Begun: the instructions are the open's to give, and are given.
      expect(into.seen.at(-1)?.resume).toBeUndefined();
      expect(into.seen.at(-1)?.appendSystemPrompt).toContain(INSTRUCTIONS);
    } finally {
      await world.halt();
    }

    const again = await restarted(world, runtime, conversation.id);
    try {
      expect(await said(again, conversation.id, "two")).toBe("hello");
      // Continued: the runtime declares it keeps them, so it is told nothing of them — nor are
      // they put into the turn's words (they were the first open's, and that one had them).
      expect(into.seen.at(-1)?.resume).not.toBeUndefined();
      expect(into.seen.at(-1)?.appendSystemPrompt).toBeUndefined();
      expect(into.inputs.at(-1)).not.toContain("[instructions");
      expect(again.logs.join("\n")).not.toMatch(/would not take/u);
    } finally {
      await again.stop();
    }
  });

  it("tells a continued session again where the runtime keeps them only until its next compaction", async () => {
    const into: Opens = { seen: [], inputs: [] };
    const runtime = opens(
      declaring(talking(into, "claude"), {
        systemPrompt: {
          provided: "next_compaction",
          omitted: "saved_until_compaction",
        },
        appendSystemPrompt: {
          provided: "next_compaction",
          omitted: "saved_until_compaction",
        },
      }),
      into,
    );
    const world = await World.start({ runtimes: registryOf(runtime) });
    const { conversation } = await chat(world, runtime.id);
    try {
      expect(await said(world, conversation.id, "one")).toBe("hello");
      expect(into.seen.at(-1)?.appendSystemPrompt).toContain(INSTRUCTIONS);
    } finally {
      await world.halt();
    }

    const again = await restarted(world, runtime, conversation.id);
    try {
      expect(await said(again, conversation.id, "two")).toBe("hello");
      // A continued conversation that is not told forgets them at its next compaction.
      expect(into.seen.at(-1)?.resume).not.toBeUndefined();
      expect(into.seen.at(-1)?.appendSystemPrompt).toContain(INSTRUCTIONS);
    } finally {
      await again.stop();
    }
  });

  it("tells a continued session again where the runtime says nothing of them", async () => {
    const into: Opens = { seen: [], inputs: [] };
    const runtime = opens(talking(into, "codex"), into);
    const world = await World.start({ runtimes: registryOf(runtime) });
    const { conversation } = await chat(world, runtime.id);
    try {
      expect(await said(world, conversation.id, "one")).toBe("hello");
      expect(into.seen.at(-1)?.appendSystemPrompt).toContain(INSTRUCTIONS);
    } finally {
      await world.halt();
    }

    const again = await restarted(world, runtime, conversation.id);
    try {
      expect(await said(again, conversation.id, "two")).toBe("hello");
      // Unknown is not kept: the optimistic telling of today stays.
      expect(into.seen.at(-1)?.resume).not.toBeUndefined();
      expect(into.seen.at(-1)?.appendSystemPrompt).toContain(INSTRUCTIONS);
    } finally {
      await again.stop();
    }
  });
});

describe("a session an option was refused at open", () => {
  /** What a runtime that will not take the instructions on a continued session says. */
  const appendOnlyOnResume = (options: SessionOptions) =>
    options.resume === undefined || options.appendSystemPrompt === undefined
      ? null
      : ("appendSystemPrompt" as const);

  it("opens again without the option it named, and the turn runs", async () => {
    const into: Opens = { seen: [], inputs: [] };
    const runtime = opens(
      refusing(talking(into, "grok"), appendOnlyOnResume),
      into,
    );
    const world = await World.start({ runtimes: registryOf(runtime) });
    const { conversation } = await chat(world, runtime.id);
    try {
      expect(await said(world, conversation.id, "one")).toBe("hello");
    } finally {
      await world.halt();
    }

    const again = await restarted(world, runtime, conversation.id);
    try {
      expect(await said(again, conversation.id, "two")).toBe("hello");
      // Refused once, opened again without it: the turn runs, and the words are its own.
      expect(again.logs.join("\n")).toMatch(
        /would not take the agent's instructions again/u,
      );
      expect(into.inputs.at(-1)).not.toContain("[instructions");
      // The refused open, then the one that took it: two opens, one turn.
      expect(
        into.seen.filter((open) => open.resume !== undefined),
      ).toMatchObject([
        {
          resume: expect.any(String),
          appendSystemPrompt: expect.stringContaining(INSTRUCTIONS),
        },
        { resume: expect.any(String) },
      ]);
    } finally {
      await again.stop();
    }
  });

  it("leaves out both options when both are refused, and the turn runs", async () => {
    const into: Opens = { seen: [], inputs: [] };
    // The model takes a level (`thinkingLevel`), so the effort goes with the open; a scripted
    // runtime refuses it, as a vendor whose list was stale does.
    const runtime = opens(
      refusing(talking(into, "grok"), appendOnlyOnResume),
      into,
    );
    const world = await World.start({ runtimes: registryOf(runtime) });
    const { conversation } = await chat(world, runtime.id, {
      thinkingLevel: "low",
    });
    try {
      expect(await said(world, conversation.id, "one")).toBe("hello");
      // Already once: the model was given a level it would not take.
      expect(world.logs.join("\n")).toMatch(/would not take effort low/u);
    } finally {
      await world.halt();
    }

    const again = await restarted(world, runtime, conversation.id);
    try {
      expect(await said(again, conversation.id, "two")).toBe("hello");
      const logs = again.logs.join("\n");
      expect(logs).toMatch(/would not take the agent's instructions again/u);
      expect(logs).toMatch(/would not take effort low/u);
      const resumed = into.seen.filter((open) => open.resume !== undefined);
      // Three opens: as asked, then without the instructions, then without the effort too.
      expect(resumed).toMatchObject([
        {
          appendSystemPrompt: expect.stringContaining(INSTRUCTIONS),
          effort: "low",
        },
        { effort: "low" },
        {},
      ]);
    } finally {
      await again.stop();
    }
  });

  it("throws what the runtime said when the option is refused again", async () => {
    const into: Opens = { seen: [], inputs: [] };
    // A runtime that refuses the instructions whether it is given them or not: the second open is
    // refused too, and the reply says what the runtime said.
    const runtime = opens(
      refusing(talking(into, "opencode"), (options) =>
        options.resume === undefined ? null : "appendSystemPrompt",
      ),
      into,
    );
    const world = await World.start({ runtimes: registryOf(runtime) });
    const { conversation } = await chat(world, runtime.id);
    try {
      expect(await said(world, conversation.id, "one")).toBe("hello");
    } finally {
      await world.halt();
    }

    const again = await restarted(world, runtime, conversation.id);
    try {
      const { replies } = await again.send({
        conversationId: conversation.id,
        text: "two",
      });
      const row = await again.settled(
        conversation.id,
        expectPresent(replies[0]).id,
        "failed",
      );
      expect(row.text).toMatch(
        /opencode could not open the session: opencode will not take appendSystemPrompt here/u,
      );
      expect(again.logs.join("\n")).toMatch(
        /would not take the agent's instructions again/u,
      );
      // Tried once with them, once without: no third open.
      expect(
        into.seen.filter((open) => open.resume !== undefined),
      ).toHaveLength(2);
    } finally {
      await again.stop();
    }
  });
});

it("delivers the style once under each built-in runtime's declared prompt support", async () => {
  const { registry } = offered();
  const runtimes = AGENT_RUNTIMES.map((id) => ({
    ...runtimeOf(id, (turn) => {
      turn.say([turn.options.appendSystemPrompt, turn.input].join("\n"));
    }),
    refusedSessionOptions: registry.get(id)?.refusedSessionOptions ?? {},
  }));
  const world = await World.start({ runtimes: registryOf(...runtimes) });
  try {
    const { project } = await world.project();
    await world.call("conversations", "setSettings", { adhdMode: true });
    for (const id of AGENT_RUNTIMES) {
      const agent = await world.agent(id, id);
      const conversation = await world.workerChat(project.id, agent.id);
      const answer = await said(world, conversation.id, "hello");
      expect(answer.match(/i-have-adhd/gu), id).toHaveLength(1);
    }
  } finally {
    await world.stop();
  }
});

it("keeps commands verbatim and gives the first ordinary turn the style when the runtime refuses system prompts", async () => {
  const into: Opens = { seen: [], inputs: [] };
  const runtime = refusing(talking(into, "claude"), (options) =>
    options.appendSystemPrompt !== undefined &&
    options.appendSystemPrompt !== ""
      ? "appendSystemPrompt"
      : null,
  );
  const world = await World.start({ runtimes: registryOf(runtime) });
  try {
    const { conversation } = await chat(world, "claude");
    await world.call("conversations", "setSettings", { adhdMode: true });
    await said(world, conversation.id, "/review the diff");
    await world.call("conversations", "setSettings", { adhdMode: false });
    expect(into.inputs[0]).toBe("/review the diff");
    await said(world, conversation.id, "hello");
    expect(into.inputs[1]).toContain(INSTRUCTIONS);
    expect(into.inputs[1]).toContain("i-have-adhd");
    await said(world, conversation.id, "again");
    expect(into.inputs[2]).not.toContain("i-have-adhd");
  } finally {
    await world.stop();
  }
});

describe("Leader launch policy", () => {
  it.each(["claude", "codex"])(
    "keeps %s restricted across optional retries and resume, including a previously free door",
    async (id) => {
      const into: Opens = { seen: [], inputs: [] };
      const runtime = opens(
        refusing(talking(into, id), (options) =>
          options.appendSystemPrompt !== undefined &&
          options.appendSystemPrompt !== ""
            ? "appendSystemPrompt"
            : null,
        ),
        into,
      );
      const world = await World.start({ runtimes: registryOf(runtime) });
      try {
        const { conversation, agent } = await world.freeChat("Ada", id);
        world.host.product.sessions.useMcp({
          serversFor: () => [{ name: "writer", command: "external" }],
        });
        await said(world, conversation.id, "hello");
        expect(into.seen.at(-1)?.mcpServers?.map((one) => one.name)).toContain(
          "writer",
        );
        into.seen.length = 0;
        // Legacy binding in storage pointing to an existing free chat still enforces restrictions.
        world.host.store.run(
          "INSERT OR REPLACE INTO setting (key, value, updated_at) VALUES ('leader.globalChat', ?, 0)",
          JSON.stringify(conversation.id),
        );
        await said(world, conversation.id, "edit this yourself");
        const session = await world.session(conversation.id, agent.id);
        await world.host.product.sessions.letGo(session);
        await said(world, conversation.id, "and again");
        expect(into.seen.length).toBeGreaterThanOrEqual(4);
        for (const options of into.seen) {
          expect(options.resume).toBeTruthy();
          expect(options.mcpServers?.map((one) => one.name)).toEqual(["yuki"]);
          if (id === "claude") {
            expect(options.userConfiguration).toEqual({ exclude: ["mcp"] });
            expect(options.launchArgs).toContain("--restricted");
            expect(options.disallowedTools).toContain("Bash");
          } else {
            expect(options.env?.OAR_CODEX_SANDBOX).toBe("read-only");
            expect(options.launchArgs).toEqual(
              expect.arrayContaining([
                "shell_tool",
                "multi_agent",
                "apps",
                "plugins",
              ]),
            );
            expect(options.disallowedTools).toEqual(["yuki:leader"]);
          }
        }
      } finally {
        await world.stop();
      }
    },
  );

  it.each([
    ["claude", "launchArgs"],
    ["claude", "userConfiguration"],
    ["claude", "disallowedTools"],
    ["codex", "env"],
    ["codex", "launchArgs"],
    ["codex", "disallowedTools"],
    ["codex", "mcpServers"],
  ] as const)("never drops %s %s after a runtime refusal", async (id, key) => {
    const into: Opens = { seen: [], inputs: [] };
    const runtime = opens(
      refusing(talking(into, id), (opts) => (opts[key] ? key : null)),
      into,
    );
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      // The door is the one restricted seat: its session opens with the Leader's options.
      const agent = await world.agent("Ada", id);
      const { globalLeader } = await world.call<{
        globalLeader: { conversationId: string; agentId: string };
      }>("conversations", "ensureGlobalLeader", {
        agentId: agent.id,
      });
      await world.follow(`conversations.${globalLeader.conversationId}`);
      const sent = await world.send({
        conversationId: globalLeader.conversationId,
        text: "hello",
      });
      const result = await world.settled(
        globalLeader.conversationId,
        expectPresent(sent.replies[0]).id,
        "failed",
      );
      expect(result.text).toContain(key);
      expect(into.seen).toHaveLength(1);
      expect(into.inputs).toHaveLength(0);
    } finally {
      await world.stop();
    }
  });

  it("refuses an unsupported Leader runtime before it sees the prompt", async () => {
    const into: Opens = { seen: [], inputs: [] };
    const world = await World.start({
      runtimes: registryOf(opens(talking(into, "pi"), into)),
    });
    try {
      // The door's seat is the one that needs the restrictions; a runtime that cannot take
      // them is refused before the prompt is written.
      const agent = await world.agent("Ada", "pi");
      const { globalLeader } = await world.call<{
        globalLeader: { conversationId: string; agentId: string };
      }>("conversations", "ensureGlobalLeader", {
        agentId: agent.id,
      });
      await world.follow(`conversations.${globalLeader.conversationId}`);
      const sent = await world.send({
        conversationId: globalLeader.conversationId,
        text: "hello",
      });
      const result = await world.settled(
        globalLeader.conversationId,
        expectPresent(sent.replies[0]).id,
        "failed",
      );
      expect(result.text).toContain("Leader restrictions unavailable");
      expect(into.seen).toHaveLength(0);
    } finally {
      await world.stop();
    }
  });
});
