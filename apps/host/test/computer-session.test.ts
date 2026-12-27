/**
 * Computer use as a client and an agent meet it, over a real host (`World`): what `hello.ops`
 * declares on each platform, which sessions are served `yuki-computer`, and the whole of a first
 * action on an app: the tool's `awaiting_approval`, the card in the inbox, the proof on the
 * answer, the decision carried into the chat or onto the task, and the action that follows in
 * the turn the answer starts. The helper is the stand-in (`fixtures/fake-computer-helper.mjs`),
 * spoken to as on a Mac; nothing here is one.
 */
import type { ScriptedTurn } from "@botiverse/oar/testing";
import type {
  BoardTaskDetail,
  ComputerUseStatus,
  InboxResponse,
  InboxResults,
  InteractionView,
  TaskDetailSections,
  TaskResults,
} from "@yuki/client-contracts";
import { YUKI_COMPUTER_MCP_NAME } from "@yuki/runtimes";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { helperPaths } from "../src/computer/helper-link";
import { COMPUTER_MCP_TOOL_NAMES } from "../src/mcp/computer";
import type { TaskToolServer as ServedTools } from "../src/sessions";
import {
  defined,
  FAKE_HELPER,
  fieldOf,
  jsonLines,
  NOTES,
  QUICK,
  recordingSystem,
} from "./computer-fixture";
import {
  registryOf,
  refused,
  runtimeOf,
  section,
  until,
  World,
  type Turn,
} from "./world";

/** A helper that answers, with its permissions granted, so that nothing but the switch is in the way. */
const HELPER = {
  apps: [NOTES],
  permissions: {
    accessibility: true,
    screenRecording: true,
    screenRecordingExpired: false,
  },
};

/** A session's `yuki-computer` server, reached over HTTP as a runtime's model reaches it. */
type Served = ServedTools["server"] & { url: string };

/** A tool's content block as the tests read it. */
interface Part {
  readonly type: string;
  readonly text?: string | undefined;
  readonly mimeType?: string | undefined;
}

/** A tool's answer. */
interface Raw {
  readonly content: readonly Part[];
  readonly isError?: boolean | undefined;
}

