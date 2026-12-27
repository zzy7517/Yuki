/**
 * The question the host puts to a person before an agent operates an app (`src/computer/approvals.ts`):
 * a card in the inbox's own shape, three answers, a proof on the two that loosen, and the answer
 * carried back into the agent's turn. A chat's question lives here; a task's is the task's own
 * question, answered through here so the proof is checked before anything is settled.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPUTER_USE_DECISIONS,
  type InboxResponse,
  type InteractionView,
  type MessageStatus,
} from "@yuki/client-contracts";
import {
  Approvals,
  type ApprovalChats,
  type ApprovalTasks,
  type AskSource,
} from "../src/computer/approvals";
import type { TaskQuestions } from "../src/tasks/questions";
import { defined, fieldOf, scratch } from "./computer-fixture";

const SOURCE: AskSource = {
  sessionId: "s1",
  agentId: "a1",
  conversationId: "c1",
  taskId: null,
};
const ASK = {
  appName: "Notes",
  bundleId: "com.example.notes",
  signer: "EXAMPLETEAM12",
  tool: "computer_click",
};
/** The card as it is drawn, with the code the host made for it. */
const CARD = { ...ASK, proofCode: "4321" };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The chats as the approvals need them, as fakes the test moves by hand. */
function chats() {
  const live = new Set(["c1"]);
  const replies = new Map<string, MessageStatus>([["reply-1", "working"]]);
  const send = vi.fn(
    async (_input: Parameters<ApprovalChats["send"]>[0]) => undefined,
  );
  const writingIn = vi.fn((): string | undefined => "reply-1");
  return {
    send,
    writingIn,
    deps: {
      writingIn,
      replyStatus: (replyId: string) => replies.get(replyId),
      conversationLive: (conversationId: string) => live.has(conversationId),
      send,
    },
    replyEnds: (replyId: string, status: MessageStatus) =>
      replies.set(replyId, status),
    archive: (conversationId: string) => live.delete(conversationId),
  };
}

