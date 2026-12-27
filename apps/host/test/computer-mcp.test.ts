/**
 * The `yuki-computer` tools as the model sees them (`src/mcp/computer.ts`): their names, the
 * rules they are told, what each validates, and what comes back. A call that needs a person
 * comes back at once as a normal result saying so; one that did not go through is an error with
 * the helper's own code; and the proof a person types is in none of it.
 */
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Refusal } from "@yuki/host-core/wire";
import {
  COMPUTER_MCP_INSTRUCTIONS,
  COMPUTER_MCP_SERVER,
  COMPUTER_MCP_TOOL_NAMES,
  computerMcpTools,
  type ComputerMcpToolDeps,
  serveComputerMcpTools,
} from "../src/mcp/computer";
import { COMPUTER_ENABLED_KEY } from "../src/computer";
import { helperPaths } from "../src/computer/helper-link";
import {
  computer,
  cleaned,
  defined,
  NOTES,
  SETTINGS_APP,
  settingsStore,
  field,
  fieldOf,
  jsonLines,
} from "./computer-fixture";

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

afterEach(() => vi.unstubAllEnvs());

/** A served session with the helper behind it, and the chats the questions go to. */
async function served(
  options: { enabled?: boolean; approval?: "ask" | "auto" } = {},
) {
  const store = settingsStore();
  store.settings.set(COMPUTER_ENABLED_KEY, options.enabled ?? true);
  const made = computer(store.settings, { apps: [NOTES, SETTINGS_APP] });
  const send = vi.fn(async () => undefined);
  made.computer.approvals.attachChats({
    writingIn: () => "reply-1",
    replyStatus: () => "working",
    conversationLive: () => true,
    send,
  });
  if (options.approval === "auto") {
    made.computer.setApproval({
      approval: "auto",
      proof: made.computer.status().proofCode,
    });
  }
  await made.computer.connect();
  const deps: ComputerMcpToolDeps = {
    computer: made.computer,
    session: made.computer.session(
      {
        sessionId: "s1",
        agentId: "a1",
        conversationId: "c1",
        taskId: null,
        clientId: "session:s1",
      },
      () => "reply-1",
      () => "c1",
    ),
    owner: () => ({ conversationId: "c1" }),
    isLeader: () => false,
    local: () => true,
  };
  const close = async (): Promise<void> => {
    await cleaned([made.dataDir], made.computer.dispose());
    store.db.close();
  };
  return { ...made, deps, send, close, store };
}

interface Block {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}
interface Answer {
  content: Block[];
  isError?: boolean;
}

const call = async (
  tools: ReturnType<typeof computerMcpTools>,
  name: string,
  input: Record<string, unknown>,
): Promise<Answer> => {
  const tool = tools.find((one) => one.name === name);
  if (tool === undefined) {
    throw new Error(`${name} is not served`);
  }
  const result = await tool.handler(input, {
    signal: new AbortController().signal,
  });
  if (typeof result === "string") {
    return { content: [{ type: "text", text: result }] };
  }
  return {
    content: [...result.content],
    ...(result.isError === undefined ? {} : { isError: result.isError }),
  };
};

const json = (answer: Answer): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(
    answer.content.find((one) => one.type === "text")?.text ?? "{}",
  );
  return fieldOf(parsed);
};