/** A JSON-RPC reply, as the tests read it. */
interface Rpc {
  readonly result: unknown;
  readonly error?: { readonly message: string } | undefined;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function partOf(value: unknown): Part {
  if (!isObject(value) || typeof value.type !== "string") {
    return { type: "none" };
  }
  return {
    type: value.type,
    ...(typeof value.text === "string" ? { text: value.text } : {}),
    ...(typeof value.mimeType === "string" ? { mimeType: value.mimeType } : {}),
  };
}

function rawOf(value: unknown): Raw {
  if (!isObject(value)) {
    return { content: [] };
  }
  return {
    content: Array.isArray(value.content) ? value.content.map(partOf) : [],
    ...(typeof value.isError === "boolean" ? { isError: value.isError } : {}),
  };
}

function rpcOf(value: unknown): Rpc {
  if (!isObject(value)) {
    return { result: undefined };
  }
  return {
    result: value.result,
    ...(isObject(value.error) && typeof value.error.message === "string"
      ? { error: { message: value.error.message } }
      : {}),
  };
}

/** The `yuki-computer` server of a session, when it was served one. */
function computerOf(turn: ScriptedTurn): Served | undefined {
  const server = turn.options.mcpServers?.find(
    (one) => one.name === YUKI_COMPUTER_MCP_NAME,
  );
  return server !== undefined && "url" in server ? server : undefined;
}

/** One call to a session's tool server, by the real MCP contract. */
async function rpc(
  server: Served,
  method: string,
  params: Record<string, unknown>,
): Promise<Rpc> {
  const response = await fetch(server.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...server.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  return rpcOf(body);
}

async function call(
  server: Served,
  name: string,
  args: Record<string, unknown>,
): Promise<Raw> {
  const reply = await rpc(server, "tools/call", { name, arguments: args });
  if (reply.error !== undefined) {
    throw new Error(reply.error.message);
  }
  return rawOf(reply.result);
}

/** The JSON a tool's first text block carries. */
function payload(result: Raw): Record<string, unknown> {
  const text = result.content.find((part) => part.type === "text")?.text ?? "";
  return fieldOf(JSON.parse(text));
}

/** The tool names a `tools/list` reply carries. */
function listedOf(value: unknown): string[] {
  if (!isObject(value) || !Array.isArray(value.tools)) {
    return [];
  }
  return value.tools.flatMap((one) =>
    isObject(one) && typeof one.name === "string" ? [one.name] : [],
  );
}

/** The instructions an `initialize` reply carries. */
function instructionsOf(value: unknown): string {
  return isObject(value) && typeof value.instructions === "string"
    ? value.instructions
    : "";
}

/** The state a page holds of the target. */
function stateOf(world: World): Record<string, unknown> | undefined {
  const sections: unknown = world.client.state().targets.computerUse?.sections;
  return isObject(sections) ? sections : undefined;
}

/** The computer use status a page holds of the target. */
const statusOf = (world: World): Record<string, unknown> =>
  fieldOf(stateOf(world)?.status);

/** `allow_once` with a code: the contract's codes are what the card offers and what goes back. */
const allowOnce = (proof: string): InboxResponse => ({
  kind: "selection",
  selections: ["allow_once"],
  proof,
});

/** The card's three answers, as the contract lists them. */
const DECISIONS = ["allow_once", "allow_always", "refuse"];

/** The `computerUse.*` operations a Mac with a helper declares, in the order a client lists them. */
const SEVEN = [
  "computerUse.pause",
  "computerUse.requestPermission",
  "computerUse.resume",
  "computerUse.revokeApp",
  "computerUse.setApproval",
  "computerUse.setEnabled",
  "computerUse.status",
];

/** The helper as a test hands it to the host, on a scratch directory: the stand-in, spoken to quickly. */
const HELPER_OPTIONS = {
  platform: "darwin",
  helper: FAKE_HELPER,
  timings: QUICK,
} as const;

/** A code that is not the card's, whatever the card's is. */
const other = (code: string): string => (code === "0000" ? "1111" : "0000");

/** The helper's action log under the host's directory: what was really sent. */
const actions = (dataDir: string): Record<string, unknown>[] =>
  jsonLines(join(dataDir, "computer-use", "helper", "actions.jsonl"));

/** What the inbox lists as questions, with the computer use ones among them. */
function questions(world: World): InteractionView[] {
  return section<InteractionView[]>(world.client, "inbox", "list") ?? [];
}

const approvals = (world: World): InteractionView[] =>
  questions(world).filter((one) => one.computerUse !== undefined);

const firstReply = (sent: { replies: { id: string }[] }): string =>
  defined(sent.replies[0], "a reply").id;

async function page(world: World, id: string): Promise<BoardTaskDetail> {
  world.client.wire.subscribe(`tasks.${id}`);
  await until(
    () =>
      section<TaskDetailSections["task"]>(
        world.client,
        `tasks.${id}`,
        "task",
      ) !== undefined,
    `the page of ${id}`,
  );
  return defined(
    section<TaskDetailSections["task"]>(world.client, `tasks.${id}`, "task"),
    "the task's page",
  );
}

/**
 * A model that, each turn, calls `computer_click` on Notes and says what came back. What each
 * turn was served, and what each click answered, is kept for the test; `hang` keeps the turn
 * going after its click, until it is stopped.
 */
function clicker(hang = false) {
  const clicks: Raw[] = [];
  const turns: {
    input: string;
    servers: readonly string[];
    disallowed: readonly string[];
  }[] = [];
  let listed: string[] = [];
  let instructions = "";
  const turn: Turn = async (scripted) => {
    const server = computerOf(scripted);
    turns.push({
      input: scripted.input,
      servers: (scripted.options.mcpServers ?? []).map((one) => one.name),
      disallowed: scripted.options.disallowedTools ?? [],
    });
    if (server === undefined) {
      scripted.say("no computer tools");
      return;
    }
    if (listed.length === 0) {
      const names = await rpc(server, "tools/list", {});
      listed = listedOf(names.result);
      const init = await rpc(server, "initialize", {});
      instructions = instructionsOf(init.result);
    }
    const result = await call(server, "computer_click", {
      bundleId: "com.example.notes",
      ref: "e1",
    });
    clicks.push(result);
    scripted.say(
      `click ${String(clicks.length)}: ${String(payload(result).status)}`,
    );
    if (hang) {
      const stopped = Promise.withResolvers<void>();
      scripted.signal.addEventListener("abort", () => {
        stopped.resolve();
      });
      await stopped.promise;
    }
  };
  return {
    turn,
    clicks,
    /** The servers of the turn whose input says `token`, and what it was told to leave alone. */
    served: (token: string) =>
      turns.findLast((one) => one.input.includes(token)),
    names: () => listed,
    instructions: () => instructions,
  };
}

/** Wait until a chat's replies all ended, and there are at least `count` of them. */
async function repliesEnded(
  world: World,
  conversationId: string,
  count: number,
): Promise<void> {
  await until(
    () => {
      const replies = world
        .timeline(conversationId)
        .filter((row) => row.author === "agent");
      return (
        replies.length >= count && replies.every((row) => row.status === "done")
      );
    },
    `${String(count)} replies of ${conversationId} to be done`,
  );
}

/** What a tool's text blocks say. */
const textOf = (result: Raw): string =>
  result.content.map((part) => part.text ?? "").join("\n");

/**
 * A model that, each turn, calls `computer_click` on Notes and then asks the `yuki` server for
 * everything it will tell: the inbox, the board, each task it finds there, whole. What each
 * answered is kept, for a test that looks for a proof code in none of it.
 */
function reader() {
  const clicks: Raw[] = [];
  const reads: string[] = [];
  /** How much had been read as each turn ended, for a test that waits for a turn to be over. */
  const ended: number[] = [];
  const turn: Turn = async (scripted) => {
    const yuki = scripted.options.mcpServers?.find(
      (one) => one.name === "yuki",
    );
    const computer = computerOf(scripted);
    if (computer !== undefined) {
      clicks.push(
        await call(computer, "computer_click", {
          bundleId: "com.example.notes",
          ref: "e1",
        }),
      );
    }
    if (yuki === undefined || !("url" in yuki)) {
      scripted.say("no yuki tools");
      return;
    }
    const list = await call(yuki, "list_tasks", { scope: "all" });
    reads.push(textOf(list));
    for (const [name, args] of [
      ["list_inbox", {}],
      ["list_inbox", { view: "unread" }],
      ["list_inbox", { kind: "question" }],
      ["inbox_unread", {}],
      ["list_tasks", { view: "open" }],
      ["list_tasks", { scope: "all", include_closed: true }],
      ["list_projects", {}],
      ["list_agents", {}],
    ] as const) {
      reads.push(textOf(await call(yuki, name, args)));
    }
    for (const number of [...textOf(list).matchAll(/#(\d+)/gu)].map(
      (one) => one[1] ?? "",
    )) {
      reads.push(
        textOf(await call(yuki, "get_task", { task: `#${number}` })),
        textOf(
          await call(yuki, "get_task", { task: `#${number}`, detail: "full" }),
        ),
      );
    }
    ended.push(reads.length);
    scripted.say(`read ${String(reads.length)}`);
  };
  return { turn, clicks, reads, ended };
}

/** That no proof code, nor the word, is in what the agent was told. */
function noProof(reads: readonly string[], codes: readonly string[]): void {
  const all = reads.join("\n");
  expect(reads.length).toBeGreaterThan(8);
  for (const code of codes) {
    expect(code).toMatch(/^\d{4}$/u);
    expect(all, `the code ${code}`).not.toContain(code);
  }
  expect(all).not.toMatch(/proof/iu);
}

/** A host on a Mac with the helper, with the switch on and the inbox followed. */
async function switchedOn(model: { readonly turn: Turn }) {
  vi.stubEnv("YUKI_TEST_HELPER", JSON.stringify(HELPER));
  const world = await World.start({
    runtimes: registryOf(runtimeOf("claude", model.turn)),
    timer: false,
    computerUse: {
      platform: "darwin",
      helper: FAKE_HELPER,
      timings: QUICK,
      system: recordingSystem(),
    },
  });
  const { proofCode } = await world.call<ComputerUseStatus>(
    "computerUse",
    "status",
  );
  await world.call("computerUse", "setEnabled", {
    enabled: true,
    proof: proofCode,
  });
  await world.follow("inbox");
  const agent = await world.agent("Ada");
  const { project } = await world.project();
  return { world, agent, project };
}

describe("computer use over a real host", () => {
  afterEach((): void => {
    vi.unstubAllEnvs();
  });

  it("declares nothing off a Mac, and serves no session the tools", async () => {
    const model = clicker();
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", model.turn)),
      timer: false,
    });
    try {
      expect(world.ops().filter((op) => op.startsWith("computerUse."))).toEqual(
        [],
      );
      expect(world.client.state().targets.computerUse).toBeUndefined();
      const agent = await world.agent("Ada");
      const { project } = await world.project();
      const chat = await world.workerChat(project.id, agent.id);
      const sent = await world.send({
        conversationId: chat.id,
        text: "off a Mac",
      });
      await world.settled(chat.id, firstReply(sent), "done");
      // The bridge and the browser's, as on any host; no computer use.
      expect(model.served("off a Mac")?.servers).toEqual([
        "yuki",
        "yuki-browser",
      ]);
      expect(model.clicks).toEqual([]);
    } finally {
      await world.stop();
    }
  });

  it("on a Mac without the helper, declares the status alone and says the helper is missing", async () => {
    const model = clicker();
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", model.turn)),
      timer: false,
      computerUse: {
        platform: "darwin",
        helper: "/nonexistent/Yuki Computer Use.app",
      },
    });
    try {
      expect(world.ops().filter((op) => op.startsWith("computerUse."))).toEqual(
        ["computerUse.status"],
      );
      await world.follow("computerUse");
      expect(stateOf(world)?.status).toMatchObject({
        helper: "missing",
        enabled: false,
        problem: "helper_missing",
      });
      expect(stateOf(world)?.apps).toEqual([]);
      const agent = await world.agent("Ada");
      const { project } = await world.project();
      const chat = await world.workerChat(project.id, agent.id);
      const sent = await world.send({
        conversationId: chat.id,
        text: "no helper",
      });
      await world.settled(chat.id, firstReply(sent), "done");
      expect(model.served("no helper")?.servers).toEqual([
        "yuki",
        "yuki-browser",
      ]);
    } finally {
      await world.stop();
    }
  });