/** The task board as the approvals need it, as a fake with the rules the tests lean on. */
function tasks() {
  const rows = new Map<
    string,
    {
      view: InteractionView;
      response: InboxResponse | null;
      words: string | null;
    }
  >();
  const ask = vi.fn(async (input: Parameters<TaskQuestions["ask"]>[0]) => {
    const view: InteractionView = {
      id: `q-${String(rows.size + 1)}`,
      sessionId: "s2",
      questionId: `q-${String(rows.size + 1)}`,
      taskId: input.taskId,
      agentId: "a1",
      conversationId: null,
      replyId: null,
      prompt: input.prompt,
      ...(input.context === undefined ? {} : { context: input.context }),
      options: [...(input.options ?? [])],
      multi: false,
      status: "pending",
      answer: null,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    rows.set(view.id, { view, response: null, words: null });
    return view;
  });
  /** What the board does while it tells the task: wakes its run, which may look at the inbox. */
  const telling: { while?: (() => Promise<void>) | undefined } = {};
  const answer = vi.fn(
    async (
      id: string,
      response: InboxResponse,
      options: {
        words?: ((response: InboxResponse) => string) | undefined;
      } = {},
    ) => {
      const row = rows.get(id);
      if (row === undefined) {
        throw new Error(`no such question: ${id}`);
      }
      if (row.view.status !== "pending") {
        return { interaction: row.view, answered: false };
      }
      row.view = { ...row.view, status: "answered", answer: response };
      row.response = response;
      row.words = options.words === undefined ? null : options.words(response);
      await telling.while?.();
      return { interaction: row.view, answered: true };
    },
  );
  const deps: ApprovalTasks = {
    questions: {
      ask,
      answer,
      waiting: (taskId: string) => {
        const found = [...rows.entries()].find(
          ([, one]) =>
            one.view.status === "pending" && one.view.taskId === taskId,
        );
        return found === undefined
          ? null
          : { id: found[0], prompt: found[1].view.prompt };
      },
      cancelPendingOf: vi.fn((taskId: string) => {
        for (const row of rows.values()) {
          if (row.view.taskId === taskId && row.view.status === "pending") {
            row.view = { ...row.view, status: "canceled" };
          }
        }
        return 1;
      }),
      list: () => [...rows.values()].map((one) => one.view),
    },
    workingRun: () => "run-1",
    runStatus: () => "running",
  };
  return {
    deps,
    ask,
    answer,
    rows,
    setRunStatus: (status: string) => (deps.runStatus = () => status),
    whileTelling: (what: () => Promise<void>): void => {
      telling.while = what;
    },
  };
}

function made(
  extra: { tasks?: ApprovalTasks; chats?: ReturnType<typeof chats> } = {},
) {
  const dir = scratch();
  dirs.push(dir);
  const file = join(dir, "approvals.json");
  const allowAlways = vi.fn((): void => undefined);
  const changed = vi.fn((): void => undefined);
  const newCode = vi.fn(() => "4321");
  const approvals = new Approvals({
    file,
    changed,
    allowAlways,
    newCode,
    warn: () => undefined,
  });
  if (extra.tasks !== undefined) {
    approvals.attachTasks(extra.tasks);
  }
  if (extra.chats !== undefined) {
    approvals.attachChats(extra.chats.deps);
  }
  return { approvals, file, allowAlways, changed, newCode };
}
const reopen = (file: string): Approvals =>
  new Approvals({
    file,
    changed: (): void => {},
    allowAlways: (): void => {},
    newCode: () => "9999",
    warn: () => undefined,
  });

/** The card's three answers, as the contract's codes: `allow_once` and `allow_always` with a code. */
const allowOnce = (proof: string): InboxResponse => ({
  kind: "selection",
  selections: ["allow_once"],
  proof,
});
const always = (proof: string): InboxResponse => ({
  kind: "selection",
  selections: ["allow_always"],
  proof,
});
const refuse: InboxResponse = { kind: "selection", selections: ["refuse"] };

/** That a call is refused, and with what code (a client words the code). */
const refusedWith = async (
  call: Promise<unknown>,
  code: string,
): Promise<void> => {
  await expect(call).rejects.toMatchObject({ problem: { code } });
};

describe("a chat's question", () => {
  it("is asked as a card with what the person needs to know, and the code only the client sees", async () => {
    const chat = chats();
    const { approvals, changed } = made({ chats: chat });
    const view = await approvals.request({ source: SOURCE, ask: ASK });
    expect(view).toMatchObject({
      sessionId: "s1",
      questionId: view.id,
      agentId: "a1",
      conversationId: "c1",
      replyId: "reply-1",
      computerUse: CARD,
      options: [...COMPUTER_USE_DECISIONS],
      multi: false,
      status: "pending",
      answer: null,
    });
    expect(view.taskId).toBeUndefined();
    expect(view.prompt).toContain('"Notes" (com.example.notes)');
    expect(changed).toHaveBeenCalled();
    expect(approvals.pending().map((one) => one.id)).toEqual([view.id]);
  });

  it("is not settled by an answer without the code, or with the wrong one: each is refused, with a code of its own", async () => {
    const chat = chats();
    const { approvals, allowAlways } = made({ chats: chat });
    const view = await approvals.request({ source: SOURCE, ask: ASK });
    // No code at all: the client is asked for one, in its own words.
    await refusedWith(
      approvals.answer(view.id, {
        kind: "selection",
        selections: ["allow_always"],
      }),
      "proof_required",
    );
    await refusedWith(
      approvals.answer(view.id, allowOnce("")),
      "proof_required",
    );
    // A code that is not the card's.
    await refusedWith(approvals.answer(view.id, always("0000")), "proof_wrong");
    await refusedWith(
      approvals.answer(view.id, allowOnce("0000")),
      "proof_wrong",
    );
    // Nothing of that settled anything: the card waits as it was, with its code, and nothing
    // was allowed or said.
    expect(approvals.pending()).toEqual([
      expect.objectContaining({
        id: view.id,
        status: "pending",
        answer: null,
        computerUse: CARD,
      }),
    ]);
    expect(allowAlways).not.toHaveBeenCalled();
    expect(chat.send).not.toHaveBeenCalled();
    expect(
      approvals.granted(
        SOURCE,
        { bundleId: ASK.bundleId, signer: ASK.signer },
        "turn-1",
      ),
    ).toBe(false);
    // The card's own code still settles it.
    expect(await approvals.answer(view.id, allowOnce("4321"))).toMatchObject({
      answered: true,
    });
  });
  it("is carried into the chat in the user's name when allowed for a turn", async () => {
    const chat = chats();
    const { approvals, allowAlways } = made({ chats: chat });
    const view = await approvals.request({ source: SOURCE, ask: ASK });
    expect(await approvals.answer(view.id, allowOnce("4321"))).toMatchObject({
      answered: true,
    });
    expect(chat.send).toHaveBeenCalledWith({
      conversationId: "c1",
      mentions: ["a1"],
      text: 'The user allowed operating "Notes" (com.example.notes, signed by EXAMPLETEAM12) for this turn. Go on with what you needed it for.',
    });
    expect(approvals.pending()).toEqual([]);
    expect(allowAlways).not.toHaveBeenCalled();
    // Answered once, it is over: a second answer changes nothing and says so.
    const second = await approvals.answer(view.id, always("4321"));
    expect(second?.answered).toBe(false);
    expect(second?.interaction.status).toBe("answered");
  });

  it("puts the app on the allow list when allowed for good", async () => {
    const chat = chats();
    const { approvals, allowAlways } = made({ chats: chat });
    const view = await approvals.request({ source: SOURCE, ask: ASK });
    expect(await approvals.answer(view.id, always("4321"))).toMatchObject({
      answered: true,
    });
    expect(allowAlways).toHaveBeenCalledWith(
      { bundleId: "com.example.notes", signer: "EXAMPLETEAM12" },
      "Notes",
    );
    expect(chat.send.mock.calls[0]?.[0]?.text).toContain(
      'will always allow operating "Notes"',
    );
  });

  it("is a refusal with no code, and the user's own words are one too", async () => {
    const chat = chats();
    const { approvals, allowAlways } = made({ chats: chat });
    const first = await approvals.request({ source: SOURCE, ask: ASK });
    expect(await approvals.answer(first.id, refuse)).toMatchObject({
      answered: true,
    });
    expect(chat.send.mock.calls[0]?.[0]?.text).toContain(
      'The user did not allow operating "Notes"',
    );
    const second = await approvals.request({ source: SOURCE, ask: ASK });
    expect(
      await approvals.answer(second.id, { kind: "freeform", text: "not now" }),
    ).toMatchObject({ answered: true });
    expect(chat.send.mock.calls[1]?.[0]?.text).toContain(
      'Their words: "not now".',
    );
    expect(allowAlways).not.toHaveBeenCalled();
    await expect(
      approvals.answer(second.id, { kind: "selection", selections: ["maybe"] }),
    ).rejects.toThrow(/not offered/u);
  });

  it("ends when the turn that asked was stopped, and an answer then changes nothing", async () => {
    const chat = chats();
    const { approvals, changed } = made({ chats: chat });
    const view = await approvals.request({ source: SOURCE, ask: ASK });
    // The reply that asked ended on its own, as it does when the model ends its turn: still waiting.
    chat.replyEnds("reply-1", "done");
    expect(approvals.pending()).toHaveLength(1);
    changed.mockClear();
    chat.replyEnds("reply-1", "stopped");
    expect(approvals.pending()).toEqual([]);
    expect(changed).toHaveBeenCalled();
    const late = await approvals.answer(view.id, allowOnce("4321"));
    expect(late?.answered).toBe(false);
    expect(late?.interaction.status).toBe("canceled");
    expect(chat.send).not.toHaveBeenCalled();
    // A question nobody waits for is over whatever the answer carries: `answered: false`, not
    // a refusal about the code, which would have the client ask for one.
    const withoutCode = await approvals.answer(view.id, always("0000"));
    expect(withoutCode?.answered).toBe(false);
  });

  it("is asked once while it waits: a second call is answered with the same card", async () => {
    const chat = chats();
    const { approvals, newCode } = made({ chats: chat });
    const first = await approvals.request({ source: SOURCE, ask: ASK });
    const second = await approvals.request({ source: SOURCE, ask: ASK });
    expect(second.id).toBe(first.id);
    expect(approvals.pending()).toHaveLength(1);
    expect(newCode).toHaveBeenCalledTimes(1);
    // Another app is another question.
    await approvals.request({
      source: SOURCE,
      ask: {
        appName: "Other",
        bundleId: "com.example.other",
        tool: "computer_click",
      },
    });
    expect(approvals.pending()).toHaveLength(2);
  });

  it("ends when the chat is archived", async () => {
    const chat = chats();
    const { approvals } = made({ chats: chat });
    await approvals.request({ source: SOURCE, ask: ASK });
    chat.archive("c1");
    expect(approvals.pending()).toEqual([]);
  });

  it("is kept across a host restart", async () => {
    const chat = chats();
    const { approvals, file } = made({ chats: chat });
    const view = await approvals.request({ source: SOURCE, ask: ASK });
    const reopened = reopen(file);
    reopened.attachChats(chat.deps);
    expect(reopened.pending().map((one) => one.id)).toEqual([view.id]);
    expect(await reopened.answer(view.id, always("4321"))).toMatchObject({
      answered: true,
    });
  });

  it("is granted for the turn that first uses it, and for no turn after", async () => {
    const chat = chats();
    const { approvals, file } = made({ chats: chat });
    const view = await approvals.request({ source: SOURCE, ask: ASK });
    const target = { bundleId: "com.example.notes", signer: "EXAMPLETEAM12" };
    expect(approvals.granted(SOURCE, target, "turn-1")).toBe(false);
    await approvals.answer(view.id, allowOnce("4321"));
    expect(
      approvals.granted({ ...SOURCE, sessionId: "s2" }, target, "turn-1"),
    ).toBe(false);
    expect(
      approvals.granted(
        SOURCE,
        { bundleId: "com.example.notes", signer: "OTHER" },
        "turn-1",
      ),
    ).toBe(false);
    expect(approvals.granted(SOURCE, target, "turn-1")).toBe(true);
    expect(approvals.granted(SOURCE, target, "turn-1")).toBe(true);
    expect(approvals.granted(SOURCE, target, "turn-2")).toBe(false);
    // Spent, it stays spent, also in the turn it was bound to.
    expect(approvals.granted(SOURCE, target, "turn-1")).toBe(false);
    // And a new host reads it the same way.
    expect(reopen(file).granted(SOURCE, target, "turn-1")).toBe(false);
  });
});

describe("a task's question", () => {
  it("is the task's own, asked by the run that is going, and carries what its card needs", async () => {
    const board = tasks();
    const { approvals } = made({ tasks: board.deps });
    const view = await approvals.request({
      source: { ...SOURCE, taskId: "t1", sessionId: "s2" },
      ask: ASK,
    });
    expect(board.ask).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "t1",
        runId: "run-1",
        agentId: "a1",
        sessionId: "s2",
        options: [...COMPUTER_USE_DECISIONS],
        multi: false,
      }),
    );
    expect(view).toMatchObject({
      taskId: "t1",
      computerUse: CARD,
      status: "pending",
    });
    expect(approvals.decorate(board.deps.questions.list())).toEqual([
      expect.objectContaining({ computerUse: CARD }),
    ]);
    // A chat's list is not where it is listed.
    expect(approvals.pending()).toEqual([]);
  });

  it("is answered through the task, with the proof checked first and the decision in the user's words", async () => {
    const board = tasks();
    const { approvals, allowAlways } = made({ tasks: board.deps });
    const view = await approvals.request({
      source: { ...SOURCE, taskId: "t1", sessionId: "s2" },
      ask: ASK,
    });
    // A wrong code is refused before the task is told anything.
    await refusedWith(approvals.answer(view.id, always("0000")), "proof_wrong");
    await refusedWith(
      approvals.answer(view.id, {
        kind: "selection",
        selections: ["allow_always"],
      }),
      "proof_required",
    );
    expect(board.answer).not.toHaveBeenCalled();
    expect(board.rows.get(view.id)?.view.status).toBe("pending");
    const settled = await approvals.answer(view.id, always("4321"));
    expect(settled?.answered).toBe(true);
    expect(settled?.interaction.computerUse).toEqual(CARD);
    // The task's question got the person's pick, without the proof, and the words that say what it meant.
    const told = defined(board.answer.mock.calls[0]);
    expect(told[0]).toBe(view.id);
    // The pick, as the code the client sent and without the proof.
    expect(told[1]).toEqual({
      kind: "selection",
      selections: ["allow_always"],
    });
    expect(typeof told[2]?.words).toBe("function");
    expect(board.rows.get(view.id)?.words).toContain(
      'will always allow operating "Notes"',
    );
    expect(allowAlways).toHaveBeenCalledWith(
      { bundleId: "com.example.notes", signer: "EXAMPLETEAM12" },
      "Notes",
    );
  });

  it("ends with the run that asked, and the task's question is cancelled with it", async () => {
    const board = tasks();
    const { approvals } = made({ tasks: board.deps });
    const view = await approvals.request({
      source: { ...SOURCE, taskId: "t1", sessionId: "s2" },
      ask: ASK,
    });
    // Still going: the card stays, whoever reads the list.
    expect(
      approvals.decorate(board.deps.questions.list())[0]?.computerUse,
    ).toEqual(CARD);
    board.setRunStatus("interrupted");
    expect(approvals.decorate(board.deps.questions.list())).toEqual([
      expect.objectContaining({ status: "canceled" }),
    ]);
    expect(board.deps.questions.cancelPendingOf).toHaveBeenCalledWith(
      "t1",
      expect.stringContaining("stopped"),
    );
    expect(await approvals.answer(view.id, allowOnce("4321"))).toMatchObject({
      answered: false,
    });
  });

  it("is asked once while the run waits, and its grant is the task's, whatever session the answer wakes", async () => {
    const board = tasks();
    const { approvals } = made({ tasks: board.deps });
    const source = { ...SOURCE, taskId: "t1", sessionId: "s2" };
    const first = await approvals.request({ source, ask: ASK });
    const second = await approvals.request({ source, ask: ASK });
    expect(second.id).toBe(first.id);
    expect(board.ask).toHaveBeenCalledTimes(1);
    await approvals.answer(first.id, allowOnce("4321"));
    const target = { bundleId: "com.example.notes", signer: "EXAMPLETEAM12" };
    expect(
      approvals.granted({ ...source, sessionId: "s3" }, target, "run-1"),
    ).toBe(true);
    expect(approvals.granted(SOURCE, target, "run-1")).toBe(false);
  });

  it("is settled before the task is told, so the run its answer wakes finds the grant", async () => {
    const board = tasks();
    const { approvals } = made({ tasks: board.deps });
    const source = { ...SOURCE, taskId: "t1", sessionId: "s2" };
    const view = await approvals.request({ source, ask: ASK });
    // Telling the task redraws the inbox, where the question is already answered: that look
    // must not read the card as one nobody waits for, nor drop the grant the answer gave.
    const found: boolean[] = [];
    board.whileTelling(async () => {
      expect(approvals.decorate(board.deps.questions.list())[0]?.status).toBe(
        "answered",
      );
      found.push(
        approvals.granted(
          source,
          { bundleId: "com.example.notes", signer: "EXAMPLETEAM12" },
          "run-2",
        ),
      );
    });
    expect(await approvals.answer(view.id, allowOnce("4321"))).toMatchObject({
      answered: true,
    });
    expect(found).toEqual([true]);
  });

  it("is nobody's when the task no longer had the question when it was told", async () => {
    const board = tasks();
    const { approvals } = made({ tasks: board.deps });
    const source = { ...SOURCE, taskId: "t1", sessionId: "s2" };
    const view = await approvals.request({ source, ask: ASK });
    const row = board.rows.get(view.id);
    if (row === undefined) {
      throw new Error("the question was not asked");
    }
    row.view = { ...row.view, status: "canceled" };
    expect(await approvals.answer(view.id, allowOnce("4321"))).toMatchObject({
      answered: false,
    });
    expect(
      approvals.granted(
        source,
        { bundleId: "com.example.notes", signer: "EXAMPLETEAM12" },
        "run-2",
      ),
    ).toBe(false);
  });

  it("ends when the task's own rules took its question", async () => {
    const board = tasks();
    const { approvals } = made({ tasks: board.deps });
    const view = await approvals.request({
      source: { ...SOURCE, taskId: "t1", sessionId: "s2" },
      ask: ASK,
    });
    const row = board.rows.get(view.id);
    if (row === undefined) {
      throw new Error("the question was not asked");
    }
    row.view = { ...row.view, status: "canceled" };
    expect(await approvals.answer(view.id, allowOnce("4321"))).toMatchObject({
      answered: false,
    });
    expect(board.answer).not.toHaveBeenCalled();
  });
});

describe("the file", () => {
  it("keeps only what is waiting, what holds a grant, and what is a month old", async () => {
    const chat = chats();
    const { approvals, file } = made({ chats: chat });
    await approvals.request({ source: SOURCE, ask: ASK });
    const kept = fieldOf(JSON.parse(readFileSync(file, "utf8")));
    expect(kept.version).toBe(1);
    expect(JSON.stringify(kept.approvals)).toContain('"kind":"chat"');
    expect(JSON.stringify(kept.approvals)).toContain('"status":"pending"');
  });

  it("reads a file of another shape as unknown: nothing waits, and it is moved aside", () => {
    const dir = scratch();
    dirs.push(dir);
    const file = join(dir, "approvals.json");
    const warn = vi.fn((): void => undefined);
    writeFileSync(file, "{not json");
    const approvals = new Approvals({
      file,
      changed: (): void => {},
      allowAlways: (): void => {},
      newCode: () => "4321",
      warn,
    });
    expect(approvals.pending()).toEqual([]);
    expect(warn).toHaveBeenCalled();
    expect(existsSync(`${file}.unreadable`)).toBe(true);
  });
});