describe("the tools", () => {
  it("are the eight, under the server's name, and say the rules to the model", async () => {
    const rig = await served();
    try {
      const tools = computerMcpTools(rig.deps);
      expect(tools.map((one) => one.name)).toEqual([
        ...COMPUTER_MCP_TOOL_NAMES,
      ]);
      expect(COMPUTER_MCP_SERVER).toBe("yuki-computer");
      for (const rule of [
        "Call computer_state first",
        "Never try to bring the target to the front",
        "do not work around it",
        "do not retry",
        "Never type into or set a password or secure field",
        "status awaiting_approval",
        "end your turn",
      ]) {
        expect(COMPUTER_MCP_INSTRUCTIONS, rule).toContain(rule);
      }
      // No tool takes a clientId, and every schema closes the door on anything else.
      for (const tool of tools) {
        expect(tool.inputSchema).toMatchObject({
          type: "object",
          additionalProperties: false,
        });
      }
      expect(JSON.stringify(tools.map((one) => one.inputSchema))).not.toContain(
        "clientId",
      );
    } finally {
      await rig.close();
    }
  });

  it("list the apps and read a window with its picture", async () => {
    const rig = await served({ approval: "auto" });
    try {
      const tools = computerMcpTools(rig.deps);
      expect(json(await call(tools, "computer_apps", {}))).toEqual({
        apps: [NOTES, SETTINGS_APP],
      });
      const state = await call(tools, "computer_state", {
        bundleId: "com.example.notes",
      });
      expect(state.isError).toBeUndefined();
      expect(state.content[0]?.type).toBe("text");
      const read = fieldOf(JSON.parse(state.content[0]?.text ?? "{}"));
      expect(read).toMatchObject({
        pid: 501,
        windowId: 9001,
        windowTitle: "Todo",
        axStatus: "populated",
        screenshot: { mime: "image/png", width: 1, height: 1 },
      });
      expect(String(read.tree)).toContain("[e1]");
      expect(state.content[1]).toEqual({
        type: "image",
        data: PNG_1X1,
        mimeType: "image/png",
      });
      const bare = await call(tools, "computer_state", {
        bundleId: "com.example.notes",
        screenshot: false,
      });
      expect(bare.content).toHaveLength(1);
      // Reading an app nobody allowed is a question, not a read.
      const forbidden = await call(tools, "computer_state", {
        bundleId: "com.apple.systempreferences",
      });
      expect(forbidden.isError).toBe(true);
      expect(json(forbidden).error).toBe("forbidden_target");
    } finally {
      await rig.close();
    }
  });

  it("come back at once, as a normal result, when a person is asked", async () => {
    const rig = await served();
    try {
      const tools = computerMcpTools(rig.deps);
      const answer = await call(tools, "computer_click", {
        bundleId: "com.example.notes",
        ref: "e1",
      });
      expect(answer.isError).toBeUndefined();
      const said = json(answer);
      expect(said).toMatchObject({
        status: "awaiting_approval",
        app: {
          appName: "Notes",
          bundleId: "com.example.notes",
          signer: "EXAMPLETEAM12",
        },
      });
      expect(String(said.advice)).toContain("Tell them and end your turn");
      // The question is waiting, with its code, for the client alone.
      const pending = rig.computer.approvals.pending();
      expect(pending).toHaveLength(1);
      expect(pending[0]?.computerUse).toMatchObject({ tool: "computer_click" });
      expect(pending[0]?.computerUse?.proofCode).toMatch(/^\d{4}$/u);
      // No reading of a target nobody allowed went to the helper as an action.
      const asked = readRequests(rig.dataDir).map((one) => one.method);
      expect(asked).not.toContain("click");
      expect(asked).not.toContain("state");
    } finally {
      await rig.close();
    }
  });

  it("act once allowed, and bring the window after it", async () => {
    const rig = await served({ approval: "auto" });
    try {
      const tools = computerMcpTools(rig.deps);
      const click = await call(tools, "computer_click", {
        bundleId: "com.example.notes",
        ref: "e1",
      });
      expect(click.isError).toBeUndefined();
      expect(json(click)).toMatchObject({
        status: "done",
        result: {
          ref: "e1",
          delivery: "ax",
          verification: { state: "verified" },
        },
        replayed: false,
        after: {
          pid: 501,
          screenshot: { mime: "image/png" },
        },
      });
      const after = field(json(click), "after");
      expect(String(after.tree)).toContain("[e2]");
      expect(click.content[1]).toMatchObject({
        type: "image",
        mimeType: "image/png",
      });
      const bare = await call(tools, "computer_type", {
        bundleId: "com.example.notes",
        ref: "e2",
        text: "hello",
        screenshot: false,
      });
      expect(json(bare).status).toBe("done");
      expect(bare.content).toHaveLength(1);
      expect(json(bare).after).toBeUndefined();
      const set = await call(tools, "computer_set", {
        bundleId: "com.example.notes",
        ref: "e1",
        value: true,
      });
      expect(json(set).status).toBe("done");
      const scroll = await call(tools, "computer_scroll", {
        bundleId: "com.example.notes",
        ref: "e1",
        direction: "up",
        pages: 2,
      });
      expect(json(scroll).status).toBe("done");
      const launch = await call(tools, "computer_launch", {
        bundleId: "com.example.notes",
      });
      expect(json(launch)).toMatchObject({
        status: "done",
        launch: { pid: 501, launched: false },
      });
    } finally {
      await rig.close();
    }
  });

  it("say a chord that is suppressed, and never send one that quits or shuts down", async () => {
    const rig = await served({ approval: "auto" });
    try {
      const tools = computerMcpTools(rig.deps);
      const pressed = await call(tools, "computer_key", {
        bundleId: "com.example.notes",
        combo: "cmd+s",
      });
      expect(json(pressed).status).toBe("done");
      const suppressed = await call(tools, "computer_key", {
        bundleId: "com.example.notes",
        combo: "cmd+shift+k",
        screenshot: false,
      });
      expect(json(suppressed)).toMatchObject({
        status: "not_delivered",
        result: { delivery: "suppressed" },
      });
      for (const chord of [
        "cmd+q",
        "ctrl+cmd+q",
        "cmd+opt+esc",
        "ctrl+cmd+power",
      ]) {
        const refused = await call(tools, "computer_key", {
          bundleId: "com.example.notes",
          combo: chord,
        });
        expect(refused.isError).toBe(true);
        expect(json(refused).error).toBe("key_blocked");
      }
      expect(
        readRequests(rig.dataDir)
          .filter((one) => one.method === "key")
          .map((one) => field(one, "params").combo),
      ).toEqual(["cmd+s", "cmd+shift+k"]);
    } finally {
      await rig.close();
    }
  });

  it("validate what they are given, once, at the entry", async () => {
    const rig = await served({ approval: "auto" });
    try {
      const tools = computerMcpTools(rig.deps);
      const bad: [string, Record<string, unknown>][] = [
        ["computer_click", { bundleId: "com.example.notes" }],
        [
          "computer_click",
          { bundleId: "com.example.notes", ref: "e1", button: "right" },
        ],
        ["computer_click", { pid: 0, ref: "e1" }],
        ["computer_click", { ref: "e1" }],
        ["computer_click", { bundleId: "", ref: "e1" }],
        // A text is a string; what is not one is not a text.
        ["computer_type", { bundleId: "com.example.notes", ref: "e2" }],
        [
          "computer_type",
          { bundleId: "com.example.notes", ref: "e2", text: 5 },
        ],
        [
          "computer_type",
          { bundleId: "com.example.notes", ref: "e2", text: null },
        ],
        [
          "computer_scroll",
          { bundleId: "com.example.notes", ref: "e1", direction: "sideways" },
        ],
        [
          "computer_scroll",
          { bundleId: "com.example.notes", ref: "e1", pages: 21 },
        ],
        [
          "computer_set",
          { bundleId: "com.example.notes", ref: "e1", value: null },
        ],
        ["computer_key", { bundleId: "com.example.notes", combo: "cmd" }],
        ["computer_key", { bundleId: "com.example.notes", combo: "cmd+s+t" }],
        ["computer_launch", { pid: 501 }],
        ["computer_state", { bundleId: "com.example.notes", depth: 21 }],
        ["computer_state", { bundleId: "com.example.notes", maxWidth: 0 }],
        ["computer_apps", { clientId: "session:other" }],
      ];
      for (const [name, input] of bad) {
        const answer = await call(tools, name, input);
        expect(answer.isError, `${name} ${JSON.stringify(input)}`).toBe(true);
        expect(json(answer).error, `${name} ${JSON.stringify(input)}`).toBe(
          "bad_request",
        );
      }
      // Nothing of these reached the helper.
      expect(
        readRequests(rig.dataDir).filter((one) => one.method === "click"),
      ).toHaveLength(0);
      expect(
        readRequests(rig.dataDir).filter((one) => one.method === "type"),
      ).toHaveLength(0);
    } finally {
      await rig.close();
    }
  });

  it("clear a field with an empty text, which is a text and goes out as it is", async () => {
    const rig = await served({ approval: "auto" });
    try {
      const tools = computerMcpTools(rig.deps);
      const cleared = await call(tools, "computer_type", {
        bundleId: "com.example.notes",
        ref: "e2",
        text: "",
        screenshot: false,
      });
      expect(cleared.isError).toBeUndefined();
      expect(json(cleared).status).toBe("done");
      // With `replace`, an empty text is the field's new value; at a selection it writes nothing.
      const sent = readRequests(rig.dataDir).filter(
        (one) => one.method === "type",
      );
      expect(sent.map((one) => field(one, "params"))).toEqual([
        expect.objectContaining({ ref: "e2", text: "", replace: true }),
      ]);
      const atSelection = await call(tools, "computer_type", {
        bundleId: "com.example.notes",
        ref: "e2",
        text: "",
        replace: false,
        screenshot: false,
      });
      expect(json(atSelection).status).toBe("done");
    } finally {
      await rig.close();
    }
  });

  it("launch an app allowed for good before it ran, and say that its first call may ask once more", async () => {
    const store = settingsStore();
    store.settings.set(COMPUTER_ENABLED_KEY, true);
    // Installed, not running: launch brings it up, and only then is its signer there to read.
    const LATER = "com.example.later";
    const PLAIN = "com.example.plain";
    const made = computer(store.settings, {
      apps: [NOTES],
      installed: [LATER, PLAIN],
      launched: {
        [LATER]: {
          pid: 601,
          bundleId: LATER,
          name: "Later",
          path: "/Applications/Later.app",
          signer: "LATLETEAM99",
          hidden: false,
          windows: [
            {
              windowId: 7001,
              title: "Later",
              minimized: false,
              otherSpace: false,
              bounds: { x: 0, y: 0, width: 300, height: 200 },
            },
          ],
        },
        // Unsigned: no signer to bind, so no second question once it runs.
        [PLAIN]: {
          pid: 602,
          bundleId: PLAIN,
          name: "Plain",
          hidden: false,
          windows: [],
        },
      },
    });
    const send = vi.fn(async () => undefined);
    made.computer.approvals.attachChats({
      writingIn: () => "reply-1",
      replyStatus: () => "working",
      conversationLive: () => true,
      send,
    });
    await made.computer.connect();
    const tools = computerMcpTools({
      computer: made.computer,
      session: made.computer.session(
        {
          sessionId: "s1",
          agentId: "a1",
          conversationId: "c1",
          taskId: null,
          clientId: "session:s1",
        },
        () => "reply-1",
        () => "c1",
      ),
      owner: () => ({ conversationId: "c1" }),
      isLeader: () => false,
      local: () => true,
    });
    try {
      // The app is not running: the question is put by its bundle id, with no signer to show.
      const first = await call(tools, "computer_launch", { bundleId: LATER });
      expect(first.isError).toBeUndefined();
      expect(json(first)).toMatchObject({
        status: "awaiting_approval",
        app: { appName: LATER, bundleId: LATER },
      });
      expect(json(first).app).not.toHaveProperty("signer");
      const card = defined(made.computer.approvals.pending()[0], "the card");
      expect(card.computerUse).not.toHaveProperty("signer");
      expect(
        readRequests(made.dataDir).some((one) => one.method === "launch"),
      ).toBe(false);

      // `allow_always`: kept by bundle id alone, for its signer cannot be read until it runs.
      const always = await made.computer.approvals.answer(card.id, {
        kind: "selection",
        selections: ["allow_always"],
        proof: defined(card.computerUse, "the card's question").proofCode,
      });
      expect(always?.answered).toBe(true);
      expect(made.computer.apps()).toEqual([
        expect.objectContaining({ bundleId: LATER, appName: LATER }),
      ]);
      expect(made.computer.apps()[0]).not.toHaveProperty("signer");

      // The launch goes through now, and the app that comes up has a signer. The model is told
      // that the next call may ask once more, so it does not take that for an allowance that
      // failed, and does not launch the app again.
      const launched = await call(tools, "computer_launch", {
        bundleId: LATER,
      });
      expect(launched.isError).toBeUndefined();
      expect(json(launched)).toMatchObject({
        status: "done",
        launch: {
          pid: 601,
          bundleId: LATER,
          signer: "LATLETEAM99",
          launched: true,
        },
        replayed: false,
      });
      const advice = String(json(launched).advice);
      expect(advice).toContain(
        "Call computer_state on the app before acting in it.",
      );
      expect(advice).toContain("recorded without its signer");
      expect(advice).toContain("may ask them once more");
      expect(advice).toContain("do not launch the app again");
      // The tool says the same to the model before it ever calls.
      expect(
        tools.find((one) => one.name === "computer_launch")?.description,
      ).toContain("may ask the user once more");

      // The first call in it does ask once more, now bound to the signer.
      const read = await call(tools, "computer_state", { bundleId: LATER });
      expect(read.isError).toBeUndefined();
      expect(json(read)).toMatchObject({
        status: "awaiting_approval",
        app: { appName: "Later", bundleId: LATER, signer: "LATLETEAM99" },
      });
      const again = defined(
        made.computer.approvals
          .pending()
          .find((one) => one.status === "pending"),
        "the second card",
      );
      expect(again.computerUse).toMatchObject({
        bundleId: LATER,
        signer: "LATLETEAM99",
      });
      const bound = await made.computer.approvals.answer(again.id, {
        kind: "selection",
        selections: ["allow_always"],
        proof: defined(again.computerUse, "the card's question").proofCode,
      });
      expect(bound?.answered).toBe(true);
      // One entry, under the tighter rule; the one by bundle id alone is gone.
      expect(made.computer.apps()).toEqual([
        expect.objectContaining({
          bundleId: LATER,
          appName: "Later",
          signer: "LATLETEAM99",
        }),
      ]);
      expect(
        json(await call(tools, "computer_state", { bundleId: LATER })).pid,
      ).toBe(601);
      // Launched once.
      expect(
        readRequests(made.dataDir).filter((one) => one.method === "launch"),
      ).toHaveLength(1);

      // An app with no team signer never costs the second question: its allowance, made by
      // bundle id alone, is already the one it is read under once it runs.
      const plain = await call(tools, "computer_launch", { bundleId: PLAIN });
      expect(json(plain).status).toBe("awaiting_approval");
      const plainCard = defined(
        made.computer.approvals
          .pending()
          .find((one) => one.computerUse?.bundleId === PLAIN),
        "the plain app's card",
      );
      await made.computer.approvals.answer(plainCard.id, {
        kind: "selection",
        selections: ["allow_always"],
        proof: defined(plainCard.computerUse, "the card's question").proofCode,
      });
      const plainUp = await call(tools, "computer_launch", { bundleId: PLAIN });
      expect(json(plainUp)).toMatchObject({
        status: "done",
        launch: { pid: 602, launched: true },
      });
      expect(String(json(plainUp).advice)).toBe(
        "Call computer_state on the app before acting in it.",
      );
      const plainRead = await call(tools, "computer_state", {
        bundleId: PLAIN,
      });
      expect(json(plainRead).status).not.toBe("awaiting_approval");
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      store.db.close();
    }
  });

  it("refuse at once when the session is a Leader's, is on another machine, or has no chat", async () => {
    const rig = await served({ approval: "auto" });
    try {
      let leader = false;
      let local = true;
      const tools = computerMcpTools({
        ...rig.deps,
        isLeader: () => leader,
        local: () => local,
      });
      expect(json(await call(tools, "computer_apps", {})).apps).toHaveLength(2);
      leader = true;
      expect(json(await call(tools, "computer_apps", {})).error).toBe(
        "computer_policy_denied",
      );
      leader = false;
      local = false;
      expect(json(await call(tools, "computer_apps", {})).error).toBe(
        "not_local_session",
      );
      local = true;
      const homeless = computerMcpTools({
        ...rig.deps,
        owner: () => {
          throw new Refusal("no_workspace", "no chat");
        },
      });
      expect(json(await call(homeless, "computer_apps", {})).error).toBe(
        "no_workspace",
      );
      expect(
        readRequests(rig.dataDir).filter((one) => one.method === "apps"),
      ).toHaveLength(1);
    } finally {
      await rig.close();
    }
  });

  it("pass the helper's refusal on with its code, and never show a lost call as done", async () => {
    const store = settingsStore();
    store.settings.set(COMPUTER_ENABLED_KEY, true);
    const made = computer(store.settings, {
      apps: [NOTES],
      errors: {
        click: {
          code: "ref_stale",
          message: "the element is gone",
          hint: "read again",
        },
      },
      hang: ["type"],
    });
    try {
      await made.computer.connect();
      made.computer.setApproval({
        approval: "auto",
        proof: made.computer.status().proofCode,
      });
      const tools = computerMcpTools({
        computer: made.computer,
        session: made.computer.session(
          {
            sessionId: "s1",
            agentId: "a1",
            conversationId: "c1",
            taskId: null,
            clientId: "session:s1",
          },
          () => "reply-1",
          () => "c1",
        ),
        owner: () => ({ conversationId: "c1" }),
        isLeader: () => false,
        local: () => true,
      });
      const stale = await call(tools, "computer_click", {
        bundleId: "com.example.notes",
        ref: "e9",
      });
      expect(stale.isError).toBe(true);
      const said = json(stale);
      expect(said).toMatchObject({
        status: "refused",
        error: "ref_stale",
        message: "the element is gone",
        hint: "read again",
      });
      expect(String(said.advice)).toContain("computer_state again");
      // A call the helper never answered is a failure, and was sent once.
      const lost = await call(tools, "computer_type", {
        bundleId: "com.example.notes",
        ref: "e2",
        text: "x",
      });
      expect(lost.isError).toBe(true);
      expect(json(lost).error).toBe("helper_timeout");
      expect(
        readRequests(made.dataDir).filter((one) => one.method === "type"),
      ).toHaveLength(1);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      store.db.close();
    }
  });

  it("show the model no proof, in any answer", async () => {
    const rig = await served();
    try {
      const tools = computerMcpTools(rig.deps);
      const answers: string[] = [];
      const asked = json(
        await call(tools, "computer_click", {
          bundleId: "com.example.notes",
          ref: "e1",
        }),
      );
      answers.push(JSON.stringify(asked));
      const code =
        rig.computer.approvals.pending()[0]?.computerUse?.proofCode ?? "";
      expect(code).toMatch(/^\d{4}$/u);
      for (const [name, input] of [
        ["computer_apps", {}],
        ["computer_state", { bundleId: "com.example.notes" }],
        ["computer_key", { bundleId: "com.example.notes", combo: "cmd+q" }],
        [
          "computer_set",
          { bundleId: "com.example.notes", ref: "e1", value: 1 },
        ],
      ] as const) {
        answers.push(JSON.stringify(await call(tools, name, input)));
      }
      // The code on the card, and the one on the settings page, are in none of what the model gets.
      expect(answers.join("\n")).not.toContain(code);
      expect(answers.join("\n")).not.toContain(rig.computer.status().proofCode);
      expect(answers.join("\n")).not.toMatch(/proof/u);
    } finally {
      await rig.close();
    }
  });

  it("serve nothing to a Leader, to a session on another machine, or with no tool to serve", async () => {
    const rig = await served();
    try {
      expect(
        await serveComputerMcpTools({ ...rig.deps, isLeader: () => true }),
      ).toBeUndefined();
      expect(
        await serveComputerMcpTools({ ...rig.deps, local: () => false }),
      ).toBeUndefined();
      rig.store.settings.set(COMPUTER_ENABLED_KEY, false);
      expect(await serveComputerMcpTools(rig.deps)).toBeUndefined();
      rig.store.settings.set(COMPUTER_ENABLED_KEY, true);
      const servedTools = await serveComputerMcpTools(rig.deps);
      expect(servedTools).toBeDefined();
      await servedTools?.close();
    } finally {
      await rig.close();
    }
  });
});

/** What the helper was asked, in order, without the token line. */
function readRequests(dataDir: string): Record<string, unknown>[] {
  return jsonLines(
    join(helperPaths(dataDir).helperData, "requests.log"),
  ).filter((one) => typeof one.method === "string");
}