  it("does not start the helper with the host, nor for a session, while the switch is off", async () => {
    vi.stubEnv("YUKI_TEST_HELPER", JSON.stringify(HELPER));
    const model = clicker();
    const system = recordingSystem();
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", model.turn)),
      timer: false,
      computerUse: { ...HELPER_OPTIONS, system },
    });
    try {
      await world.follow("computerUse");
      expect(stateOf(world)?.status).toMatchObject({
        helper: "idle",
        enabled: false,
        permissions: null,
        problem: null,
      });
      const agent = await world.agent("Ada");
      const { project } = await world.project();
      const chat = await world.workerChat(project.id, agent.id);
      const sent = await world.send({
        conversationId: chat.id,
        text: "switch off",
      });
      await world.settled(chat.id, firstReply(sent), "done");
      // A session that may not use the tools is served none, and starts nothing for them.
      expect(model.served("switch off")?.servers).toEqual([
        "yuki",
        "yuki-browser",
      ]);
      expect(model.clicks).toEqual([]);
      expect(system.spawned).toEqual([]);
    } finally {
      await world.stop();
    }
  });

  it("starts the helper for the first session that may use its tools, which waits for its handshake", async () => {
    vi.stubEnv("YUKI_TEST_HELPER", JSON.stringify(HELPER));
    const model = clicker();
    // A first host on the directory turns the switch on, as a person does, and goes.
    const firstSystem = recordingSystem();
    const first = await World.start({
      runtimes: registryOf(runtimeOf("claude", model.turn)),
      timer: false,
      computerUse: { ...HELPER_OPTIONS, system: firstSystem },
    });
    const { proofCode } = await first.call<ComputerUseStatus>(
      "computerUse",
      "status",
    );
    await first.call("computerUse", "setEnabled", {
      enabled: true,
      proof: proofCode,
    });
    await until(
      () => firstSystem.spawned.length === 1,
      "the first host's helper to be started",
    );
    await first.halt();
    // The host starts again on the same directory, with the switch already on: the helper is
    // not started with it.
    const system = recordingSystem();
    const world = await World.start({
      dataDir: first.dataDir,
      runtimes: registryOf(runtimeOf("claude", model.turn)),
      timer: false,
      computerUse: { ...HELPER_OPTIONS, system },
    });
    try {
      await world.follow("computerUse");
      expect(statusOf(world).enabled).toBe(true);
      expect(statusOf(world).helper).toBe("idle");
      expect(system.spawned).toEqual([]);
      const agent = await world.agent("Ada");
      const { project } = await world.project();
      const chat = await world.workerChat(project.id, agent.id);
      const sent = await world.send({
        conversationId: chat.id,
        text: "first session",
      });
      await world.settled(chat.id, firstReply(sent), "done");
      // The session that may use the tools is given them, and the helper was started for it
      // first: the tools are what its handshake says it can do.
      expect(system.spawned).toHaveLength(1);
      expect(model.served("first session")?.servers).toEqual([
        "yuki",
        "yuki-browser",
        YUKI_COMPUTER_MCP_NAME,
      ]);
      expect(model.names()).toEqual([...COMPUTER_MCP_TOOL_NAMES]);
      expect(statusOf(world).helper).toBe("ok");
    } finally {
      await world.stop();
    }
    // The host's stop stopped the helper it had started: nothing is left running.
    expect(system.pidOf(helperPaths(world.dataDir).socket)).toBeUndefined();
  });

  it("with the helper: seven operations at once, the state, the switch behind the code, tools for Workers and none for Leaders", async () => {
    vi.stubEnv("YUKI_TEST_HELPER", JSON.stringify(HELPER));
    const model = clicker();
    const system = recordingSystem();
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", model.turn),
        runtimeOf("codex", model.turn),
      ),
      timer: false,
      computerUse: { ...HELPER_OPTIONS, system },
    });
    try {
      // The host is up on a Mac that has the helper, and has not started it: the operations
      // that need one are there all the same, before anything was asked of it.
      expect(system.spawned).toEqual([]);
      expect(world.ops().filter((op) => op.startsWith("computerUse."))).toEqual(
        SEVEN,
      );
      await world.follow("computerUse");
      // A person opens the page: the helper is there, waiting, and is started for them.
      const before = await world.call<ComputerUseStatus>(
        "computerUse",
        "status",
      );
      expect(before).toMatchObject({
        helper: "idle",
        helperProtocol: null,
        enabled: false,
        approval: "ask",
        paused: false,
        permissions: null,
        problem: null,
      });
      expect(before.proofCode).toMatch(/^\d{4}$/u);
      await until(
        () => statusOf(world).helper === "ok",
        "the helper to come up for the page",
      );
      expect(system.spawned).toHaveLength(1);
      const ready = await world.call<ComputerUseStatus>(
        "computerUse",
        "status",
      );
      expect(ready).toMatchObject({
        helper: "ok",
        helperProtocol: 1,
        problem: null,
        permissions: { accessibility: true, screenRecording: true },
      });
      // The code the page read before the helper came up is still the one.
      expect(ready.proofCode).toBe(before.proofCode);
      // Turning it on is a person's: the code on the page, and the one that counts now.
      await refused(
        world.call("computerUse", "setEnabled", { enabled: true }),
        "proof_required",
      );
      await refused(
        world.call("computerUse", "setEnabled", {
          enabled: true,
          proof: other(before.proofCode),
        }),
        "proof_wrong",
      );
      const on = await world.call<ComputerUseStatus>(
        "computerUse",
        "setEnabled",
        { enabled: true, proof: before.proofCode },
      );
      expect(on.enabled).toBe(true);
      await until(
        () => statusOf(world).enabled === true,
        "the state to follow the switch",
      );
      // Off again needs no code. The page's code is one for the host's life: asked for again,
      // the status answers the one shown before, the state pushes the same, and it still counts.
      const off = await world.call<ComputerUseStatus>(
        "computerUse",
        "setEnabled",
        {
          enabled: false,
        },
      );
      expect(off.enabled).toBe(false);
      const again = await world.call<ComputerUseStatus>(
        "computerUse",
        "status",
      );
      expect(again.proofCode).toBe(before.proofCode);
      await until(
        () => statusOf(world).proofCode === before.proofCode,
        "the state to hold the same code",
      );
      const back = await world.call<ComputerUseStatus>(
        "computerUse",
        "setEnabled",
        {
          enabled: true,
          proof: before.proofCode,
        },
      );
      expect(back.enabled).toBe(true);
      // A page that looks again does not start a second helper.
      await world.call<ComputerUseStatus>("computerUse", "status");
      expect(system.spawned).toHaveLength(1);

      const agent = await world.agent("Ada");
      const { project } = await world.project();
      const chat = await world.workerChat(project.id, agent.id);
      const sent = await world.send({
        conversationId: chat.id,
        text: "WORKER",
      });
      await world.settled(chat.id, firstReply(sent), "done");
      // The bridge, the browser's and this one; each lists its own tools.
      expect(model.served("WORKER")?.servers).toEqual([
        "yuki",
        "yuki-browser",
        YUKI_COMPUTER_MCP_NAME,
      ]);
      expect(model.names()).toEqual([...COMPUTER_MCP_TOOL_NAMES]);
      expect(model.instructions()).toContain(
        "Never try to bring the target to the front",
      );
      expect(model.instructions()).toContain("end your turn");

      // The global Leader's session is served none, and is told to leave them alone.
      const { globalLeader } = await world.call<{
        globalLeader: { conversationId: string };
      }>("conversations", "ensureGlobalLeader", { agentId: agent.id });
      await world.follow(`conversations.${globalLeader.conversationId}`);
      const led = await world.send({
        conversationId: globalLeader.conversationId,
        text: "LEADER",
      });
      await world.settled(globalLeader.conversationId, firstReply(led), "done");
      expect(model.served("LEADER")?.servers).toEqual(["yuki"]);
      expect(model.served("LEADER")?.disallowed).toContain(
        `mcp__${YUKI_COMPUTER_MCP_NAME}`,
      );
      expect(actions(world.dataDir)).toEqual([]);
    } finally {
      await world.stop();
    }
  });

  it("asks a person before the first action in a chat, acts in the turn their answer starts, and asks again after", async () => {
    const model = clicker();
    const { world, agent, project } = await switchedOn(model);
    try {
      const chat = await world.workerChat(project.id, agent.id);

      // The tool returns at once, as a normal result: nothing was sent, and the person is asked.
      const first = await world.send({
        conversationId: chat.id,
        text: "Click Save in Notes.",
      });
      await world.settled(chat.id, firstReply(first), "done");
      expect(model.clicks).toHaveLength(1);
      const asked = defined(model.clicks[0], "the first click");
      expect(asked.isError).not.toBe(true);
      expect(payload(asked)).toMatchObject({
        status: "awaiting_approval",
        app: {
          appName: "Notes",
          bundleId: "com.example.notes",
          signer: "EXAMPLETEAM12",
        },
      });
      expect(String(payload(asked).advice)).toContain("end your turn");
      await until(() => approvals(world).length === 1, "the card in the inbox");
      const card = defined(approvals(world)[0], "the card");
      expect(card).toMatchObject({
        status: "pending",
        conversationId: chat.id,
        agentId: agent.id,
        options: DECISIONS,
        computerUse: {
          tool: "computer_click",
          bundleId: "com.example.notes",
          appName: "Notes",
          signer: "EXAMPLETEAM12",
        },
      });
      const code = card.computerUse?.proofCode ?? "";
      expect(code).toMatch(/^\d{4}$/u);
      // No tool of the agent's shows the code.
      expect(JSON.stringify(model.clicks)).not.toContain(code);
      expect(actions(world.dataDir)).toEqual([]);

      // A wrong code, or none, is refused with a code of its own and settles nothing: the card
      // waits as it was. The right one is carried into the chat, and the turn it starts acts.
      const wrongCode = allowOnce(other(code));
      await refused(
        world.call("inbox", "answer", { id: card.id, response: wrongCode }),
        "proof_wrong",
      );
      const noCode: InboxResponse = {
        kind: "selection",
        selections: ["allow_always"],
      };
      await refused(
        world.call("inbox", "answer", { id: card.id, response: noCode }),
        "proof_required",
      );
      await until(
        () => approvals(world).length === 1,
        "the card to still be waiting",
      );
      expect(approvals(world)[0]).toMatchObject({
        id: card.id,
        status: "pending",
        answer: null,
      });
      expect(actions(world.dataDir)).toEqual([]);
      const right = await world.call<InboxResults["answer"]>(
        "inbox",
        "answer",
        {
          id: card.id,
          response: allowOnce(code),
        },
      );
      expect(right.answered).toBe(true);
      await until(
        () => model.clicks.length === 2,
        "the turn the answer starts to click again",
      );
      const acted = defined(model.clicks[1], "the second click");
      const said = payload(acted);
      expect(said).toMatchObject({ status: "done", replayed: false });
      expect(fieldOf(said.result)).toMatchObject({
        verification: { state: "verified" },
      });
      expect(fieldOf(said.after)).toMatchObject({ elements: 2 });
      expect(
        acted.content.some(
          (part) => part.type === "image" && part.mimeType === "image/png",
        ),
      ).toBe(true);
      await repliesEnded(world, chat.id, 2);
      const timeline = world.timeline(chat.id);
      const decision = timeline.find(
        (row) =>
          row.author === "user" &&
          row.text.startsWith("The user allowed operating"),
      );
      expect(decision?.text).toBe(
        'The user allowed operating "Notes" (com.example.notes, signed by EXAMPLETEAM12) for this turn. Go on with what you needed it for.',
      );
      expect(decision?.mentions).toEqual([agent.id]);
      expect(
        actions(world.dataDir)
          .filter((one) => one.kind === "begin")
          .map((one) => one.method),
      ).toEqual(["click"]);
      expect(
        approvals(world).filter((one) => one.status === "pending"),
      ).toEqual([]);

      // `allow_once` was for that turn: another turn asks again.
      const third = await world.send({
        conversationId: chat.id,
        text: "And once more.",
      });
      await world.settled(chat.id, firstReply(third), "done");
      expect(model.clicks).toHaveLength(3);
      expect(
        payload(defined(model.clicks[2], "the third click")),
      ).toMatchObject({ status: "awaiting_approval" });
      // Refusing loosens nothing, so it needs no code; the decision is the user's words again.
      const again = defined(
        approvals(world).find((one) => one.status === "pending"),
        "the second card",
      );
      const refusedAnswer = await world.call<InboxResults["answer"]>(
        "inbox",
        "answer",
        {
          id: again.id,
          response: { kind: "selection", selections: ["refuse"] },
        },
      );
      expect(refusedAnswer.answered).toBe(true);
      await repliesEnded(world, chat.id, 4);
      expect(
        world
          .timeline(chat.id)
          .some(
            (row) =>
              row.author === "user" &&
              row.text.startsWith('The user did not allow operating "Notes"'),
          ),
      ).toBe(true);
      expect(
        actions(world.dataDir).filter((one) => one.kind === "begin"),
      ).toHaveLength(1);
    } finally {
      await world.stop();
    }
  });

  it("drops the card when the turn that asked is stopped", async () => {
    const model = clicker(true);
    const { world, agent, project } = await switchedOn(model);
    try {
      const chat = await world.workerChat(project.id, agent.id);
      const sent = await world.send({
        conversationId: chat.id,
        text: "Click, then keep going.",
      });
      const reply = firstReply(sent);
      await until(() => approvals(world).length === 1, "the card in the inbox");
      const card = defined(approvals(world)[0], "the card");
      expect(card.replyId).toBe(reply);
      await world.call("conversations", "stop", { conversationId: chat.id });
      await world.settled(chat.id, reply, "stopped");
      await until(
        () => approvals(world).every((one) => one.status !== "pending"),
        "the card to be dropped",
      );
      const late = await world.call<InboxResults["answer"]>("inbox", "answer", {
        id: card.id,
        response: {
          kind: "selection",
          selections: ["allow_always"],
          proof: card.computerUse?.proofCode,
        },
      });
      // Over is over: said so as `answered: false`, not as a refusal about the code.
      expect(late.answered).toBe(false);
      expect(actions(world.dataDir)).toEqual([]);
    } finally {
      await world.stop();
    }
  });

  it("shows the agent no proof through any of the yuki tools, for a card in a chat or on a task", async () => {
    const model = reader();
    const { world, agent, project } = await switchedOn(model);
    try {
      const settings = await world.call<ComputerUseStatus>(
        "computerUse",
        "status",
      );

      // On a task first: its question is the task's own row, which the board's tools do read,
      // and a run that asked one is held until it is answered, so the reading is done elsewhere.
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Click Save",
              description: "Click Save in Notes, then look around.",
              assignee: agent.id,
            },
          ],
        },
      );
      const task = defined(tasks[0], "the task");
      await until(
        () => approvals(world).some((one) => one.taskId === task.id),
        "the task's question in the inbox",
      );
      const taskCode =
        approvals(world).find((one) => one.taskId === task.id)?.computerUse
          ?.proofCode ?? "";
      expect(actions(world.dataDir)).toEqual([]);

      // Then in a chat, where the card is the host's own and the turn goes on after the click:
      // the model asks the `yuki` server for everything it will tell.
      const chat = await world.workerChat(project.id, agent.id);
      const sent = await world.send({
        conversationId: chat.id,
        text: "Click Save in Notes, then look around.",
      });
      await world.settled(chat.id, firstReply(sent), "done");
      await until(() => model.ended.length === 1, "the chat's turn to end");
      await until(() => approvals(world).length === 2, "the chat's card too");
      const chatCode =
        approvals(world).find((one) => one.conversationId === chat.id)
          ?.computerUse?.proofCode ?? "";
      expect(model.clicks).toHaveLength(2);
      // The board's tools read the task whole: its question is among what they said.
      expect(model.reads.join("\n")).toContain("Click Save");
      noProof(model.reads, [chatCode, taskCode, settings.proofCode]);
      expect(actions(world.dataDir)).toEqual([]);
    } finally {
      await world.stop();
    }
  });

  it("asks through the task's question, and the answer goes onto the task", async () => {
    const model = clicker();
    const { world, agent, project } = await switchedOn(model);
    try {
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Click Save",
              description: "Click Save in Notes.",
              assignee: agent.id,
            },
          ],
        },
      );
      const task = defined(tasks[0], "the task");
      await until(() => model.clicks.length === 1, "the task's run to click");
      expect(
        payload(defined(model.clicks[0], "the first click")),
      ).toMatchObject({ status: "awaiting_approval" });
      await until(
        () => approvals(world).some((one) => one.taskId === task.id),
        "the task's question in the inbox",
      );
      const card = defined(
        approvals(world).find((one) => one.taskId === task.id),
        "the task's card",
      );
      expect(card).toMatchObject({
        status: "pending",
        computerUse: { tool: "computer_click", bundleId: "com.example.notes" },
      });
      expect(actions(world.dataDir)).toEqual([]);

      await refused(
        world.call("inbox", "answer", {
          id: card.id,
          response: {
            kind: "selection",
            selections: ["allow_once"],
            proof: other(card.computerUse?.proofCode ?? ""),
          },
        }),
        "proof_wrong",
      );
      expect(approvals(world).find((one) => one.id === card.id)?.status).toBe(
        "pending",
      );
      const right = await world.call<InboxResults["answer"]>(
        "inbox",
        "answer",
        {
          id: card.id,
          response: {
            kind: "selection",
            selections: ["allow_once"],
            proof: card.computerUse?.proofCode,
          },
        },
      );
      expect(right.answered).toBe(true);
      await until(
        () => model.clicks.length === 2,
        "the run the answer wakes to click again",
      );
      expect(
        payload(defined(model.clicks[1], "the second click")),
      ).toMatchObject({ status: "done" });
      expect(
        actions(world.dataDir).filter((one) => one.kind === "begin"),
      ).toHaveLength(1);
      // The decision is on the task, as the user's words.
      const detail = await page(world, task.id);
      const execution = defined(
        detail.executionConversationId,
        "the task's execution conversation",
      );
      world.client.wire.subscribe(`conversations.${execution}`);
      await until(
        () =>
          world
            .timeline(execution)
            .some(
              (row) =>
                row.author === "user" &&
                row.text.startsWith('The user allowed operating "Notes"') &&
                row.text.endsWith(
                  "for this turn. Go on with what you needed it for.",
                ),
            ),
        "the decision on the task",
      );
    } finally {
      await world.stop();
    }
  });
});
