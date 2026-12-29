import {
  sqlText,
  sqlNullableText,
  rowOf,
  sqlNumber,
} from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import * as workspace from "../src/tasks/workspace";
/*
 * Tasks run (`tasks/runner.ts` with `runs.ts`, `workspace.ts` and `tools.ts`): a task made
 * workable is queued, started in a worktree of its project, at work in a session of its own that
 * is opened with the host's tools, and ended by what its executor reports. The model is a script
 * (oar's `scriptedRuntime`) that calls those tools the way a real one does — over the MCP server
 * its session was opened with — and the repository, its worktrees and its branches are real.
 */
import { SHIP, hostQuestions } from "./fixtures/user-question";
import {
  SessionNotFoundError,
  type Runtime,
  type UserQuestionAnswer,
} from "@botiverse/oar";
import { type ScriptedTurn, scriptedRuntime } from "@botiverse/oar/testing";

import type {
  AgentResults,
  AgentView,
  BoardTaskDetail,
  BoardTaskView,
  ConversationResults,
  ConversationSummary,
  HistoryResult,
  InboxResponse,
  InboxResults,
  InboxItemView,
  InboxReview,
  InteractionView,
  ProjectDirectoryView,
  ProjectResults,
  ProjectView,
  TaskActivityView,
  TaskDetailSections,
  TaskListSections,
  TaskResults,
  TaskRunView,
  TimelineSection,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, expect, it, vi } from "vitest";
import { disallowedToolsFor } from "../src/sessions";
import { TaskStore } from "../src/tasks/store";
import { connect, section, until } from "./client";
import { projectRows } from "./project-rows";
import { fakePlatform } from "./channel-fake";
import { reads } from "./sentence";
import {
  type Turn,
  World,
  refused,
  puppet,
  registryOf,
  runtimeOf,
  type WorldOptions,
} from "./world";

/* ---------------------------------------------------------------- a model that works a task */

/** The host's tools as the model reaches them: over the MCP server its session was opened with. */
interface Tools {
  /** Call one, and give what it said, and whether that was a refusal. */
  call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; refused: boolean }>;
  /** What the server lists. */
  names(): Promise<string[]>;
}

/** What a scripted model does in one turn. `tools` is absent for a session that is a conversation's. */
type Act = (
  turn: ScriptedTurn,
  tools: Tools | undefined,
) => void | Promise<void>;

/** What a scripted model was told in one turn. */
interface Told {
  input: string;
  cwd: string | undefined;
  /** The comments steered into the turn while it worked. */
  steered: readonly string[];
  /** Whether the session was opened with the host's tools. */
  served: boolean;
  /** The tools the session was opened without, if it was. */
  disallowed: readonly string[] | undefined;
}

async function toolsOf(turn: ScriptedTurn): Promise<Tools | undefined> {
  const server = turn.options.mcpServers?.[0];
  if (server === undefined) {
    return undefined;
  }
  if (!("url" in server)) {
    throw new Error("the host's tools were not served over http");
  }
  let id = 0;
  const ask = async <T>(
    method: string,
    params: Record<string, unknown>,
  ): Promise<T> => {
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(server.headers ?? {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    if (response.status !== 200) {
      throw new Error(`the tools' server answered ${response.status}`);
    }
    const reply = (await response.json()) as {
      result: T;
      error?: { message: string } | undefined;
    };
    if (reply.error !== undefined) {
      throw new Error(reply.error.message);
    }
    return reply.result;
  };
  return {
    async call(name, args) {
      const result = await ask<{
        content: { type: string; text?: string | undefined }[];
        isError?: boolean | undefined;
      }>("tools/call", { name, arguments: args });
      return {
        text: result.content
          .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
          .join("\n"),
        refused: result.isError === true,
      };
    },
    async names() {
      const listed = await ask<{ tools: { name: string }[] }>("tools/list", {});
      return listed.tools.map((tool) => tool.name).sort();
    },
  };
}

/** A scripted model for task sessions: every turn it is given is recorded, then does what `acts` says for that turn (the last one holds for the rest). */
function model(...acts: Act[]): { turn: Turn; told: Told[] } {
  const told: Told[] = [];
  const turn: Turn = async (turn) => {
    const tools = await toolsOf(turn);
    const entry: Told = {
      input: turn.input,
      cwd: turn.options.cwd,
      steered: [...turn.steered],
      served: tools !== undefined,
      disallowed: turn.options.disallowedTools,
    };
    told.push(entry);
    try {
      await expectPresent(acts[Math.min(told.length - 1, acts.length - 1)])(
        turn,
        tools,
      );
    } finally {
      entry.steered = [...turn.steered];
    }
  };
  return { turn, told };
}

/**
 * Whether a session was opened with a run's tools (`finish_task`), not a chat's: a chat's turn is
 * served the tools it dispatches work through (`conversation-tools.ts`), and holds no `finish_task`.
 */
async function servesRun(tools: Tools | undefined): Promise<boolean> {
  if (tools === undefined) {
    return false;
  }
  return (await tools.names()).includes("finish_task");
}

/** The tools of a task's session; a turn that has none was opened wrong. */
function served(tools: Tools | undefined): Tools {
  if (tools === undefined) {
    throw new Error("the session was opened without the host's tools");
  }
  return tools;
}

/** Replies in the task chat without submitting a report. */
const says =
  (text: string): Act =>
  async (turn) => {
    turn.say(text);
  };

/** Reports with `finish_task`. */
const finishes =
  (summary: string, status?: "in_review" | "blocked"): Act =>
  async (turn, tools) => {
    const said = await served(tools).call(
      "finish_task",
      status === undefined ? { summary } : { summary, status },
    );
    turn.say(said.text);
  };

/** Works until something stops it. */
const holds: Act = async (turn) => {
  turn.say("Working.");
  await new Promise<void>((resolve) => {
    turn.signal.addEventListener(
      "abort",
      () => {
        resolve();
      },
      { once: true },
    );
  });
};

/** A turn that fails, as a runtime's does when its model cannot be reached. */
const fails: Act = async () => {
  throw new Error("the model could not be reached");
};

/** What a turn waits for; a stop ends the wait, as a stop ends the turn. */
function waitFor(turn: ScriptedTurn, what: Promise<void>): Promise<void> {
  return Promise.race([
    what,
    new Promise<void>((resolve) => {
      turn.signal.addEventListener(
        "abort",
        () => {
          resolve();
        },
        { once: true },
      );
    }),
  ]);
}

/** Wait until `ready`, unless the turn is stopped first. */
const see = (turn: ScriptedTurn, ready: () => boolean, what: string) =>
  waitFor(turn, until(ready, what));

/** A promise a test opens when it is ready: a turn waits on it. */
function latch(): { wait: Promise<void>; open(): void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** Hold the turn until the test opens the latch. */
async function holdsUntil(
  turn: ScriptedTurn,
  latch: {
    wait: Promise<void>;
  },
): Promise<void> {
  turn.say("Working.");
  await waitFor(turn, latch.wait);
}

/** The number of the task a run's prompt is about. */
const numberOf = (input: string): number =>
  Number(/#\d+/u.exec(input)?.[0]?.slice(1));

/** The turns a model was given, by the task each is about. */
const tasksTold = (worker: { told: Told[] }): number[] =>
  worker.told.map((told) => numberOf(told.input));

/* ---------------------------------------------------------------- a repository */

const WHO = ["-c", "user.name=Tests", "-c", "user.email=tests@example.invalid"];
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...WHO, ...args], {
    encoding: "utf8",
  }).trim();

/** A repository with one commit on `main`; one that is there already is left as it is. */
function repository(dir: string): void {
  if (existsSync(join(dir, ".git"))) {
    return;
  }
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# Repo\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "First");
}

/** Without a naming suggestion the task's random ID supplies a stable, non-descriptive name. */
const fallbackBranch = (task: { id: string }): string =>
  `yuki/${task.id.replaceAll("-", "").slice(0, 8)}`;

function workspacePath(run: TaskRunView): string {
  assert(typeof run.workspace === "string");
  return run.workspace;
}

/** The worktrees git knows of a repository, with their branches. */
function worktrees(repo: string): { path: string; branch: string | null }[] {
  return git(repo, "worktree", "list", "--porcelain")
    .split("\n\n")
    .map((block) => ({
      path: expectPresent(expectPresent(/^worktree (.+)$/mu.exec(block))[1]),
      branch: /^branch refs\/heads\/(.+)$/mu.exec(block)?.[1] ?? null,
    }));
}

/* ---------------------------------------------------------------- reading */

/** The page the client holds for a task, as it stands now. */
const heldTask = (world: World, id: string) =>
  section<TaskDetailSections["task"]>(world.client, `tasks.${id}`, "task");

/** The board the client holds: what is on it, and nothing more. */
const boardOf = (world: World): BoardTaskView[] =>
  section<TaskListSections["list"]>(world.client, "tasks", "list") ?? [];

const runsOf = (world: World, id: string): TaskRunView[] =>
  heldTask(world, id)?.runs ?? [];

const runOf = (world: World, id: string, at = -1): TaskRunView | undefined =>
  runsOf(world, id).at(at);

const logOf = (world: World, id: string): TaskActivityView[] => {
  const log =
    section<TaskDetailSections["activity"]>(
      world.client,
      `tasks.${id}`,
      "activity",
    ) ?? [];
  // Every run's end on a timeline says why in a sentence a page reads: said here, for each test.
  for (const entry of log) {
    if (
      (entry.kind === "run_failed" || entry.kind === "run_interrupted") &&
      entry.body != null
    )
      expect(reads(entry.body), entry.body).toBe(true);
  }
  return log;
};

/** The kinds of what happened on a task, oldest first. */
const kindsOf = (world: World, id: string): string[] =>
  logOf(world, id).map((entry) => entry.kind);

/** How each run of the task ended on its timeline, oldest first: the kind, and why (a failure and a stop say). */
const endsOf = (world: World, id: string): [string, string | null][] =>
  logOf(world, id)
    .filter((entry) =>
      ["run_completed", "run_failed", "run_interrupted"].includes(entry.kind),
    )
    .map((entry) => [entry.kind, entry.body ?? null]);

/** The task's page, once the client follows it. */
async function page(world: World, id: string) {
  world.client.wire.subscribe(`tasks.${id}`);
  await until(() => heldTask(world, id) !== undefined, `the page of ${id}`);
  return expectPresent(heldTask(world, id));
}

/** Wait until the task reads `status`, and give its page. */
async function taskIs(world: World, id: string, status: string) {
  await until(
    () => heldTask(world, id)?.status === status,
    `task ${id} to read ${status} (it reads ${heldTask(world, id)?.status})`,
  );
  return expectPresent(heldTask(world, id));
}

/** Wait until a task's run (`at`: the last by default) is one of `statuses`, and give it. */
async function runIs(
  world: World,
  id: string,
  statuses: string | readonly string[],
  at = -1,
): Promise<TaskRunView> {
  const wanted = typeof statuses === "string" ? [statuses] : statuses;
  const read = () => runOf(world, id, at);
  await until(
    () => wanted.includes(read()?.status ?? "nothing"),
    `run of task ${id} to be ${wanted.join(" or ")} (it reads ${
      read()?.status ?? "nothing"
    }${read()?.queueReason === null ? "" : ` for ${read()?.queueReason}`}: ${
      read()?.error ?? ""
    })`,
  );
  const ended = expectPresent(read());
  // Why it ended badly, where it says why, is a sentence a page shows. (A run the board
  // withdrew says nothing of its own: the entry beside it does.)
  if (ended.error !== null) {
    expect(reads(ended.error), ended.error).toBe(true);
  }
  return ended;
}

/** Say a task was an agent's making, as the row of a conversation's tool would read. */
const madeBy = (world: World, task: { id: string }, agent: AgentView) =>
  world.host.store.run(
    "UPDATE task SET created_by_agent = ? WHERE id = ?",
    agent.id,
    task.id,
  );

/** Wait until the run's turn is under way, so that a stop or a steer finds it. */
async function turnUnderWay(world: World, sessionId: string) {
  world.client.wire.subscribe(`sessions.${sessionId}`);
  await until(
    () => world.core(sessionId)?.running === true,
    "the run's turn to be under way",
  );
}

/** End a world, however the test ends: stopped once, and its directory taken away when `remove` is asked (once). */
function endOf(world: World): (remove?: boolean) => Promise<void> {
  let halted = false;
  let removed = false;
  return async (remove = false) => {
    if (!halted) {
      halted = true;
      await world.halt();
    }
    if (remove && !removed) {
      removed = true;
      rmSync(world.dataDir, { recursive: true, force: true });
    }
  };
}

/**
 * A `claude` that takes a stop the way a real one does: it says the stop is taken, and the turn
 * goes on until the model's turn is over, in which the model gets its last calls in. A scripted
 * one ends the turn the moment it is stopped, so nothing is ever late.
 */
function lingering(turn: Turn): Runtime {
  const base = scriptedRuntime({
    id: "claude",
    brand: { name: "Claude Code", icon: null },
    turn,
  });
  return {
    ...base,
    session: async (...args: Parameters<Runtime["session"]>) => ({
      ...(await base.session(...args)),
      abort: async () => ({ kind: "accepted" as const }),
    }),
  } as unknown as Runtime;
}

/** A runtime that takes this long to open a session. */
function slowToOpen(runtime: Runtime, ms: number): Runtime {
  return {
    ...runtime,
    session: async (...args: Parameters<Runtime["session"]>) => {
      await new Promise((resolve) => {
        setTimeout(resolve, ms);
      });
      return runtime.session(...args);
    },
  } as unknown as Runtime;
}

/* ---------------------------------------------------------------- a place to work */

interface Yard {
  world: World;
  /** The project's repository. */
  repo: string;
  agent: AgentView;
  /** The agents made beside the first, in the group too. */
  others: AgentView[];
  project: ProjectView;
  conversation: ConversationSummary;
  /** A task for the agent in the project, in a worktree unless the call says otherwise. */
  task: (fields: Record<string, unknown>) => Promise<BoardTaskDetail>;
}

async function uploadTaskFile(world: World, id: string, name: string) {
  const result = await world.call<ConversationResults["attach"]>(
    "conversations",
    "attach",
    {
      conversationId: id,
      uploadId: crypto.randomUUID(),
      name,
      contentType: "text/plain",
      index: 0,
      last: true,
      data: Buffer.from("payload").toString("base64"),
    },
  );
  assert.isNotNull(result.attachment);
  return result.attachment;
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** A host, an agent on `claude`, and a project for a directory of its own. */
async function yard(options: {
  runtimes: readonly Runtime[];
  dataDir?: string | undefined;
  isRepository?: WorldOptions["isRepository"];
  git?: string | undefined;
  /** The project's directory is no repository. */
  plain?: boolean;
  /** The first agent: its name, and the runtime it is on. */
  name?: string;
  runtime?: string;
  /** More agents on the same machine. They are not in the bot's chat. */
  others?: { name: string; runtime: string }[];
  /** The time the host reads, for a test that moves a clock. */
  now?: WorldOptions["now"];
}): Promise<Yard> {
  const world = await World.start({
    runtimes: registryOf(...options.runtimes),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    ...(options.isRepository === undefined
      ? {}
      : { isRepository: options.isRepository }),
    ...(options.git === undefined ? {} : { git: options.git }),
  });
  const repo = join(world.dataDir, "repo");
  if (options.plain === true) {
    mkdirSync(repo, { recursive: true });
  } else {
    repository(repo);
  }
  const agent = await world.agent(options.name ?? "Ada", options.runtime);
  const others: AgentView[] = [];
  for (const other of options.others ?? []) {
    others.push(await world.agent(other.name, other.runtime));
  }
  const { project } = await world.project(repo);
  const conversation = await world.conversation(project.id, [agent.id]);
  const task = async (fields: Record<string, unknown>) => {
    const createdTasks = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        conversationId: conversation.id,
        tasks: [{ assignee: agent.id, ...fields }],
      },
    );
    return expectPresent(createdTasks.tasks[0]);
  };
  return { world, repo, agent, others, project, conversation, task };
}

it.each([true, false])(
  "names a task session independently (native title: %s)",
  async (native) => {
    const p = puppet("claude");
    const launch = vi.spyOn(p.runtime, "session");
    const asked: string[] = [];
    const namer = runtimeOf("codex", (turn) => {
      asked.push(turn.input);
      turn.say("Generated name");
    });
    const { world, task, others } = await yard({
      runtimes: [p.runtime, namer],
      plain: true,
      others: [{ name: "Namer", runtime: "codex" }],
    });
    try {
      await world.call("conversations", "setSettings", {
        mode: "session",
        agentId: expectPresent(others[0]).id,
      });
      let later!: () => void;
      p.play((emit, send) => {
        later = () => {
          send({
            type: "system",
            subtype: "session_title_changed",
            title: "Later name",
          });
        };
        if (native) {
          send({
            type: "system",
            subtype: "session_title_changed",
            title: "Fix  login",
          });
        }
        send({
          type: "system",
          subtype: "session_title_changed",
          title: "...",
        });
        emit({ kind: "text_delta", messageId: "one", text: "Done" });
        emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      });
      const made = await task({ title: "Original task" });
      const detail = () => world.host.product.tasks.board.detail(made.id);
      await until(
        () =>
          detail()?.runs[0]?.sessionTitle ===
          (native ? "Fix login" : "Generated name"),
        "the task session title",
      );
      expect(expectPresent(launch.mock.calls[0])[1].name).toBeUndefined();
      expect(asked).toHaveLength(native ? 0 : 1);
      if (!native) {
        expect(asked[0]).toContain("Original task");
      }
      later();
      expect(detail()?.runs[0]?.sessionTitle).toBe("Later name");
      expect(detail()?.title).toBe("Original task");
    } finally {
      await world.stop();
    }
  },
);

/** Where a run works, in the words it is told. */
const workingIn = (cwd: string, branch: string | null): string =>
  branch === null
    ? `You work in the project's directory, ${cwd}, itself: your changes are made in place.`
    : `You work in ${cwd}, a git worktree of the project on the branch ${branch}. Commit your work there; the worktree stays after you finish, for the user to review. The worktree is a new checkout: files the project ignores (node_modules, .env) are not in it, so install whatever the task needs.`;

/**
 * What a run is told first: the brief, whole, as a model reads it. A task from nowhere (a
 * project's page) has no conversation it came from; a project the user described has its section.
 */
function brief(
  task: BoardTaskView,
  conversation: ConversationSummary | undefined,
  cwd: string,
  branch: string | null,
  project?: string,
): string {
  return [
    `Task #${task.number} "${task.title}"`,
    `## The task\n\n${
      (task as BoardTaskDetail).description?.trim() === "" ||
      (task as BoardTaskDetail).description === undefined
        ? "(no description)"
        : (task as BoardTaskDetail).description.trim()
    }`,
    conversation === undefined
      ? undefined
      : `Source chat: "${conversation.name}" (${conversation.id}).`,
    project === undefined
      ? undefined
      : `## The project\n\nThe user's own description of the project you are working in, written for the agents that take its tasks:\n\n${project}`,
    `## Where you work\n\n${workingIn(cwd, branch)}`,
    `## Reporting\n\n${REPORTING}\nDo not merge into main unless explicitly requested.`,
  ]
    .filter((part) => part !== undefined)
    .join("\n\n");
}

/** The task creator receives the result for review. */
function reviewBrief(
  task: BoardTaskView,
  name: string,
  executor: string | undefined,
  cwd: string,
  branch: string | null,
  description: string,
): string {
  return [
    `You are ${name}. Review the result of task #${task.number}, "${task.title}", which you created. ${executor ?? "Another agent"} executed the task. Read the work and give feedback.`,
    `## The task\n\n${description.trim() === "" ? "(no description)" : description.trim()}`,
    `## Where the work is\n\n${cwd}${branch === null ? "" : ` (the branch ${branch})`}. The executor works there too. Leave the work unchanged during review.`,
    `## Answering\n\n- comment_task posts your answer in the task's thread, in your name; the user and the executor read it there. Stop once you have posted your review.\n- If you stop without comment_task, what you said last is posted as your answer.\n- get_task shows the whole task with its timeline.`,
    "What you were asked is below.",
  ].join("\n\n");
}

/** Only the first brief explains the reporting tools. */
const REPORTING =
  "When the work is ready for review, call finish_task once with your summary. For decisions, ask_user pauses the task until the user answers.";

/** What a run the restart left going is said to have ended with. */
const REMEMBERED = "The host restarted before this run finished.";

/** Why a run could not work where its task says, as the timeline reads it. */
const NO_GIT =
  "Git is not installed on this machine, so the worktree could not be made: install git, or let the task work in the project's directory.";
const NO_REPOSITORY =
  "The project is not a git repository, so its tasks can only run in local mode.";
const GIT_REFUSED =
  "Git did not do what the worktree needed. Its own words are in the host's log.";
/** A git stopped for its time running out: told apart from any other refusal. */
const GIT_TIMED_OUT = "Git did not answer in time.";
/** What the worktree starts at is not in the repository: said so, naming it. */
const noBase = (base: string) =>
  `The worktree could not be made: what it starts at, ${base}, is not in the repository. Git's own words are in the host's log.`;
/** Why a run could not start on its runtime, as the timeline reads it. */
const NOT_INSTALLED = "Claude Code is not installed on this machine";
const NOT_OPENED =
  "Claude Code could not open the session this run works in. Its own words are in the host's log.";
/** What a run says when the runtime could not be looked at before it started. */
const NOT_ASKED =
  "Claude Code could not be looked at on this machine, so the run was not started. Try again.";

/** What a run says when its turn was stopped by nothing that stops a run. */
const STOPPED_OUTSIDE =
  "The run was stopped before it finished. Why is in the host's log.";

const claude = (turn: Turn) => runtimeOf("claude", turn, "Claude Code");
const codex = (turn: Turn) => runtimeOf("codex", turn, "Codex");

/** Ordinary chat input, with no task instructions in a continuation. */
const chatInput = (task: BoardTaskView, body: string): string =>
  `[conversation: #${task.number} ${task.title}]\nthe user says:\n${body}`;

/* ---------------------------------------------------------------- starting and reporting */

describe("one execution flow for single-agent conversations", () => {
  it.each(["direct", "task"])(
    "steers, stops, and retries without losing history in a %s chat",
    async (kind) => {
      const ada = model(
        holds,
        fails,
        kind === "task" ? finishes("Recovered.") : says("Recovered."),
      );
      const { world, task, agent, conversation } = await yard({
        runtimes: [claude(ada.turn)],
        plain: true,
      });
      try {
        const made =
          kind === "task" ? await task({ title: "Start" }) : undefined;
        const created = made ? await page(world, made.id) : undefined;
        const conversationId = created
          ? expectPresent(created.executionConversationId)
          : conversation.id;
        await world.follow(`conversations.${conversationId}`);
        const timeline = () => world.timeline(conversationId);
        if (!made) {
          await world.send({ conversationId, text: "Start" });
        }
        await until(
          () =>
            ada.told.length === 1 &&
            timeline().some((row) => row.status === "working"),
          "a running turn",
        );
        const active = expectPresent(
          timeline().find((row) => row.status === "working"),
        );
        const steer = {
          conversationId,
          text: "Clarification",
          clientId: "same-steer",
        };
        expect((await world.send(steer)).joined).toEqual([agent.id]);
        expect((await world.send(steer)).joined).toEqual([agent.id]);
        await world.send({ conversationId, text: "Do not run", mode: "queue" });
        await world.call("conversations", "stop", { conversationId });
        await world.settled(conversationId, active.id, "stopped");
        if (made) {
          await runIs(world, made.id, "interrupted");
        }
        await until(
          () => expectPresent(ada.told[0]).steered.length === 1,
          "one steer",
        );
        expect(expectPresent(ada.told[0]).steered[0]).toContain(
          "Clarification",
        );
        const { message } = await world.send({
          conversationId,
          text: "Try again",
        });
        await until(
          () =>
            timeline().some(
              (row) => row.replyToId === message.id && row.status === "failed",
            ),
          "a failed reply",
        );
        if (made) {
          await runIs(world, made.id, "failed", 1);
        }
        const failed = expectPresent(
          timeline().find(
            (row) => row.replyToId === message.id && row.status === "failed",
          ),
        );
        const retry = { conversationId, messageId: failed.id };
        await world.call("conversations", "retry", retry);
        await world.call("conversations", "retry", retry);
        await until(
          () =>
            timeline().some(
              (row) => row.replyToId === message.id && row.status === "done",
            ),
          "a successful retry",
        );
        expect(
          timeline()
            .filter((row) => row.replyToId === message.id)
            .map((row) => row.status),
        ).toEqual(["failed", "done"]);
        expect(
          timeline().filter((row) => row.id === steer.clientId),
        ).toHaveLength(1);
        expect(ada.told).toHaveLength(3);
        expect(
          ada.told.slice(1).every((turn) => turn.input.includes("Try again")),
        ).toBe(true);
        expect(
          world.host.store.value("SELECT count(*) FROM conversation_input"),
        ).toBe(0);
      } finally {
        await world.stop();
      }
    },
    20_000,
  );
});

describe("a task's execution chat", () => {
  it("publishes a finish_task report only after the entire run transaction commits", async () => {
    const available = Promise.withResolvers<Tools>();
    const finish = Promise.withResolvers<void>();
    const ada = model(async (turn, tools) => {
      available.resolve(served(tools));
      await waitFor(turn, finish.promise);
      turn.say("Ready.");
    });
    const { world, task } = await yard({
      runtimes: [runtimeOf("claude", ada.turn)],
      plain: true,
    });
    try {
      const made = await task({ title: "Publish an atomic update" });
      await page(world, made.id);
      const tools = await available.promise;
      const { board } = world.host.product.tasks;
      const observed: string[] = [];
      const off = board.onChange(({ taskId }) => {
        if (taskId === made.id) {
          observed.push(board.detail(taskId)?.status ?? "");
        }
      });
      world.host.store.run(`CREATE TEMP TRIGGER refuse_report BEFORE UPDATE OF reported ON task_run
        WHEN NEW.reported = 1 BEGIN SELECT RAISE(ABORT, 'report refused'); END`);
      const rejected = await tools.call("finish_task", {
        summary: "Premature",
      });
      expect(rejected.refused).toBe(true);
      expect(rejected.text).toContain("report refused");
      expect(board.detail(made.id)?.status).toBe("in_progress");
      expect(observed).toEqual([]);
      expect(heldTask(world, made.id)?.status).toBe("in_progress");

      world.host.store.run("DROP TRIGGER refuse_report");
      const retry = await tools.call("finish_task", { summary: "Published" });
      expect(retry.refused).toBe(false);
      off();
      expect(observed).toContain("in_review");
      expect(observed).not.toContain("in_progress");
      await taskIs(world, made.id, "in_review");
      expect(world.host.product.tasks.inbox.review(made.id)?.summary).toBe(
        "Published",
      );
    } finally {
      finish.resolve();
      await world.stop();
    }
  });

  it.each(["pi", "grok", "codex", "claude", "vibe"])(
    "keeps public notes and the full answer alongside the task report on %s",
    async (runtime) => {
      const summary = "Prepared the prompts.";
      const answer =
        "## Shared constraints\n\n```text\nKeep existing records.\n```";
      const ada = model(async (turn, tools) => {
        turn.say("Checking first.");
        turn.think("Private thought.");
        await turn.tool(
          "inspect",
          '{"body":"Private input."}',
          () => "Private output.",
        );
        turn.say("Checked.");
        await turn.tool(
          "finish_task",
          JSON.stringify({ summary }),
          async () => {
            const result = await served(tools).call("finish_task", { summary });
            return result.text;
          },
        );
        turn.say(answer);
      });
      const { world, task } = await yard({
        runtime,
        runtimes: [runtimeOf(runtime, ada.turn)],
        plain: true,
      });
      try {
        const made = await task({ title: "Prepare prompts" });
        const taskPage = await page(world, made.id);
        const chat = expectPresent(taskPage.executionConversationId);
        await world.follow(`conversations.${chat}`);
        const run = await runIs(world, made.id, "completed");
        await taskIs(world, made.id, "in_review");
        expect(world.host.product.tasks.inbox.review(made.id)?.summary).toBe(
          summary,
        );
        const replies = world
          .timeline(chat)
          .filter((row) => row.author === "agent");
        expect(replies).toHaveLength(1);
        const [reply] = replies;
        expect(reply).toMatchObject({
          text: summary,
          data: {
            taskReport: true,
            taskRunId: run.id,
            processDeferred: true,
            process: [
              { type: "text", text: "Checking first." },
              { type: "thinking", text: "" },
              { type: "tool" },
              { type: "text", text: "Checked." },
              { type: "tool" },
              { type: "text", text: answer },
            ],
          },
        });
        expect(JSON.stringify(reply)).not.toContain("Private");
        expect(
          logOf(world, made.id).filter((entry) => entry.kind === "comment"),
        ).toMatchObject([{ body: summary }]);
        const history = await world.call<HistoryResult>(
          "conversations",
          "history",
          { conversationId: chat },
        );
        expect(history.messages.find((row) => row.id === reply?.id)).toEqual(
          reply,
        );
      } finally {
        await world.stop();
      }
    },
  );

  it("shows one task answer when the runtime repeats its finish_task summary", async () => {
    const close = latch();
    const ada = model(async (turn, tools) => {
      await turn.tool("inspect", "{}", () => "already set");
      await served(tools).call("finish_task", {
        summary: "No configuration is needed.",
      });
      await waitFor(turn, close.wait);
      turn.say("No configuration is needed.");
    });
    const { world, task, conversation } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      const made = await task({ title: "Check the configuration" });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await taskIs(world, made.id, "in_review");
      await world.follow(`conversations.${chat}`);
      await world.follow("taskChats");
      const unread = () =>
        section<Record<string, number>>(world.client, "taskChats", "unread");
      // A report can put the task in review while its reply is still streaming.
      expect(unread()).toEqual({});
      const active = world
        .timeline(chat)
        .filter((row) => row.author === "agent");
      expect(active).toMatchObject([
        {
          status: "working",
          text: "No configuration is needed.",
          data: { taskReport: true },
        },
      ]);
      close.open();
      const run = await runIs(world, made.id, "completed");
      expect(unread()).toEqual({ [made.id]: 1 });
      const replies = world
        .timeline(chat)
        .filter((row) => row.author === "agent");
      expect(replies.map((row) => row.text)).toEqual([
        "No configuration is needed.",
      ]);
      expect(ada.told).toHaveLength(1);
      expect(replies[0]).toMatchObject({
        id: expectPresent(active[0]).id,
        status: "done",
        data: {
          taskRunId: run.id,
          activity: [{ name: "inspect" }],
          process: [{ type: "tool" }],
        },
      });
      expect(
        world.host.store.value(
          "SELECT message_id FROM task_activity WHERE task_id=? AND kind='comment'",
          made.id,
        ),
      ).toBe(expectPresent(replies[0]).id);
      expect(
        world.host.product.tasks.board
          .activity(made.id)
          .filter((e) => e.kind === "comment"),
      ).toMatchObject([{ body: "No configuration is needed.", data: {} }]);
      expect(world.timeline(conversation.id)).toEqual([]);
    } finally {
      close.open();
      await world.stop();
    }
  });

  it("honors a return after finish_task even when the same turn writes a final answer", async () => {
    const close = latch();
    const ada = model(async (turn, tools) => {
      await served(tools).call("finish_task", { summary: "First draft." });
      await waitFor(turn, close.wait);
      turn.say("Closing the first turn.");
    }, says("Updated draft."));
    const { world, task } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      const { id } = await task({ title: "Write a draft" });
      await page(world, id);
      await taskIs(world, id, "in_review");
      const { inbox, board } = world.host.product.tasks;
      const review = inbox.review(id);
      assert.isDefined(review);
      expect(review.summary).toBe("First draft.");
      await world.call("inbox", "review", {
        taskId: id,
        id: review.id,
        decision: "return",
        feedback: "Include examples.",
      });
      expect(inbox.review(id)).toBeUndefined();
      close.open();
      await runIs(world, id, "completed", 1);
      expect(
        board.activity(id).filter((entry) => entry.kind === "status"),
      ).toMatchObject([
        { data: { to: "in_progress" } },
        { data: { to: "in_review" }, actor: { kind: "agent" } },
        { data: { to: "in_progress" }, actor: { kind: "user" } },
        { data: { to: "in_review" }, actor: { kind: "system" } },
      ]);
      expect(inbox.review(id)?.summary).toBe("Updated draft.");
    } finally {
      close.open();
      await world.stop();
    }
  });

  it("queues a follow-up sent after finish_task while the model is still closing", async () => {
    const close = latch();
    const ada = model(async (turn, tools) => {
      await finishes("First pass.")(turn, tools);
      await holdsUntil(turn, close);
    }, finishes("Second pass."));
    const { world, task } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      const made = await task({ title: "Greet" });
      await page(world, made.id);
      await taskIs(world, made.id, "in_review");
      const input = { text: "And in French?", clientId: "after-report" };
      const follow = await world.sendTask(made.id, input);
      expect(follow.joined).toEqual([]);
      await world.sendTask(made.id, input);
      close.open();
      const second = await runIs(world, made.id, "completed", 1);
      expect(second.sessionId).toBe(runOf(world, made.id, 0)?.sessionId);
      expect(ada.told).toHaveLength(2);
      expect(expectPresent(ada.told[0]).steered).toEqual([]);
      expect(expectPresent(ada.told[1]).input).toBe(
        chatInput(made, input.text),
      );
    } finally {
      close.open();
      await world.stop();
    }
  });

  it("recovers queued follow-ups once after shutdown, including more than twenty messages", async () => {
    const gate = latch();
    const ada = model(async (turn, tools) => {
      await finishes("First.")(turn, tools);
      await holdsUntil(turn, gate);
    }, finishes("Second."));
    const runtimes = [claude(ada.turn)];
    const before = await yard({ runtimes, plain: true });
    const end = endOf(before.world);
    try {
      const made = await before.task({ title: "Greet" });
      await page(before.world, made.id);
      await taskIs(before.world, made.id, "in_review");
      const inputs = Array.from({ length: 21 }, (_, index) => ({
        text: `Next [${index}]`,
        mode: "queue" as const,
        clientId: `retry-${index}`,
      }));
      for (const input of inputs) {
        await before.world.sendTask(made.id, input);
      }
      expect(
        before.world.host.store.value(
          "SELECT count(*) FROM conversation_input",
        ),
      ).toBe(21);
      await end();
      const world = await World.start({
        runtimes: registryOf(...runtimes),
        dataDir: before.world.dataDir,
      });
      try {
        await page(world, made.id);
        await runIs(world, made.id, "completed", 1);
        await world.sendTask(made.id, expectPresent(inputs[0]));
        expect(ada.told).toHaveLength(2);
        expect(expectPresent(ada.told[1]).input).toBe(
          inputs.map((input) => chatInput(made, input.text)).join("\n\n"),
        );
        expect(
          world.host.store.value("SELECT count(*) FROM conversation_input"),
        ).toBe(0);
      } finally {
        await world.halt();
      }
    } finally {
      gate.open();
      await end(true);
    }
  }, 30_000);

  it.each(["reported", "ordinary"])(
    "keeps a %s reply tied to the original request when another message is queued",
    async (result) => {
      const gate = latch();
      const ada = model(async (turn, tools) => {
        await holdsUntil(turn, gate);
        if (result === "reported") {
          await finishes("First.")(turn, tools);
        } else {
          turn.say("No report.");
        }
      }, finishes("Second."));
      const { world, task } = await yard({
        runtimes: [claude(ada.turn)],
        plain: true,
      });
      try {
        const made = await task({ title: "First request" });
        const taskPage = await page(world, made.id);
        const chat = expectPresent(taskPage.executionConversationId);
        await world.follow(`conversations.${chat}`);
        const first = await runIs(world, made.id, "running");
        await turnUnderWay(world, expectPresent(first.sessionId));
        const request = expectPresent(world.timeline(chat)[0]);
        const queued = await world.sendTask(made.id, {
          text: "Only next",
          mode: "queue",
        });
        gate.open();
        await runIs(world, made.id, "completed", 0);
        const next = await runIs(world, made.id, "completed", 1);
        const rows = world.timeline(chat);
        const original = rows.filter((row) => row.data.taskRunId === first.id);
        expect(ada.told).toHaveLength(2);
        expect(expectPresent(ada.told[1]).input).toBe(
          chatInput(made, "Only next"),
        );
        expect(original).toHaveLength(1);
        if (result === "reported") {
          expect(original[0]).toMatchObject({
            text: "First.",
            status: "done",
            data: { taskReport: true },
          });
        }
        for (const row of original) {
          expect(row).toMatchObject({
            replyToId: request.id,
            rootMessageId: request.id,
          });
        }
        expect(
          rows.filter((row) => row.replyToId === queued.message.id),
        ).toMatchObject([{ data: { taskRunId: next.id } }]);
      } finally {
        gate.open();
        await world.stop();
      }
    },
  );

  it("keeps queued input out of a later steer and attaches the next reply to the queued message", async () => {
    const gate = latch();
    const ada = model(async (turn, tools) => {
      await holdsUntil(turn, gate);
      await finishes("First.")(turn, tools);
    }, finishes("Second."));
    const { world, task } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      const made = await task({ title: "Greet" });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      const first = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(first.sessionId));
      const queued = await world.sendTask(made.id, {
        text: "Later",
        mode: "queue",
      });
      expect(queued.nobody).toBe(false);
      const steer = await world.sendTask(made.id, { text: "Now" });
      expect(steer.joined).toHaveLength(1);
      gate.open();
      const second = await runIs(world, made.id, "completed", 1);
      expect(expectPresent(ada.told[0]).steered).toEqual([
        chatInput(made, "Now"),
      ]);
      expect(expectPresent(ada.told[1]).input).toBe(chatInput(made, "Later"));
      expect(
        world.timeline(chat).find((row) => row.data.taskRunId === second.id)
          ?.replyToId,
      ).toBe(queued.message.id);
    } finally {
      gate.open();
      await world.stop();
    }
  });

  it("opens projectless notes and tasks whose executor was deleted read-only", async () => {
    const ada = model(finishes("Should never run."));
    const { world, project } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    let next: World | undefined;
    try {
      const store = new TaskStore(world.host.store);
      const note = store.create({ title: "Old note", status: "done" });
      const task = store.create({
        title: "Missing executor",
        projectId: project.id,
        assigneeAgent: "gone",
        status: "in_review",
      });
      for (const item of [note, task]) {
        store.record(
          item.id,
          "comment",
          { kind: "user", agentId: null },
          { body: "Keep this history." },
        );
      }
      await world.halt();
      next = await World.start({
        dataDir: world.dataDir,
        runtimes: registryOf(claude(ada.turn)),
      });
      const taskPage = await page(next, task.id);
      const id = expectPresent(taskPage.executionConversationId);
      await next.follow(`conversations.${id}`);
      expect(next.members(id)).toEqual([]);
      expect(next.timeline(id).map((m) => m.text)).toEqual([
        "Missing executor",
        "Keep this history.",
      ]);
      await expect(
        next.sendTask(task.id, { text: "hello" }),
      ).rejects.toMatchObject({ problem: { code: "task_unavailable" } });
      await page(next, note.id);
      const history = section<import("@yuki/client-contracts").TimelineSection>(
        next.client,
        `tasks.${note.id}`,
        "timeline",
      );
      expect(history?.messages.map((m) => m.text)).toEqual([
        "Old note",
        "Keep this history.",
      ]);
      const reader = connect(
        `${next.host.url.replace("http://", "ws://")}/ws`,
        {},
        () => true,
      );
      try {
        await reader.greeted;
        const target = `tasks.${note.id}`;
        reader.wire.subscribe(target);
        await until(
          () => section(reader, target, "task") !== undefined,
          "the compact projectless note",
        );
        expect(section(reader, target, "timeline")).toEqual(history);
        expect(section(reader, target, "runStarts")).toEqual({});
        expect(section(reader, target, "activity")).toBeUndefined();
      } finally {
        reader.close();
      }
      expect(ada.told).toHaveLength(0);
    } finally {
      await next?.halt();
      await world.stop();
    }
  });
  it("keeps the report on the task through import and restart without posting to the project chat", async () => {
    const ada = model(finishes("Finished the work."));
    const runtimes = registryOf(claude(ada.turn));
    const { world, task, conversation } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    let next: World | undefined;
    try {
      const made = await task({
        title: "Restore history",
        description: "Keep the first request.",
      });
      const detail = await page(world, made.id);
      const run = await runIs(world, made.id, "completed");
      const reports = world.timeline(conversation.id);
      expect(reports).toEqual([]);
      // Simulate a pre-chat task with the original inline activity bodies and CLI transcript.
      world.host.store.run(
        `UPDATE task_activity SET body = (SELECT text FROM message WHERE id=message_id), message_id=NULL
         WHERE task_id=? AND message_id IS NOT NULL`,
        made.id,
      );
      world.host.store.run(
        "UPDATE session SET conversation_id=NULL, task_id=?, purpose='task' WHERE id=?",
        made.id,
        expectPresent(run.sessionId),
      );
      world.host.store.run(
        "DELETE FROM conversation WHERE id=?",
        expectPresent(detail.executionConversationId),
      );
      await world.halt();
      next = await World.start({ dataDir: world.dataDir, runtimes });
      const taskPage = await page(next, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await next.follow(`conversations.${chat}`);
      await next.follow(`conversations.${conversation.id}`);
      expect(next.timeline(conversation.id)).toEqual(reports);
      const history = next.timeline(chat);
      expect(history[0]?.text).toBe("Keep the first request.");
      expect(
        history.filter((row) => row.text === "Finished the work."),
      ).toHaveLength(1);
      expect(
        next.host.product.tasks.board
          .activity(made.id)
          .filter((entry) => entry.kind === "comment"),
      ).toMatchObject([{ body: "Finished the work." }]);
      expect(
        history.some((row) => row.text.includes("You are the executor")),
      ).toBe(false);
      expect(history.some((row) => row.text.includes("posted"))).toBe(true);
      expect(next.members(chat)[0]?.sessionId).toBe(run.sessionId);
      await next.halt();
      next = await World.start({ dataDir: world.dataDir, runtimes });
      expect((await page(next, made.id)).executionConversationId).toBe(chat);
      await next.follow(`conversations.${chat}`);
      await next.follow(`conversations.${conversation.id}`);
      expect(next.timeline(conversation.id)).toEqual(reports);
      expect(next.timeline(chat)).toEqual(history);
      expect(ada.told).toHaveLength(1);
    } finally {
      await next?.halt();
      await world.stop();
    }
  });

  it("uses the task's attachment owner for both the first request and chat follow-ups", async () => {
    const ada = model(finishes("Read."), finishes("Read again."));
    const { world, agent, project, conversation } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      const createdTasks = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          status: "backlog",
          tasks: [{ title: "Files", assignee: agent.id }],
        },
      );
      const made = expectPresent(createdTasks.tasks[0]);
      const taskPage = await page(world, made.id);
      const id = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${id}`);
      const draft = await uploadTaskFile(world, id, "draft.txt");
      const remove = (conversationId: string) =>
        world.call<ConversationResults["unattach"]>(
          "conversations",
          "unattach",
          { conversationId, attachmentId: draft.id },
        );
      expect((await remove(conversation.id)).removed).toBe(false);
      expect((await remove(id)).removed).toBe(true);
      const first = await uploadTaskFile(world, id, "first.txt");
      const finishUpload = {
        taskId: made.id,
        description: "Read this file.",
        attachments: [first.id],
        status: "todo",
        initialAttachments: true,
      };
      await world.call("tasks", "update", {
        taskId: made.id,
        description: "Edited elsewhere",
      });
      await expect(
        world.call("tasks", "update", finishUpload),
      ).rejects.toMatchObject({
        problem: { code: "version_conflict" },
      });
      await world.call("tasks", "update", {
        taskId: made.id,
        description: finishUpload.description,
      });
      await world.call("tasks", "update", {
        taskId: made.id,
        title: "Read files",
        initialAttachments: true,
        description: "Read this file.",
        attachments: [first.id],
        status: "todo",
      });
      await runIs(world, made.id, "completed");
      expect(world.timeline(id)[0]).toMatchObject({
        text: "Read this file.",
        data: { attachments: [first] },
      });
      const second = await uploadTaskFile(world, id, "second.txt");
      const sent = await world.send({
        conversationId: id,
        text: "Another.",
        attachments: [second.id],
      });
      await runIs(world, made.id, "completed", 1);
      expect(sent.message.data.attachments).toEqual([second]);
      expect(ada.told[0]?.input).toContain("first.txt");
      expect(ada.told[1]?.input).toContain("second.txt");
    } finally {
      await world.stop();
    }
  });

  it("keeps the executor, streaming turn and follow-ups separate from the source project chat", async () => {
    const ada = model(
      async (turn, tools) => {
        turn.say("Working.");
        await see(
          turn,
          () => turn.steered.length > 0,
          "a message from the task chat",
        );
        await finishes("First pass.")(turn, tools);
      },
      holds,
      finishes("Third pass."),
    );
    const { world, agent, conversation, task } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      const detail = await page(world, made.id);
      const id = expectPresent(detail.executionConversationId);
      expect(id).toBeTruthy();
      expect(id).not.toBe(conversation.id);
      expect(detail.originConversationId).toBe(conversation.id);
      await world.follow(`conversations.${id}`);
      const first = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(first.sessionId));
      expect(world.conversations().map((c) => c.id)).toEqual([conversation.id]);
      expect(world.members(id)).toMatchObject([
        { agentId: agent.id, sessionId: first.sessionId, status: "working" },
      ]);
      expect(world.timeline(id)).toMatchObject([
        { author: "user", text: "Say hello." },
        {
          author: "agent",
          status: "working",
          data: { taskRunId: first.id, runFrom: 0 },
        },
      ]);
      await expect(
        world.send({
          conversationId: id,
          text: "ask someone",
          mentions: ["other"],
        }),
      ).rejects.toMatchObject({ problem: { code: "task_executor_only" } });
      await expect(
        world.call("conversations", "invite", {
          conversationId: id,
          agentId: agent.id,
        }),
      ).rejects.toMatchObject({ problem: { code: "task_chat" } });
      const input = {
        conversationId: id,
        text: "Make it two lines.",
        clientId: "task-steer",
        mentions: [agent.id],
      };
      const steered = await world.send(input);
      expect(steered.joined).toEqual([agent.id]);
      await world.send(input);
      await runIs(world, made.id, "completed");
      expect(world.timeline(conversation.id)).toEqual([]);
      expect(logOf(world, made.id)).toContainEqual(
        expect.objectContaining({ body: "First pass." }),
      );
      expect(
        world.timeline(id).filter((m) => m.id === input.clientId),
      ).toHaveLength(1);
      expect(expectPresent(ada.told[0]).steered).toEqual([
        chatInput(made, input.text),
      ]);
      expect(world.timeline(id)[1]?.status).toBe("done");
      expect(world.timeline(id)[1]?.data.process).toMatchObject([
        { type: "text", text: "Working." },
        { type: "steer" },
        { type: "text" },
      ]);
      await world.send({ conversationId: id, text: "Keep working." });
      const next = await runIs(world, made.id, "running", 1);
      expect(next.sessionId).toBe(first.sessionId);
      await turnUnderWay(world, expectPresent(next.sessionId));
      await world.call("conversations", "stop", { conversationId: id });
      await runIs(world, made.id, "interrupted", 1);
      await until(
        () => world.timeline(id).at(-1)?.status === "stopped",
        "stopped on the transcript",
      );
      await world.send({ conversationId: id, text: "Continue." });
      const resumed = await runIs(world, made.id, "completed", 2);
      expect(resumed.sessionId).toBe(first.sessionId);
      expect(ada.told).toHaveLength(3);
      expect(
        world
          .timeline(id)
          .filter((m) => m.author === "user")
          .map((m) => m.text),
      ).toEqual(["Say hello.", input.text, "Keep working.", "Continue."]);
    } finally {
      await world.stop();
    }
  });
});

describe("a task's run", () => {
  it.skipIf(process.platform === "win32")(
    "keeps the task path and saves the worker's uncommitted files in LayerFS at the end of the run",
    async () => {
      const ada = model(async (turn, tools) => {
        writeFileSync(
          join(expectPresent(turn.options.cwd), "draft"),
          "not committed",
        );
        await finishes("Draft ready.")(turn, tools);
      });
      const { world, task, repo } = await yard({
        runtimes: [claude(ada.turn)],
      });
      try {
        const cli = join(world.dataDir, "layerfs");
        copyFileSync(
          join(
            import.meta.dirname,
            "../../../packages/reposcan/test/fixtures/layerfs.cjs",
          ),
          cli,
        );
        chmodSync(cli, 0o700);
        vi.stubEnv("YUKI_LAYERFS_BIN", cli);
        const made = await task({ title: "Draft" });
        await page(world, made.id);
        const run = await runIs(world, made.id, "completed");
        const root = join(world.dataDir, "worktrees");
        expect(run.workspace).toBe(join(root, "task-1"));
        expect(ada.told[0]?.cwd).toBe(run.workspace);
        expect(ada.told[0]?.input).toContain("independent Git repository");
        expect(ada.told[0]?.input).toContain("Do not run pnpm install");
        expect(heldTask(world, made.id)?.workspace).toMatchObject({
          mode: "worktree",
          path: run.workspace,
          branch: fallbackBranch(made),
        });
        expect(worktrees(repo)).toEqual([{ path: repo, branch: "main" }]);
        const { project, id } = JSON.parse(
          readFileSync(join(root, ".layerfs/task-1.json"), "utf8"),
        );
        expect(
          readFileSync(
            join(root, ".layerfs/runtime", project, id, "draft"),
            "utf8",
          ),
        ).toBe("not committed");
      } finally {
        vi.unstubAllEnvs();
        await world.stop();
      }
    },
    20_000,
  );

  it("starts a new task on the selected project branch while the main checkout stays on main", async () => {
    const ada = model(holds);
    const { world, repo, project, task } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      git(repo, "checkout", "-q", "-b", "release/v3");
      git(repo, "commit", "--allow-empty", "-m", "Release");
      git(repo, "checkout", "-q", "main");
      await world.call("projects", "setDirectoryDefaultBranch", {
        projectId: project.id,
        directoryId: expectPresent(project.primaryDirectoryId),
        defaultBranch: "release/v3",
      });
      const made = await task({
        title: "Patch release",
        branchSlug: "refs/heads/main",
      });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");
      expect(git(expectPresent(run.workspace), "rev-parse", "HEAD")).toBe(
        git(repo, "rev-parse", "release/v3"),
      );
      expect(git(repo, "branch", "--show-current")).toBe("main");
      expect(
        git(expectPresent(run.workspace), "branch", "--show-current"),
      ).toBe(fallbackBranch(made));
    } finally {
      await world.stop();
    }
  });

  it("starts in a worktree of the project, and the task is in progress", async () => {
    const looked = latch();
    const ada = model(async (turn, tools) => {
      await holdsUntil(turn, looked);
      await finishes("Added hello.txt.")(turn, tools);
    });
    const { world, repo, agent, conversation, task } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      const made = await task({
        title: "Greet",
        description: "Say hello in hello.txt.",
      });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");

      // The task, as the board shows it.
      const path = join(world.dataDir, "worktrees", "task-1");
      expect(heldTask(world, made.id)).toMatchObject({
        status: "in_progress",
        runStatus: "running",
        workspace: {
          mode: "worktree",
          base: null,
          branch: fallbackBranch(made),
          path,
        },
      });
      expect(expectPresent(heldTask(world, made.id)).runStartedAt).toBe(
        run.startedAt,
      );
      expect(
        expectPresent(heldTask(world, made.id)).runFinishedAt,
      ).toBeUndefined();
      expect(run).toMatchObject({
        agentId: null,
        machineId: world.host.store.readValue(
          sqlText,
          "SELECT id FROM machine WHERE kind = 'primary'",
        ),
        queueReason: null,
        continuesRunId: null,
        workspace: path,
        nudged: false,
        error: null,
        finishedAt: null,
      });

      // The worktree is git's, on the task's branch, where the project is.
      expect(worktrees(repo)).toContainEqual({
        path,
        branch: fallbackBranch(made),
      });
      expect(git(path, "rev-parse", "HEAD")).toBe(
        git(repo, "rev-parse", "HEAD"),
      );
      expect(git(path, "status", "--porcelain")).toBe("");

      // What the executor was told, and where: in a session of the task's own, in no conversation.
      expect(ada.told).toHaveLength(1);
      expect(ada.told[0]).toMatchObject({ cwd: path, served: true });
      expect(expectPresent(ada.told[0]).input).toBe(
        brief(made, conversation, path, fallbackBranch(made)),
      );
      const sessionId = expectPresent(run.sessionId);
      expect(
        world.host.store.readOne(
          rowOf({
            conversation_id: sqlNullableText,
            task_id: sqlNullableText,
            cwd: sqlText,
          }),
          "SELECT conversation_id, task_id, cwd FROM session WHERE id = ?",
          sessionId,
        ),
      ).toEqual({
        conversation_id: expectPresent(
          world.host.product.tasks.board.detail(made.id),
        ).executionConversationId,
        task_id: null,
        cwd: path,
      });
      // The conversation's own member still points at no session: this one is nobody's side of it.
      expect(expectPresent(world.members(conversation.id)[0]).sessionId).toBe(
        null,
      );

      // The run's log is the session's transcript, which the client follows.
      await turnUnderWay(world, sessionId);
      expect(world.core(sessionId)).toMatchObject({
        session: sessionId,
        cwd: path,
        running: true,
      });
      looked.open();
      await until(
        () => world.core(sessionId)?.running === false,
        "the run's session to be quiet",
      );
      expect(
        world
          .transcript(sessionId)
          .map((row) => row.message.role)
          .filter((role) => role === "user" || role === "assistant"),
      ).toEqual(["user", "assistant"]);

      // It ends with the report: the task is in review, the summary a comment of the executor's,
      // and the same words where the task came from.
      const done = await runIs(world, made.id, "completed");
      expect(done.finishedAt).not.toBe(null);
      expect(await taskIs(world, made.id, "in_review")).toMatchObject({
        runStatus: "completed",
        runFinishedAt: done.finishedAt,
      });
      // The task is in progress from the moment the run truly starts, and the
      // entry that says the run started follows.
      const log = logOf(world, made.id);
      expect(log.map((entry) => entry.kind)).toEqual([
        "created",
        "run_queued",
        "status",
        "run_started",
        "comment",
        "status",
        "run_completed",
      ]);
      expect(log[1]).toMatchObject({
        runId: run.id,
        actor: { kind: "system", agentId: null },
      });
      expect(log[2]).toMatchObject({
        data: { from: "todo", to: "in_progress" },
        actor: { kind: "system", agentId: null },
      });
      expect(log[3]).toMatchObject({
        runId: run.id,
        data: { workspace: path },
        actor: { kind: "system", agentId: null },
      });
      expect(log[4]).toMatchObject({
        body: "Added hello.txt.",
        actor: { kind: "agent", agentId: agent.id },
      });
      expect(log[5]).toMatchObject({
        data: { from: "in_progress", to: "in_review" },
        actor: { kind: "agent", agentId: agent.id },
      });
      expect(log[6]).toMatchObject({ runId: run.id, body: null });
      expect(world.timeline(conversation.id)).toEqual([]);
    } finally {
      looked.open();
      await world.stop();
    }
  });

  it("moves the task to blocked, not to review, when the executor cannot go on", async () => {
    const ada = model(finishes("I need the key to the door.", "blocked"));
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Open the door" });
      await page(world, made.id);
      const run = await runIs(world, made.id, "completed");
      expect(await taskIs(world, made.id, "blocked")).toMatchObject({
        runStatus: "completed",
      });
      expect(run.error).toBe(null);
      expect(logOf(world, made.id)).toContainEqual(
        expect.objectContaining({
          kind: "status",
          data: { from: "in_progress", to: "blocked" },
        }),
      );
      expect(logOf(world, made.id)).toContainEqual(
        expect.objectContaining({
          kind: "comment",
          body: "I need the key to the door.",
        }),
      );
    } finally {
      await world.stop();
    }
  });

  it("carries a task in review on when the user comments on it: the same session, with just the chat message", async () => {
    const settled = latch();
    const ada = model(finishes("First pass."), async (turn, tools) => {
      turn.say("On it again.");
      await waitFor(turn, settled.wait);
      await finishes("Second pass.")(turn, tools);
    });
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const first = await runIs(world, made.id, "completed");
      await taskIs(world, made.id, "in_review");

      await world.sendTask(made.id, { text: "Please add a goodbye too." });
      // Back at work: the status follows the run that starts, not the comment.
      const second = await runIs(world, made.id, "running", 1);
      expect(await taskIs(world, made.id, "in_progress")).toMatchObject({
        runStatus: "running",
      });
      expect(second).toMatchObject({
        continuesRunId: first.id,
        sessionId: first.sessionId,
        workspace: first.workspace,
        agentId: null,
        nudged: false,
      });
      expect(ada.told).toHaveLength(2);
      expect(expectPresent(ada.told[1]).input).toBe(
        chatInput(made, "Please add a goodbye too."),
      );
      expect(await taskIs(world, made.id, "in_progress")).toMatchObject({
        runStatus: "running",
      });

      settled.open();
      await runIs(world, made.id, "completed", 1);
      expect(await taskIs(world, made.id, "in_review")).toMatchObject({
        runStatus: "completed",
      });
      expect(runsOf(world, made.id)).toHaveLength(2);
      expect(
        logOf(world, made.id)
          .filter((entry) => entry.kind === "comment")
          .map((entry) => entry.body),
      ).toEqual(["First pass.", "Please add a goodbye too.", "Second pass."]);
    } finally {
      settled.open();
      await world.stop();
    }
  });

  it("tells the executor, in its first brief alone, what the user wrote about the project", async () => {
    const DESCRIPTION =
      "Run the tests with `pnpm test`. Nothing under legacy/ is used any more.";
    const ada = model(finishes("First pass."), finishes("Second pass."));
    const { world, agent, project } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      await world.call<ProjectResults["update"]>("projects", "update", {
        projectId: project.id,
        description: DESCRIPTION,
      });
      // Made from the project's page: nothing above it, no conversation it came from.
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            { title: "Greet", description: "Say hello.", assignee: agent.id },
          ],
        },
      );
      const made = expectPresent(tasks[0]);
      await page(world, made.id);
      const first = await runIs(world, made.id, "completed");
      expect(heldTask(world, made.id)).toMatchObject({
        projectId: project.id,
        conversationId: null,
        originConversationId: null,
        status: "in_review",
      });
      // The brief: the task, the project as the user described it, where it works, how to report.
      expect(ada.told).toHaveLength(1);
      expect(expectPresent(ada.told[0]).input).toBe(
        brief(
          made,
          undefined,
          workspacePath(first),
          fallbackBranch(made),
          DESCRIPTION,
        ),
      );

      // The same session already has the project and reporting instructions.
      await world.sendTask(made.id, { text: "Add a goodbye too." });
      const second = await runIs(world, made.id, "completed", 1);
      expect(second).toMatchObject({ continuesRunId: first.id });
      expect(ada.told).toHaveLength(2);
      expect(expectPresent(ada.told[1]).input).toBe(
        chatInput(made, "Add a goodbye too."),
      );
      expect(expectPresent(ada.told[1]).input).not.toContain("## The project");
    } finally {
      await world.stop();
    }
  });

  it("gives a run that is working the user's comment in its turn", async () => {
    const ada = model(async (turn, tools) => {
      turn.say("Working.");
      await see(turn, () => turn.steered.length > 0, "the comment to arrive");
      await finishes(`Done, with: ${turn.steered.join(" ").trim()}`)(
        turn,
        tools,
      );
    });
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(run.sessionId));

      await world.sendTask(made.id, { text: "Make it two lines." });
      await runIs(world, made.id, "completed");

      // One run: the comment joined the turn that was working.
      expect(runsOf(world, made.id)).toHaveLength(1);
      expect(ada.told).toHaveLength(1);
      expect(expectPresent(ada.told[0]).steered).toEqual([
        chatInput(made, "Make it two lines."),
      ]);
      expect(await taskIs(world, made.id, "in_review")).toMatchObject({
        runStatus: "completed",
      });
      expect(
        expectPresent(
          logOf(world, made.id).find(
            (entry) => entry.kind === "comment" && entry.actor.kind === "agent",
          ),
        ).body,
      ).toBe(`Done, with: ${chatInput(made, "Make it two lines.")}`);
    } finally {
      await world.stop();
    }
  });

  it("queues rejected board and chat steers together and retries the complete batch", async () => {
    const gate = latch();
    const ada = model(
      async (turn, tools) => {
        await holdsUntil(turn, gate);
        await finishes("First.")(turn, tools);
      },
      fails,
      finishes("Recovered."),
    );
    const { world, task } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    const steer = vi
      .spyOn(world.host.product.sessions, "steer")
      .mockResolvedValue(false);
    try {
      const made = await task({ title: "Greet" });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      const run = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(run.sessionId));
      await world.host.product.tasks.board.postMessage(
        made.id,
        "From the board",
        { kind: "user", agentId: null },
      );
      const sent = await world.sendTask(made.id, { text: "From chat" });
      expect(sent.joined).toEqual([]);
      expect(steer).toHaveBeenCalledTimes(2);
      expect(
        world.host.store.value("SELECT count(*) FROM conversation_input"),
      ).toBe(2);
      gate.open();
      await runIs(world, made.id, "failed", 1);
      const failed = expectPresent(world.timeline(chat).at(-1));
      await world.call("conversations", "retry", {
        conversationId: chat,
        messageId: failed.id,
      });
      await runIs(world, made.id, "completed", 2);
      const both = ["From the board", "From chat"]
        .map((text) => chatInput(made, text))
        .join("\n\n");
      expect(ada.told.map((turn) => turn.input).slice(1)).toEqual([both, both]);
      expect(
        world.host.store.value("SELECT count(*) FROM conversation_input"),
      ).toBe(0);
    } finally {
      gate.open();
      steer.mockRestore();
      await world.stop();
    }
  });

  it.each(["direct", "task"])(
    "does not requeue a rejected steer after stop-all in a %s chat",
    async (kind) => {
      const worker = model(holds, says("New answer."));
      const { world, task, conversation } = await yard({
        runtimes: [claude(worker.turn)],
        plain: true,
      });
      const peer = connect(`${world.host.url.replace("http://", "ws://")}/ws`);
      const gate = latch();
      const steer = vi
        .spyOn(world.host.product.sessions, "steer")
        .mockImplementationOnce(async () => {
          await gate.wait;
          return false;
        });
      try {
        await peer.greeted;
        const made =
          kind === "task" ? await task({ title: "Start" }) : undefined;
        const created = made ? await page(world, made.id) : undefined;
        const conversationId = created
          ? expectPresent(created.executionConversationId)
          : conversation.id;
        if (!made) {
          await world.send({ conversationId, text: "Start" });
        }
        await until(() => worker.told.length === 1, "the first turn");
        const pending = world.send({
          conversationId,
          text: "Old instruction.",
        });
        await until(
          () => steer.mock.calls.length === 1,
          "the outstanding steer",
        );
        await peer.wire.call("conversations", "stop", { conversationId });
        const next = { conversationId, text: "New instruction." };
        // A new task message can arrive while the old steer is still in flight.
        if (made) {
          await peer.wire.call("conversations", "send", next);
        }
        gate.open();
        const result = await pending;
        expect(result.joined).toEqual([]);
        expect(result.message.data.joinedReplies).toBeUndefined();
        expect(result.message.data.woke).toEqual([]);
        expect(result.replies).toEqual([]);
        if (made) {
          await runIs(world, made.id, "interrupted", 0);
          await runIs(world, made.id, "completed", 1);
          expect(
            world.host.product.tasks.board.detail(made.id)?.runs,
          ).toHaveLength(2);
        } else {
          await world.send(next);
        }
        await until(() => worker.told.length === 2, "the new turn");
        expect(expectPresent(worker.told[1]).input).toContain(
          "New instruction.",
        );
        if (made) {
          expect(expectPresent(worker.told[1]).input).not.toContain(
            "Old instruction.",
          );
        }
      } finally {
        gate.open();
        steer.mockRestore();
        peer.close();
        await world.stop();
      }
    },
  );

  it("stopping a task chat cancels the active turn once and clears its queued follow-up", async () => {
    const ada = model(holds);
    const { world, task } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    const stop = vi.spyOn(world.host.product.sessions, "stop");
    try {
      const made = await task({ title: "Greet" });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      const run = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(run.sessionId));
      await world.sendTask(made.id, { text: "Later", mode: "queue" });
      await world.call("conversations", "stop", { conversationId: chat });
      await runIs(world, made.id, "interrupted");
      expect(stop).toHaveBeenCalledTimes(1);
      expect(runsOf(world, made.id)).toHaveLength(1);
      expect(
        world.host.store.value("SELECT count(*) FROM conversation_input"),
      ).toBe(0);
    } finally {
      stop.mockRestore();
      await world.stop();
    }
  });

  it("holds a comment until the run ends when asked to wait", async () => {
    const gate = latch();
    const ada = model(async (turn, tools) => {
      await holdsUntil(turn, gate);
      await finishes("Done.")(turn, tools);
    }, finishes("Second."));
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(run.sessionId));

      const { message } = await world.sendTask(made.id, {
        text: "Add a goodbye.",
        mode: "queue",
      });
      expect(expectPresent(ada.told[0]).steered).toEqual([]);
      gate.open();

      const second = await runIs(world, made.id, "completed", 1);
      expect(second.continuesRunId).toBe(run.id);
      expect(second.sessionId).toBe(run.sessionId);
      const chat = expectPresent(
        expectPresent(world.host.product.tasks.board.detail(made.id))
          .executionConversationId,
      );
      await world.follow(`conversations.${chat}`);
      expect(
        world.timeline(chat).filter((row) => row.data.taskRunId),
      ).toMatchObject([
        { status: "done", data: { taskRunId: run.id } },
        {
          status: "done",
          replyToId: message.id,
          data: { taskRunId: second.id },
        },
      ]);
      expect(expectPresent(ada.told[0]).steered).toEqual([]);
      expect(expectPresent(ada.told[1]).input).toContain(
        chatInput(made, "Add a goodbye."),
      );
    } finally {
      await world.stop();
    }
  });

  it("stops the run and starts a new session when the comment says to", async () => {
    const ada = model(holds, finishes("Started over."));
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(run.sessionId));

      await world.host.product.tasks.board.postMessage(
        made.id,
        "Start from the new brief.",
        { kind: "user", agentId: null },
        { delivery: "restart" },
      );
      expect(await runIs(world, made.id, "interrupted", 0)).toMatchObject({
        id: run.id,
      });
      const second = await runIs(world, made.id, "completed", 1);
      expect(second.continuesRunId).toBeNull();
      expect(expectPresent(ada.told[0]).steered).toEqual([]);
      expect(expectPresent(ada.told[1]).input).toContain(
        chatInput(made, "Start from the new brief."),
      );
    } finally {
      await world.stop();
    }
  });

  it("keeps a comment that asks not to start anyone", async () => {
    const ada = model(holds);
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(run.sessionId));

      await world.host.product.tasks.board.postMessage(
        made.id,
        "Just a note.",
        { kind: "user", agentId: null },
        { delivery: "record" },
      );
      await until(
        () =>
          logOf(world, made.id).some(
            (entry) =>
              entry.kind === "comment" && entry.body === "Just a note.",
          ),
        "the note to be on the timeline",
      );
      expect(expectPresent(ada.told[0]).steered).toEqual([]);
      expect(runsOf(world, made.id)).toEqual([
        expect.objectContaining({ id: run.id, status: "running" }),
      ]);
    } finally {
      await world.stop();
    }
  });

  it("records data.joined when a Leader comment steers a running task and joined: [] when steering misses", async () => {
    const gate = latch();
    const ada = model(async (turn, tools) => {
      await holdsUntil(turn, gate);
      await finishes("Done.")(turn, tools);
    });
    const { world, agent, task } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      const made = await task({
        title: "Sidebar cleanup",
        description: "Start.",
      });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      const run = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(run.sessionId));

      await world.host.product.tasks.board.postMessage(
        made.id,
        "Additional Leader scope.",
        { kind: "agent", agentId: "leader-1" },
        { delivery: "steer" },
      );

      await until(
        () =>
          world
            .timeline(chat)
            .some(
              (row) =>
                row.author === "agent" &&
                row.agentId === "leader-1" &&
                Array.isArray(row.data.joined) &&
                (row.data.joined as string[]).includes(agent.id),
            ),
        "Leader steered comment to record joined on timeline",
      );
      const leaderRow = expectPresent(
        world.timeline(chat).find((row) => row.agentId === "leader-1"),
      );
      expect(leaderRow.data).toMatchObject({ joined: [agent.id], woke: [] });
      // Task activity strips joined/woke metadata cleanly.
      const comment = logOf(world, made.id).find(
        (entry) => entry.body === "Additional Leader scope.",
      );
      expect(comment?.data).toEqual({});

      // Finish the run; a subsequent default-steer comment with no executing run records joined: [].
      gate.open();
      await runIs(world, made.id, "completed");
      expect(expectPresent(ada.told[0]).steered).toHaveLength(1);
      expect(expectPresent(ada.told[0]).steered[0]).toContain(
        "Additional Leader scope.",
      );
      await world.host.product.tasks.board.postMessage(
        made.id,
        "Post-run Leader note.",
        { kind: "agent", agentId: "leader-1" },
        { wake: false, delivery: "steer" },
      );
      await until(
        () =>
          world
            .timeline(chat)
            .some(
              (row) =>
                row.text === "Post-run Leader note." &&
                Array.isArray(row.data.joined),
            ),
        "post-run Leader note to record joined: []",
      );
      const afterRow = expectPresent(
        world
          .timeline(chat)
          .find((row) => row.text === "Post-run Leader note."),
      );
      expect(afterRow.data.joined).toEqual([]);
    } finally {
      gate.open();
      await world.stop();
    }
  });

  it("tags executor progress comments, user steers, and same-ID Leader steers with stable roles and reply ids without disrupting execution", async () => {
    const afterFirstReport = latch();
    const afterBothSteers = latch();
    const ada = model(async (turn, tools) => {
      const first = await served(tools).call("comment_task", {
        body: "Initial report from executor.",
      });
      expect(first.refused).toBe(false);
      afterFirstReport.open();
      await see(
        turn,
        () => turn.steered.length >= 2,
        "user and same-ID Leader steers",
      );
      const second = await served(tools).call("comment_task", {
        body: "Second report after steers.",
      });
      expect(second.refused).toBe(false);
      afterBothSteers.open();
      await finishes("Final summary after optimization.")(turn, tools);
    });
    const { world, agent, task } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      const made = await task({
        title: "Investigate slow queries",
        description: "Check Prometheus metrics.",
      });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      const run = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(run.sessionId));
      await afterFirstReport.wait;

      const replyRow = expectPresent(
        world.timeline(chat).find((row) => row.data.taskRunId === run.id),
      );
      expect(replyRow.data).toMatchObject({
        taskRunId: run.id,
        taskRole: "executor",
      });

      const firstReportRow = expectPresent(
        world
          .timeline(chat)
          .find((row) => row.text === "Initial report from executor."),
      );
      expect(firstReportRow.agentId).toBe(agent.id);
      expect(firstReportRow.data).toMatchObject({
        taskRole: "executor",
        progressForRunId: run.id,
        progressForReplyId: replyRow.id,
      });
      expect(firstReportRow.data.joined).toBeUndefined();

      await world.follow("taskChats");
      const unread = () =>
        section<Record<string, number>>(world.client, "taskChats", "unread");
      expect(unread()).toEqual({});

      // An older reader may acknowledge the note while the initial reply is still streaming.
      const { conversation: ack } = await world.call<
        ConversationResults["read"]
      >("conversations", "read", {
        conversationId: chat,
        seq: firstReportRow.seq,
      });
      expect(ack.readSeq).toBeLessThan(replyRow.seq);

      // User inserts a follow-up question while the run keeps working.
      const userSteer = await world.send({
        conversationId: chat,
        text: "Why did this happen? Can you optimize it?",
      });
      expect(userSteer.joined).toEqual([agent.id]);
      expect(userSteer.message.data).toMatchObject({
        joined: [agent.id],
        joinedReplies: { [agent.id]: replyRow.id },
        woke: [],
      });

      // Same-ID Leader inserts an instruction; the task continues executing without restarting.
      await world.host.product.tasks.board.postMessage(
        made.id,
        "Expand scope to worktree optimization and tests.",
        { kind: "agent", agentId: agent.id },
        { delivery: "steer", data: { taskRole: "leader" } },
      );

      await afterBothSteers.wait;
      await runIs(world, made.id, "completed");

      const timeline = world.timeline(chat);
      const leaderRow = expectPresent(
        timeline.find(
          (row) =>
            row.text === "Expand scope to worktree optimization and tests.",
        ),
      );
      const secondReportRow = expectPresent(
        timeline.find((row) => row.text === "Second report after steers."),
      );
      const doneReply = expectPresent(
        timeline.find((row) => row.id === replyRow.id),
      );

      // Same agent ID on all agent rows, but cleanly differentiated by taskRole & reply links.
      expect(leaderRow.agentId).toBe(agent.id);
      expect(leaderRow.data).toMatchObject({
        taskRole: "leader",
        joined: [agent.id],
        joinedReplies: { [agent.id]: replyRow.id },
        woke: [],
      });
      expect(secondReportRow.agentId).toBe(agent.id);
      expect(secondReportRow.data).toMatchObject({
        taskRole: "executor",
        progressForRunId: run.id,
        progressForReplyId: replyRow.id,
      });
      expect(doneReply.status).toBe("done");
      expect(doneReply.text).toBe("Final summary after optimization.");
      expect(unread()).toEqual({ [made.id]: 1 });
      expect(doneReply.data).toMatchObject({
        taskRunId: run.id,
        taskRole: "executor",
        taskReport: true,
      });
      expect(firstReportRow.seq).toBeLessThan(userSteer.message.seq);
      expect(userSteer.message.seq).toBeLessThan(leaderRow.seq);
      expect(leaderRow.seq).toBeLessThan(secondReportRow.seq);
      expect(ada.told).toHaveLength(1);
      expect(expectPresent(ada.told[0]).steered).toHaveLength(2);

      // Task activity strips internal timeline/routing metadata cleanly.
      const activity = logOf(world, made.id);
      expect(
        activity.find((e) => e.body === "Initial report from executor.")?.data,
      ).toEqual({});
      expect(
        activity.find(
          (e) => e.body === "Expand scope to worktree optimization and tests.",
        )?.data,
      ).toEqual({});
    } finally {
      afterFirstReport.open();
      afterBothSteers.open();
      await world.stop();
    }
  });

  it("keeps what was said on a task whose run waits for its dependency, and tells the run when it starts", async () => {
    const gates = [latch(), latch()];
    const ada = model(async (turn, tools) => {
      const number = numberOf(turn.input);
      if (number < 3) {
        await holdsUntil(turn, expectPresent(gates[number - 1]));
      }
      await finishes("Done.")(turn, tools);
    });
    const { world, conversation, task } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      const made = [
        await task({ title: "Hold one", description: "One." }),
        await task({ title: "Hold two", description: "Two." }),
        await task({
          title: "After",
          description: "Three.",
          dependsOn: [{ task: "#1" }],
        }),
      ];
      for (const one of made) {
        await page(world, one.id);
      }
      await runIs(world, expectPresent(made[0]).id, "running");
      await runIs(world, expectPresent(made[1]).id, "running");
      await until(
        () =>
          runOf(world, expectPresent(made[2]).id)?.queueReason ===
          "waiting_deps",
        "the third run to wait for the first task",
      );
      expect(
        await taskIs(world, expectPresent(made[2]).id, "todo"),
      ).toMatchObject({
        runStatus: "queued",
      });
      // The board says why too, as the page does of the run: a card can say what the task waits
      // for. The two that run wait for nothing.
      await until(
        () =>
          boardOf(world).find((one) => one.id === expectPresent(made[2]).id)
            ?.queueReason === "waiting_deps",
        "the board to say why the third task waits",
      );
      expect(
        boardOf(world)
          .filter((one) => one.id !== expectPresent(made[2]).id)
          .map((one) => one.queueReason),
      ).toEqual([null, null]);
      // The two that run do so together: which of them the model hears first is no promise.
      expect(tasksTold(ada).toSorted()).toEqual([1, 2]);

      // Said while nothing can read it: it waits with the run, and does not ask for another.
      await world.sendTask(expectPresent(made[2]).id, {
        text: "Also say goodbye.",
      });
      expect(tasksTold(ada).toSorted()).toEqual([1, 2]);
      expect(runsOf(world, expectPresent(made[2]).id)).toHaveLength(1);

      expectPresent(gates[0]).open();
      await runIs(world, expectPresent(made[0]).id, "completed");
      await runIs(world, expectPresent(made[2]).id, ["running", "completed"]);
      // Once it has started, the board says it waits for nothing.
      await until(
        () =>
          boardOf(world).find((one) => one.id === expectPresent(made[2]).id)
            ?.queueReason === null,
        "the board to say the third task waits for nothing",
      );
      const path = join(world.dataDir, "worktrees", "task-3");
      const third = made[2];
      assert.isDefined(third);
      expect(expectPresent(ada.told[2]).input).toBe(
        `${brief(third, conversation, path, fallbackBranch(third))}\n\n${chatInput(third, "Also say goodbye.")}`,
      );
      expectPresent(gates[1]).open();
      await runIs(world, expectPresent(made[1]).id, "completed");
      await runIs(world, expectPresent(made[2]).id, "completed");
      expect(tasksTold(ada).toSorted()).toEqual([1, 2, 3]);
    } finally {
      expectPresent(gates[0]).open();
      expectPresent(gates[1]).open();
      await world.stop();
    }
  });

  it("moves an ordinary reply to review without prompting again or posting a formal report", async () => {
    const ada = model(says("I found the cause."));
    const { world, conversation, task } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      const run = await runIs(world, made.id, "completed");
      expect(run).toMatchObject({ nudged: false, error: null });
      expect(ada.told.map((entry) => entry.input)).toEqual([
        brief(made, conversation, workspacePath(run), fallbackBranch(made)),
      ]);
      expect(kindsOf(world, made.id)).not.toContain("run_nudged");
      const replies = world
        .timeline(chat)
        .filter((row) => row.author === "agent");
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({
        status: "done",
        text: "I found the cause.",
      });
      expect(replies[0]?.data.taskReport).toBeUndefined();
      expect(
        logOf(world, made.id).filter((entry) => entry.kind === "status"),
      ).toMatchObject([
        { data: { to: "in_progress" } },
        { data: { to: "in_review" }, body: null },
      ]);
      expect(heldTask(world, made.id)).toMatchObject({
        status: "in_review",
        runStatus: "completed",
      });
    } finally {
      await world.stop();
    }
  });

  it.each(["later", "blocked"])(
    "keeps a task moved to %s while an ordinary reply is running",
    async (status) => {
      const gate = latch();
      const ada = model(async (turn) => {
        await holdsUntil(turn, gate);
        turn.say("Here is the result.");
      });
      const { world, task } = await yard({
        runtimes: [claude(ada.turn)],
        plain: true,
      });
      try {
        const made = await task({ title: "Investigate" });
        await page(world, made.id);
        await runIs(world, made.id, "running");
        await world.call("tasks", "update", { taskId: made.id, status });
        gate.open();
        await runIs(world, made.id, "completed");
        expect(heldTask(world, made.id)?.status).toBe(status);
      } finally {
        gate.open();
        await world.stop();
      }
    },
  );

  it("opens a long task without duplicating its comments and pages back to the report", async () => {
    const ada = model(async (turn, tools) => {
      await turn.tool("inspect", "{}", () => "result".repeat(1500));
      await served(tools).call("finish_task", { summary: "Ready." });
    }, finishes("Updated."));
    const fixture = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    const { world } = fixture;
    const reader = connect(
      `${world.host.url.replace("http://", "ws://")}/ws`,
      {},
      (target) => target.startsWith("tasks."),
    );
    try {
      await reader.greeted;
      const { id } = await fixture.task({ title: "Long discussion" });
      const { executionConversationId: chat } = await page(world, id);
      assert.isDefined(chat);
      await runIs(world, id, "completed");
      const file = await uploadTaskFile(world, chat, "notes.txt");
      await world.sendTask(id, { text: "Read notes", attachments: [file.id] });
      await runIs(world, id, "completed", 1);
      const board = world.host.product.tasks.board;
      const comments = Array.from(
        { length: 48 },
        (_, n) => `Note ${n}: ${"字".repeat(2048)}`,
      );
      for (const text of comments) {
        await board.postMessage(
          id,
          text,
          { kind: "user", agentId: null },
          { delivery: "record" },
        );
      }
      const target = `tasks.${id}`;
      const conversation = `conversations.${chat}`;
      reader.wire.subscribe(target);
      reader.wire.subscribe(conversation);
      const tail = () =>
        section<TimelineSection>(reader, conversation, "timeline");
      await until(
        () =>
          tail() !== undefined &&
          section(reader, target, "task") !== undefined &&
          logOf(world, id).some((row) => row.body === comments.at(-1)),
        "both views of the same long task",
      );
      const full = world.client.state().targets[target]?.sections;
      const compact = reader.state().targets[target]?.sections;
      assert.isDefined(full);
      assert.isDefined(compact);
      expect(compact.task).toEqual(full.task);
      expect(compact.usage).toEqual(full.usage);
      expect(bytes(compact)).toBeLessThan(bytes(full) - bytes(comments));
      expect(compact.activity).toBeUndefined();
      const starts = logOf(world, id).filter(
        (event) => event.kind === "run_started",
      );
      expect(starts).toHaveLength(2);
      expect(compact.runStarts).toEqual(
        Object.fromEntries(starts.map((row) => [row.runId, row.createdAt])),
      );
      const latest = tail();
      assert.isDefined(latest);
      const first = latest.messages[0];
      assert.isDefined(first);
      expect(latest.hasMore).toBe(true);
      const earlier = await world.call<HistoryResult>(
        "conversations",
        "history",
        { conversationId: chat, beforeSeq: first.seq },
      );
      const rows = [...earlier.messages, ...latest.messages];
      expect(earlier.hasMore).toBe(false);
      expect(rows.map((row) => row.seq)).toEqual(
        Array.from({ length: comments.length + 4 }, (_, i) => i + 1),
      );
      expect(rows.slice(4).map((row) => row.text)).toEqual(comments);
      expect(rows[1]).toMatchObject({
        text: "Ready.",
        data: { taskReport: true },
      });
      expect(rows[2]?.data.attachments).toEqual([file]);
      await world.call("tasks", "update", { taskId: id, title: "Renamed" });
      await until(
        () =>
          section<BoardTaskDetail>(reader, target, "task")?.title === "Renamed",
        "updated compact task",
      );
      expect(section(reader, target, "activity")).toBeUndefined();
    } finally {
      reader.close();
      await world.stop();
    }
  });

  it("keeps tool-heavy task replies together and loads the original process only on demand", async () => {
    const inspect = async (turn: ScriptedTurn) => {
      for (let i = 0; i < 24; i++) {
        await turn.tool(
          "inspect",
          JSON.stringify({ path: "config.json", body: "Only in details." }),
          () => "测".repeat(4000),
        );
      }
    };
    const closing = latch();
    const followUp = latch();
    const ada = model(
      async (turn, tools) => {
        await inspect(turn);
        await served(tools).call("finish_task", { summary: "Ready." });
        await waitFor(turn, closing.wait);
        turn.say("Closing.");
      },
      async (turn) => {
        await waitFor(turn, followUp.wait);
        await inspect(turn);
        turn.say("Yes.");
      },
      says("Only tests."),
      finishes("Updated."),
    );
    const { world, task, conversation } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      const made = await task({ title: "Greet" });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      await taskIs(world, made.id, "in_review");
      const active = expectPresent(
        world.timeline(chat).find((row) => row.data.taskReport === true),
      );
      expect(active.text).toBe("Ready.");
      closing.open();
      const first = await runIs(world, made.id, "completed");
      const report = expectPresent(world.row(chat, active.id));
      expect(report).toMatchObject({
        status: "done",
        text: "Ready.",
        data: { taskRunId: first.id, taskReport: true },
      });
      expect(report.revision).toBeGreaterThan(active.revision);
      expect(report.data.processDeferred).toBe(true);
      expect(JSON.stringify(report)).not.toContain("测".repeat(10));
      expect(JSON.stringify(report)).toContain("Closing.");
      expect(JSON.stringify(report)).not.toContain("Only in details.");
      expect(JSON.stringify(report)).toContain("config.json");
      const history = (args: object) =>
        world.call<HistoryResult>("conversations", "history", {
          conversationId: chat,
          ...args,
        });
      const details = () =>
        history({ aroundMessageId: report.id, limit: 1, includeProcess: true });
      const historyPage = await details();
      const full = expectPresent(historyPage.messages[0]);
      expect(full).toEqual(world.host.product.engine.timeline.get(report.id));
      expect(full.data.process).toEqual(
        expect.arrayContaining([{ type: "text", text: "Closing." }]),
      );
      expect(full.data.activity).toHaveLength(24);
      expect(JSON.stringify(full)).toContain("测".repeat(4000));
      expect(JSON.stringify(full)).toContain("Only in details.");
      expect(
        (await history({ aroundMessageId: report.id })).messages.at(-1),
      ).toEqual(report);
      const before = world.timeline(conversation.id);
      await world.sendTask(made.id, { text: "Did you test?" });
      await runIs(world, made.id, "running", 1);
      expect(world.row(chat, report.id)).toEqual(report);
      followUp.open();
      await runIs(world, made.id, "completed", 1);
      const live = world.timeline(chat);
      expect(live.slice(1).map((row) => row.text)).toEqual([
        "Ready.",
        "Did you test?",
        "Yes.",
      ]);
      expect(live[1]).toEqual(report);
      const historyPage2 = await history({
        beforeSeq: expectPresent(live[2]).seq,
      });
      expect(historyPage2.messages.at(-1)).toEqual(report);
      expect((await details()).messages).toEqual([full]);
      await world.sendTask(made.id, { text: "What changed?" });
      await runIs(world, made.id, "completed", 2);
      expect(world.timeline(conversation.id)).toEqual(before);
      expect(ada.told).toHaveLength(3);
      await world.sendTask(made.id, { text: "Report again." });
      await runIs(world, made.id, "completed", 3);
      const rows = (await history({})).messages;
      expect((await details()).messages).toEqual([full]);
      expect(rows.slice(1).map((row) => row.text)).toEqual([
        "Ready.",
        "Did you test?",
        "Yes.",
        "What changed?",
        "Only tests.",
        "Report again.",
        "Updated.",
      ]);
      expect(rows.filter((row) => row.data.taskReport)).toEqual([
        report,
        expect.objectContaining({ text: "Updated." }),
      ]);
      expect(ada.told).toHaveLength(4);
      expect(kindsOf(world, made.id)).not.toContain("run_nudged");
      // Task pages can carry over 512 KiB of actual text, but still page at 2 MiB.
      const { engine, views } = world.host.product;
      const append = () =>
        engine.timeline.append({
          conversationId: chat,
          author: "user",
          kind: "message",
          text: "字".repeat(300_000),
        });
      const large = [append(), append(), append()];
      expect(views.timeline(chat).messages.map((row) => row.id)).toEqual(
        large.slice(1).map((row) => row.id),
      );
      expect(
        views
          .history(chat, { beforeSeq: expectPresent(large[1]).seq })
          .messages.at(-1)?.id,
      ).toBe(expectPresent(large[0]).id);
    } finally {
      closing.open();
      followUp.open();
      await world.stop();
    }
  });

  it("keeps consecutive follow-ups separate from the original report", async () => {
    const ada = model(finishes("Ready."), says("Yes."), says("Only tests."));
    const { world, task, conversation } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      const made = await task({ title: "Greet" });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      await world.follow("inbox");
      const review = () =>
        section<InboxReview[]>(world.client, "inbox", "reviews")?.find(
          (item) => item.taskId === made.id,
        );
      await runIs(world, made.id, "completed");
      await until(() => review()?.summary === "Ready.", "initial review");
      const before = world.timeline(conversation.id).map((row) => row.id);
      for (const [index, text] of [
        "Did you test?",
        "What changed?",
      ].entries()) {
        const prior = review()?.id;
        assert.isDefined(prior);
        await world.sendTask(made.id, { text });
        await runIs(world, made.id, "completed", index + 1);
        expect(heldTask(world, made.id)?.status).toBe("in_review");
        const answer = index === 0 ? "Yes." : "Only tests.";
        await until(
          () => review()?.summary === answer,
          "latest reply in review",
        );
        expect(review()?.id).not.toBe(prior);
        await expect(
          world.call("inbox", "review", {
            taskId: made.id,
            id: prior,
            decision: "accept",
          }),
        ).rejects.toMatchObject({ problem: { code: "expired" } });
      }
      const replies = world
        .timeline(chat)
        .filter((row) => row.author === "agent");
      expect(replies.map((row) => row.text)).toEqual([
        "Ready.",
        "Yes.",
        "Only tests.",
      ]);
      expect(replies.filter((row) => row.data.taskReport)).toHaveLength(1);
      expect(world.timeline(conversation.id).map((row) => row.id)).toEqual(
        before,
      );
      expect(ada.told).toHaveLength(3);
      expect(kindsOf(world, made.id)).not.toContain("run_nudged");
    } finally {
      await world.stop();
    }
  });

  it("asks Pi once for a final answer after a thinking-only stop without replaying the task", async () => {
    const pi = model(async (turn) => {
      turn.say("Checking the files.");
      await turn.tool("read", "{}", () => "ok");
      turn.think("Considering the result.");
    }, says("The review is still in progress."));
    const { world, task } = await yard({
      runtime: "pi",
      runtimes: [runtimeOf("pi", pi.turn, "Pi")],
    });
    try {
      const made = await task({ title: "Review the migration" });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      const run = await runIs(world, made.id, "completed");
      expect(run.nudged).toBe(true);
      expect(runsOf(world, made.id)).toHaveLength(1);
      expect(pi.told).toHaveLength(2);
      expect(expectPresent(pi.told[1]).input).not.toContain(
        "Review the migration",
      );
      expect(expectPresent(pi.told[1]).input).toContain("Do not use tools");
      const replies = world
        .timeline(chat)
        .filter((row) => row.author === "agent");
      expect(replies).toHaveLength(1);
      expect(replies[0]?.text).toBe("The review is still in progress.");
      expect(replies[0]?.data.activity).toHaveLength(1);
      expect(replies[0]?.data.process).toContainEqual({
        type: "text",
        text: "Checking the files.",
      });
      expect(JSON.stringify(replies[0])).not.toContain(
        "Considering the result.",
      );
      expect(replies[0]?.data.process).not.toContainEqual({ type: "steer" });
      expect(heldTask(world, made.id)).toMatchObject({
        status: "in_review",
        runStatus: "completed",
      });
    } finally {
      await world.stop();
    }
  });

  it("stops after a second thinking-only Pi result and explains the missing answer", async () => {
    const pi = model(async (turn) => {
      turn.think("No answer.");
    });
    const { world, task } = await yard({
      runtime: "pi",
      runtimes: [runtimeOf("pi", pi.turn, "Pi")],
    });
    try {
      const made = await task({ title: "Review" });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      const run = await runIs(world, made.id, "failed");
      expect(world.timeline(chat).at(-1)?.data.code).toBe("pi_no_answer");
      expect(pi.told).toHaveLength(2);
      expect(run.error).toContain("Pi");
      expect(run.error).toContain("another model");
      expect(run.nudged).toBe(true);
    } finally {
      await world.stop();
    }
  });

  it("does not prompt Pi again after finish_task even if it ends with thinking", async () => {
    const pi = model(async (turn, tools) => {
      await served(tools).call("finish_task", { summary: "Reviewed." });
      turn.think("No more changes.");
    });
    const { world, task } = await yard({
      runtime: "pi",
      runtimes: [runtimeOf("pi", pi.turn, "Pi")],
    });
    try {
      const made = await task({ title: "Review" });
      await page(world, made.id);
      expect(await runIs(world, made.id, "completed")).toMatchObject({
        nudged: false,
      });
      expect(pi.told).toHaveLength(1);
    } finally {
      await world.stop();
    }
  });

  it("does not follow up after the user stops Pi during reasoning", async () => {
    const pi = model(async (turn) => {
      turn.think("Considering.");
      await new Promise<void>((resolve) => {
        turn.signal.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
    });
    const { world, task } = await yard({
      runtime: "pi",
      runtimes: [runtimeOf("pi", pi.turn, "Pi")],
    });
    try {
      const made = await task({ title: "Review" });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");
      await until(() => pi.told.length === 1, "Pi to start");
      await world.call("tasks", "interrupt", {
        taskId: made.id,
        runId: run.id,
      });
      expect(await runIs(world, made.id, "interrupted")).toMatchObject({
        nudged: false,
      });
      expect(pi.told).toHaveLength(1);
    } finally {
      await world.stop();
    }
  });

  it("fails an empty reply without a second turn", async () => {
    const ada = model(says("   "));
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet" });
      await page(world, made.id);
      expect(await runIs(world, made.id, "failed")).toMatchObject({
        nudged: false,
        error: "The run ended without a reply or a task report.",
      });
      expect(ada.told).toHaveLength(1);
    } finally {
      await world.stop();
    }
  });
});

/* ---------------------------------------------------------------- what a run reports to the chat */

describe("what a run reports back to the chat", () => {
  /** Whether the session's row says it was retired: what a client does not follow any more. */
  const retired = (world: World, sessionId: string): boolean => {
    const row = world.host.store.readOne(
      rowOf({ retired: sqlNumber }),
      "SELECT retired FROM session WHERE id = ?",
      sessionId,
    );
    return row === undefined || Number(row.retired) === 1;
  };

  /** The session a member of the chat holds now, as the host kept it. */
  const sideOf = (world: World, conversationId: string, agentId: string) =>
    world.host.store.readValue(
      sqlNullableText,
      "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
      conversationId,
      agentId,
    ) ?? null;

  it("keeps the report out of the project chat and its next prompt", async () => {
    const ada = model(async (turn, tools) => {
      // A conversation's session is opened with the tools it dispatches work through; a run's
      // with its task's, which are the ones that report.
      if (!(await servesRun(tools))) {
        turn.say("Here, and ready.");
      } else {
        await finishes("Added hello.txt.")(turn, tools);
      }
    });
    const { world, conversation, task } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      // The chat first, so its member holds a session that has already read something.
      const spoke = await world.send({
        conversationId: conversation.id,
        text: "say hello when you can",
      });
      await world.settled(
        conversation.id,
        expectPresent(spoke.replies[0]).id,
        "done",
      );

      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      await runIs(world, made.id, "completed");
      expect(
        world
          .timeline(conversation.id)
          .some((row) => row.data.event === "task_result"),
      ).toBe(false);
      const asked = await world.send({
        conversationId: conversation.id,
        text: "how did the task go?",
      });
      await world.settled(
        conversation.id,
        expectPresent(asked.replies[0]).id,
        "done",
      );
      expect(expectPresent(ada.told.at(-1)).input).not.toContain(
        "Added hello.txt.",
      );
    } finally {
      await world.stop();
    }
  });

  it("retires a run's session when the run is over, and the chat is told its history again", async () => {
    const held = latch();
    const ada = model(async (turn, tools) => {
      if (!(await servesRun(tools))) {
        turn.say("Here, and ready.");
        return;
      }
      turn.say("Working.");
      await waitFor(turn, held.wait);
      await finishes("Added hello.txt.")(turn, tools);
    });
    const { world, agent, conversation, task } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      const spoke = await world.send({
        conversationId: conversation.id,
        text: "say hello when you can",
      });
      await world.settled(
        conversation.id,
        expectPresent(spoke.replies[0]).id,
        "done",
      );
      const chat = sideOf(world, conversation.id, agent.id);
      expect(chat).not.toBe(null);

      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(run.sessionId));

      // The agent is put on another runtime while its run holds a session. The settings' op
      // refuses that while an agent works, so the change is made where it would be: what the run
      // is in is left to the run, and what the chat held is given up now.
      world.host.product.sessions.retireAgent(agent.id);
      expect(retired(world, expectPresent(chat))).toBe(true);
      expect(retired(world, expectPresent(run.sessionId))).toBe(false);

      held.open();
      await runIs(world, made.id, "completed");
      await until(
        () => retired(world, expectPresent(run.sessionId)),
        "the run's session to be retired",
      );

      // The chat's next turn is told the conversation again, including its own answer.
      const asked = await world.send({
        conversationId: conversation.id,
        text: "how did the task go?",
      });
      await world.settled(
        conversation.id,
        expectPresent(asked.replies[0]).id,
        "done",
      );
      const after = sideOf(world, conversation.id, agent.id);
      expect(after).not.toBe(null);
      expect(after).not.toBe(chat);
      const told = expectPresent(ada.told.at(-1)).input;
      // A fresh direct chat receives the full handoff, without task reports.
      expect(told).toContain("Every message of this conversation is below");
      expect(told).toContain("say hello when you can");
      expect(told).toContain("Ada:\nHere, and ready.");
      expect(told).not.toContain("Added hello.txt.");
      expect(told).toContain("how did the task go?");
    } finally {
      held.open();
      await world.stop();
    }
  });
});

/* ---------------------------------------------------------------- what a run does not change */

describe("what a run does not change", () => {
  it("retries a failed follow-up once in the same task chat without deleting history", async () => {
    const ada = model(finishes("First."), fails, finishes("Recovered."));
    const { world, task } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      const made = await task({ title: "Greet" });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      await runIs(world, made.id, "completed");
      const sent = await world.sendTask(made.id, { text: "Also in French" });
      const failed = await runIs(world, made.id, "failed", 1);
      expect(heldTask(world, made.id)?.status).toBe("in_progress");
      expect(world.host.product.tasks.inbox.review(made.id)).toBeUndefined();
      const retry = {
        conversationId: chat,
        messageId: expectPresent(
          world.timeline(chat).find((row) => row.data.taskRunId === failed.id),
        ).id,
      };
      await world.call("conversations", "retry", retry);
      await world.call("conversations", "retry", retry);
      const next = await runIs(world, made.id, "completed", 2);
      expect(next.sessionId).toBe(failed.sessionId);
      expect(ada.told.map((turn) => turn.input).slice(1)).toEqual([
        chatInput(made, "Also in French"),
        chatInput(made, "Also in French"),
      ]);
      expect(
        world
          .timeline(chat)
          .filter((row) => row.replyToId === sent.message.id)
          .map((row) => row.status),
      ).toEqual(["failed", "done"]);
      expect(
        world.timeline(chat).filter((row) => row.author === "user"),
      ).toHaveLength(2);
    } finally {
      await world.stop();
    }
  });
  it("can reassign a cancelled task before reopening without starting a run", async () => {
    const { world, task, agent, others } = await yard({
      runtimes: [claude(model(fails).turn)],
      others: [{ name: "Ben", runtime: "claude" }],
      plain: true,
    });
    try {
      const made = await task({ title: "Greet" });
      const taskPage = await page(world, made.id);
      const conversationId = expectPresent(taskPage.executionConversationId);
      await runIs(world, made.id, "failed");
      await world.call("tasks", "update", {
        taskId: made.id,
        status: "cancelled",
      });
      await world.call("conversations", "switchTaskAgent", {
        conversationId,
        previousAgentId: agent.id,
        agentId: expectPresent(others[0]).id,
      });
      await until(
        () =>
          heldTask(world, made.id)?.assigneeAgentId ===
          expectPresent(others[0]).id,
        "new executor",
      );
      expect(heldTask(world, made.id)?.status).toBe("cancelled");
      expect(runsOf(world, made.id)).toHaveLength(1);
    } finally {
      await world.stop();
    }
  });

  it("hands a failed follow-up to another agent in the same task chat and worktree", async () => {
    const ada = model(finishes("First result."), fails);
    const ben = model(finishes("Recovered."));
    const { world, task, agent, others } = await yard({
      runtimes: [claude(ada.turn), codex(ben.turn)],
      others: [{ name: "Ben", runtime: "codex" }],
    });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      await runIs(world, made.id, "completed");
      await world.sendTask(made.id, { text: "Also in French" });
      const failed = await runIs(world, made.id, "failed", 1);
      const reply = expectPresent(
        world.timeline(chat).find((row) => row.data.taskRunId === failed.id),
      );
      const change = {
        conversationId: chat,
        previousAgentId: agent.id,
        agentId: expectPresent(others[0]).id,
      };
      await world.call("conversations", "switchTaskAgent", change);
      await refused(
        world.call("conversations", "switchTaskAgent", change),
        "leader_changed",
      );
      await until(
        () => heldTask(world, made.id)?.assigneeAgentId === change.agentId,
        "new task executor",
      );
      expect(ben.told).toHaveLength(0);
      await refused(
        world.call("conversations", "send", {
          conversationId: chat,
          text: "Stale",
          expectedAgentId: agent.id,
        }),
        "leader_changed",
      );
      expect(world.members(chat).map((m) => m.agentId)).toEqual([
        change.agentId,
      ]);
      await world.call("conversations", "retry", {
        conversationId: chat,
        messageId: reply.id,
      });
      const next = await runIs(world, made.id, "completed", 2);
      expect(next.sessionId).not.toBe(failed.sessionId);
      expect(next.workspace).toBe(failed.workspace);
      expect(ben.told).toHaveLength(1);
      expect(expectPresent(ben.told[0]).input).toContain("First result.");
      expect(
        expectPresent(ben.told[0]).input.match(/Also in French/gu),
      ).toHaveLength(1);
      expect(
        world.timeline(chat).find((row) => row.id === reply.id)?.agentId,
      ).toBe(agent.id);
      expect(world.timeline(chat).at(-1)?.agentId).toBe(change.agentId);
    } finally {
      await world.stop();
    }
  });

  it("continues a Worker on another runtime binding in its existing chat and workspace", async () => {
    const first = model(finishes("Existing result."));
    const next = model(finishes("New result."));
    const { world, task, agent } = await yard({
      runtimes: [claude(first.turn), codex(next.turn)],
    });
    try {
      const made = await task({ title: "Continue" });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      const before = await runIs(world, made.id, "completed");
      const { agent: binding } = await world.call<
        AgentResults["resolveRuntime"]
      >("agents", "resolveRuntime", {
        runtime: "codex",
        model: "codex:worker",
        thinkingLevel: "high",
      });
      await world.call("conversations", "switchTaskAgent", {
        conversationId: chat,
        previousAgentId: agent.id,
        agentId: binding.id,
      });
      await world.sendTask(made.id, { text: "Continue from the first report" });
      const after = await runIs(world, made.id, "completed", 1);
      expect(after.sessionId).not.toBe(before.sessionId);
      expect(after.workspace).toBe(before.workspace);
      expect(next.told[0]?.input).toContain("Existing result.");
      expect(world.timeline(chat).at(-1)?.agentId).toBe(binding.id);
    } finally {
      await world.stop();
    }
  });

  it("retries a failed initial task without repeating its brief", async () => {
    const ada = model(fails, finishes("Recovered."));
    const { world, task } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      await runIs(world, made.id, "failed");
      const failed = expectPresent(world.timeline(chat).at(-1));
      await world.call("conversations", "retry", {
        conversationId: chat,
        messageId: failed.id,
      });
      await runIs(world, made.id, "completed", 1);
      expect(expectPresent(ada.told[1]).input).toBe(
        expectPresent(ada.told[0]).input,
      );
      expect(
        world.timeline(chat).filter((row) => row.author === "user"),
      ).toHaveLength(1);
    } finally {
      await world.stop();
    }
  });

  it("leaves the task where it is when the run fails", async () => {
    const ada = model(fails);
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const failed = await runIs(world, made.id, "failed");
      // Why, in a sentence a person reads; the runtime's own words go to the host's log.
      expect(failed.sessionId).not.toBe(null);
      expect(failed.error).toMatch(/Claude Code/u);
      expect(world.logs.join("\n")).toContain("the model could not be reached");
      expect(kindsOf(world, made.id)).toEqual([
        "created",
        "run_queued",
        "status",
        "run_started",
        "run_failed",
      ]);
      expect(await taskIs(world, made.id, "in_progress")).toMatchObject({
        runStatus: "failed",
      });
      // Nothing starts again by itself.
      expect(runsOf(world, made.id)).toHaveLength(1);
    } finally {
      await world.stop();
    }
  });

  it("leaves the task where it is when the run is interrupted", async () => {
    const ada = model(holds);
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(run.sessionId));

      const { task: after } = await world.call<TaskResults["interrupt"]>(
        "tasks",
        "interrupt",
        { taskId: made.id, runId: run.id },
      );
      expect(after.status).toBe("in_progress");
      expect(await runIs(world, made.id, "interrupted")).toMatchObject({
        id: run.id,
        error: "Stopped by the user.",
      });
      expect(logOf(world, made.id)).toContainEqual(
        expect.objectContaining({
          kind: "run_interrupted",
          runId: run.id,
          body: "Stopped by the user.",
        }),
      );
      await until(
        () => world.core(expectPresent(run.sessionId))?.running === false,
        "the stopped run's session to be quiet",
      );
      expect(await taskIs(world, made.id, "in_progress")).toMatchObject({
        runStatus: "interrupted",
      });

      // A run that ended cannot be stopped again, and one that is not there cannot at all.
      await expect(
        world.call("tasks", "interrupt", {
          taskId: made.id,
          runId: run.id,
        }),
      ).rejects.toThrow(/this run has already ended/u);
      await expect(
        world.call("tasks", "interrupt", {
          taskId: made.id,
          runId: "no-such-run",
        }),
      ).rejects.toThrow(/no such run: no-such-run/u);
    } finally {
      await world.stop();
    }
  });

  it("stops a run that waits before it ever starts", async () => {
    const ada = model(async (turn, tools) => {
      if (numberOf(turn.input) < 3) {
        await holds(turn, tools);
      }
      await finishes("Done.")(turn, tools);
    });
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = [
        await task({ title: "One" }),
        await task({ title: "Two" }),
        await task({ title: "Three", dependsOn: [{ task: "#1" }] }),
      ];
      for (const one of made) {
        await page(world, one.id);
      }
      await runIs(world, expectPresent(made[0]).id, "running");
      await runIs(world, expectPresent(made[1]).id, "running");
      const waiting = expectPresent(runOf(world, expectPresent(made[2]).id));
      await until(
        () =>
          runOf(world, expectPresent(made[2]).id)?.queueReason ===
          "waiting_deps",
        "the third run to wait",
      );
      await world.call("tasks", "interrupt", {
        taskId: expectPresent(made[2]).id,
        runId: waiting.id,
      });
      expect(
        await runIs(world, expectPresent(made[2]).id, "interrupted"),
      ).toMatchObject({
        id: waiting.id,
        sessionId: null,
        error: "Stopped by the user.",
      });
      expect(
        await taskIs(world, expectPresent(made[2]).id, "todo"),
      ).toMatchObject({
        runStatus: "interrupted",
      });
      expect(tasksTold(ada).toSorted()).toEqual([1, 2]);
    } finally {
      await world.stop();
    }
  });
});

/* ---------------------------------------------------------------- runs by hand */

describe("runs by hand", () => {
  it("reruns a task in a session that remembers nothing, on the worktree it already has", async () => {
    let kept = "";
    const looked = latch();
    const ada = model(
      async (turn, tools) => {
        const cwd = expectPresent(turn.options.cwd);
        writeFileSync(join(cwd, "hello.txt"), "Hello.\n");
        git(cwd, "add", ".");
        git(cwd, "commit", "--quiet", "-m", "Greet");
        await finishes("First pass.")(turn, tools);
      },
      async (turn, tools) => {
        // The first run's commit is where it left it.
        kept = readFileSync(
          join(expectPresent(turn.options.cwd), "hello.txt"),
          "utf8",
        );
        turn.say("On it again.");
        await waitFor(turn, looked.wait);
        await finishes("Second pass.")(turn, tools);
      },
    );
    const { world, repo, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({
        title: "Greet",
        description: "Say hello in hello.txt.",
      });
      await page(world, made.id);
      // The first run is quick: it commits, reports and is done.
      const first = await runIs(world, made.id, ["running", "completed"]);
      await runIs(world, made.id, "completed");
      await taskIs(world, made.id, "in_review");
      const path = expectPresent(first.workspace);
      expect(git(path, "log", "--oneline", "-1")).toMatch(/Greet$/u);

      const again = await world.call<TaskResults["rerun"]>("tasks", "rerun", {
        taskId: made.id,
      });
      // It may already be starting: a free slot is taken at once.
      expect(["queued", "starting"]).toContain(again.run.status);
      expect(again.run).toMatchObject({
        agentId: null,
        sessionId: null,
        continuesRunId: null,
        workspace: null,
      });
      expect(again.run).not.toHaveProperty("taskId");
      const second = await runIs(world, made.id, "running", 1);
      expect(await taskIs(world, made.id, "in_progress")).toMatchObject({
        runStatus: "running",
      });
      expect(second).toMatchObject({
        continuesRunId: null,
        workspace: path,
      });
      expect(second.sessionId).not.toBe(first.sessionId);
      expect(ada.told).toHaveLength(2);
      expect(ada.told[1]).toMatchObject({ cwd: path, steered: [] });
      // Told the whole brief again: it remembers nothing.
      expect(expectPresent(ada.told[1]).input).toBe(
        expectPresent(ada.told[0]).input,
      );
      looked.open();
      await runIs(world, made.id, "completed", 1);
      expect(kept).toBe("Hello.\n");
      // The worktree is the first run's: git knows one for the task, not two.
      expect(worktrees(repo)).toEqual([
        { path: repo, branch: "main" },
        { path, branch: fallbackBranch(made) },
      ]);
    } finally {
      looked.open();
      await world.stop();
    }
  });
  it("refuses to rerun a task that has a run that has not ended", async () => {
    const ada = model(holds);
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet" });
      await page(world, made.id);
      await runIs(world, made.id, "running");
      const currentTask = expectPresent(heldTask(world, made.id));
      await refused(
        world.call("conversations", "switchTaskAgent", {
          conversationId: expectPresent(currentTask.executionConversationId),
          previousAgentId: expectPresent(made.assigneeAgentId),
          agentId: expectPresent(made.assigneeAgentId),
        }),
        "leader_busy",
      );
      await expect(
        world.call("tasks", "rerun", { taskId: made.id }),
      ).rejects.toThrow(/this task already has a run that has not ended/u);
      expect(runsOf(world, made.id)).toHaveLength(1);
      await expect(
        world.call("tasks", "rerun", { taskId: "no-such-task" }),
      ).rejects.toThrow(/no such task: no-such-task/u);
    } finally {
      await world.stop();
    }
  });
});

/* ---------------------------------------------------------------- the queue */

describe("the queue", () => {
  it("releases review dependencies on an ordinary reply and waits for acceptance when required", async () => {
    const gate = latch();
    const ada = model(
      async (turn) => {
        await holdsUntil(turn, gate);
        turn.say("Ready to inspect.");
      },
      says("Reviewed."),
      says("Published."),
    );
    const { world, task, agent, conversation } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          conversationId: conversation.id,
          tasks: [
            { title: "Plan", assignee: agent.id },
            { title: "Prepare", assignee: agent.id, under: 0 },
          ],
        },
      );
      const [plan, first] = tasks;
      assert.isDefined(plan);
      assert.isDefined(first);
      const inspect = await task({
        title: "Inspect",
        dependsOn: [{ task: plan.id }],
      });
      const publish = await task({
        title: "Publish",
        dependsOn: [{ task: first.id, requireDone: true }],
      });
      await page(world, inspect.id);
      await page(world, publish.id);
      gate.open();
      await runIs(world, inspect.id, "completed");
      expect(world.host.product.tasks.board.find(plan.id)?.status).toBe(
        "in_review",
      );
      expect(world.host.product.tasks.inbox.review(plan.id)).toBeUndefined();
      expect(runOf(world, publish.id)?.queueReason).toBe("waiting_deps");
      const review = world.host.product.tasks.inbox.review(first.id);
      assert.isDefined(review);
      await world.call("inbox", "review", {
        taskId: first.id,
        id: review.id,
        decision: "accept",
      });
      await runIs(world, publish.id, "completed");
    } finally {
      gate.open();
      await world.stop();
    }
  });

  it("waits to start until what the task waits for is resolved", async () => {
    const gate = latch();
    const ada = model(async (turn, tools) => {
      if (numberOf(turn.input) === 1) {
        await holdsUntil(turn, gate);
      }
      await finishes(`Done: ${numberOf(turn.input)}.`)(turn, tools);
    });
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const first = await task({ title: "First" });
      const second = await task({
        title: "Second",
        dependsOn: [{ task: "#1" }],
      });
      await page(world, first.id);
      await page(world, second.id);
      await runIs(world, first.id, "running");
      await until(
        () => runOf(world, second.id)?.queueReason === "waiting_deps",
        "the second run to wait for the first task",
      );
      expect(await taskIs(world, second.id, "todo")).toMatchObject({
        runStatus: "queued",
      });
      expect(kindsOf(world, second.id)).toEqual([
        "created",
        "dependency",
        "run_queued",
      ]);
      expect(tasksTold(ada)).toEqual([1]);

      gate.open();
      await runIs(world, first.id, "completed");
      await taskIs(world, first.id, "in_review");
      await runIs(world, second.id, "completed");
      expect(tasksTold(ada)).toEqual([1, 2]);
      expect(await taskIs(world, second.id, "in_review")).toMatchObject({
        runStatus: "completed",
      });
    } finally {
      gate.open();
      await world.stop();
    }
  });

  it("starts every run at once, however many are already going", async () => {
    const gates = [latch(), latch(), latch()];
    const ada = model(async (turn, tools) => {
      const number = numberOf(turn.input);
      await holdsUntil(turn, expectPresent(gates[number - 1]));
      await finishes(`Done: ${number}.`)(turn, tools);
    });
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = [
        await task({ title: "One" }),
        await task({ title: "Two" }),
        await task({ title: "Three" }),
      ];
      for (const one of made) {
        await page(world, one.id);
      }
      // No run waits for another: all three are going together.
      for (const one of made) {
        await runIs(world, one.id, "running");
      }
      expect(tasksTold(ada).toSorted()).toEqual([1, 2, 3]);
      for (const one of made) {
        expect(await taskIs(world, one.id, "in_progress")).toMatchObject({
          runStatus: "running",
        });
      }

      for (const gate of gates) {
        gate.open();
      }
      for (const one of made) {
        await runIs(world, one.id, "completed");
      }
    } finally {
      for (const gate of gates) {
        gate.open();
      }
      await world.stop();
    }
  });

  it.each([
    { when: "before", stop: false },
    { when: "after", stop: false },
    { when: "before", stop: true },
  ])(
    "delivers input sent $when upstream cancellation exactly once unless stopped (stop: $stop)",
    async ({ when, stop }) => {
      const worker = model(holds, says("Understood."));
      const { world, task } = await yard({
        runtimes: [claude(worker.turn)],
        plain: true,
      });
      try {
        const upstream = await task({ title: "Upstream" });
        await until(() => worker.told.length === 1, "the upstream turn");
        const downstream = await task({
          title: "Downstream",
          dependsOn: [{ task: "#1" }],
        });
        const { executionConversationId } = await page(world, downstream.id);
        expect(runOf(world, downstream.id)?.queueReason).toBe("waiting_deps");
        const send = () =>
          world.sendTask(downstream.id, { text: "Do not edit project files." });
        if (when === "before") {
          await send();
        }
        await world.call("tasks", "update", {
          taskId: upstream.id,
          status: "cancelled",
        });
        await runIs(world, downstream.id, "interrupted");
        if (when === "after") {
          await send();
        }
        const detail = () =>
          world.host.product.tasks.board.detail(downstream.id);
        expect(detail()?.runs).toHaveLength(1);
        expect(detail()?.status).toBe("blocked");
        if (stop) {
          await world.call("conversations", "stop", {
            conversationId: expectPresent(executionConversationId),
          });
        }
        await world.call("tasks", "removeDependency", {
          taskId: downstream.id,
          dependsOn: "#1",
        });
        await runIs(world, downstream.id, "completed", 1);
        expect(detail()?.runs).toHaveLength(2);
        expect(worker.told).toHaveLength(2);
        expect(
          expectPresent(worker.told[1]).input.match(
            /Do not edit project files\./gu,
          ) ?? [],
        ).toHaveLength(stop ? 0 : 1);
      } finally {
        await world.stop();
      }
    },
  );

  it("waits for dependencies when a message wakes a never-started task", async () => {
    const gate = latch();
    const worker = model(async (turn, tools) => {
      await holdsUntil(turn, gate);
      await finishes("Ready.")(turn, tools);
    }, says("Received."));
    const { world, task } = await yard({
      runtimes: [claude(worker.turn)],
      plain: true,
    });
    try {
      await task({ title: "Upstream" });
      await until(() => worker.told.length === 1, "the upstream turn");
      const downstream = await task({
        title: "Downstream",
        dependsOn: [{ task: "#1" }],
      });
      const taskPage = await page(world, downstream.id);
      const first = expectPresent(taskPage.runs[0]);
      await world.call("tasks", "interrupt", {
        taskId: downstream.id,
        runId: first.id,
      });
      await world.sendTask(downstream.id, { text: "Include tests." });
      const detail = world.host.product.tasks.board.detail(downstream.id);
      expect(detail?.runs[1]?.queueReason).toBe("waiting_deps");
      gate.open();
      await runIs(world, downstream.id, "completed", 1);
      expect(expectPresent(worker.told[1]).input).toContain("Include tests.");
    } finally {
      gate.open();
      await world.stop();
    }
  });

  it("blocks a task whose dependency is cancelled, and starts it once the dependency is gone", async () => {
    const ada = model(async (turn, tools) => {
      if (numberOf(turn.input) === 1) {
        return holds(turn, tools);
      }
      await finishes("Done: second.")(turn, tools);
    });
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const first = await task({ title: "First" });
      const second = await task({
        title: "Second",
        dependsOn: [{ task: "#1" }],
      });
      await page(world, first.id);
      await page(world, second.id);
      await runIs(world, first.id, "running");
      await until(
        () => runOf(world, second.id)?.queueReason === "waiting_deps",
        "the second run to wait for the first task",
      );

      // What it waits for will never be done: the first task's run stops, and the second is
      // blocked, its own run withdrawn before it started.
      await world.call("tasks", "update", {
        taskId: first.id,
        status: "cancelled",
      });
      expect(await runIs(world, first.id, "interrupted")).toMatchObject({
        error: "The task is cancelled.",
      });
      expect(await taskIs(world, second.id, "blocked")).toMatchObject({
        runStatus: "interrupted",
      });
      expect(await runIs(world, second.id, "interrupted")).toMatchObject({
        sessionId: null,
      });
      expect(logOf(world, second.id)).toContainEqual(
        expect.objectContaining({
          kind: "dependency",
          data: expect.objectContaining({ action: "blocked", number: 1 }),
          actor: { kind: "system", agentId: null },
        }),
      );
      expect(tasksTold(ada)).toEqual([1]);

      // The user lets it go: back to todo, and its work starts.
      await world.call("tasks", "removeDependency", {
        taskId: second.id,
        dependsOn: "#1",
      });
      await runIs(world, second.id, ["running", "completed"], 1);
      await runIs(world, second.id, "completed", 1);
      expect(await taskIs(world, second.id, "in_review")).toMatchObject({
        runStatus: "completed",
      });
      expect(logOf(world, second.id)).toContainEqual(
        expect.objectContaining({
          kind: "dependency",
          data: expect.objectContaining({ action: "unblocked" }),
        }),
      );
      expect(tasksTold(ada)).toEqual([1, 2]);
    } finally {
      await world.stop();
    }
  });

  it("does not run a task that has subtasks: they run, and it takes its status from them", async () => {
    const ada = model(finishes("Step done."));
    const { world, agent, conversation } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          conversationId: conversation.id,
          tasks: [
            { title: "Plan", assignee: agent.id },
            { title: "Step", assignee: agent.id, under: 0 },
          ],
        },
      );
      const [parent, child] = tasks as [BoardTaskDetail, BoardTaskDetail];
      await page(world, parent.id);
      await page(world, child.id);
      await runIs(world, child.id, "completed");
      expect(runsOf(world, parent.id)).toEqual([]);
      expect(await taskIs(world, parent.id, "in_review")).toMatchObject({
        runStatus: null,
      });
      expect(expectPresent(heldTask(world, parent.id)).runStartedAt).toBe(null);
      expect(tasksTold(ada)).toEqual([2]);
    } finally {
      await world.stop();
    }
  });

  it("does not start a run on a runtime that takes no tools from the host", async () => {
    const ada = model(finishes("Never said."));
    const picky: Runtime = {
      ...scriptedRuntime({
        id: "codex",
        brand: { name: "Codex", icon: null },
        turn: ada.turn,
      }),
      refusedSessionOptions: { mcpServers: "takes no tools from the host" },
    };
    const { world, task } = await yard({
      runtimes: [picky],
      runtime: "codex",
    });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      expect(await runIs(world, made.id, "failed")).toMatchObject({
        sessionId: null,
        error:
          "Codex takes no tools from the host, so an agent on it cannot report on a task. Give the task to an agent on another runtime.",
      });
      // Nothing was opened for it: no turn, no session.
      expect(ada.told).toEqual([]);
      expect(
        Number(
          world.host.store.readValue(
            sqlNumber,
            "SELECT COUNT(*) FROM session s JOIN conversation c ON s.conversation_id=c.id WHERE c.task_id = ?",
            made.id,
          ),
        ),
      ).toBe(0);
      expect(kindsOf(world, made.id)).toEqual([
        "created",
        "run_queued",
        "run_failed",
      ]);
      expect(await taskIs(world, made.id, "todo")).toMatchObject({
        runStatus: "failed",
      });
    } finally {
      await world.stop();
    }
  });

  it("does not start a run on a runtime that cannot be asked what it takes, and says so", async () => {
    const ada = model(finishes("Never said."));
    // Whether the runtime takes the host's tools is asked of its installation before a run
    // starts. Here the asking itself fails, as it does when the machine does not answer in time.
    const unasked: Runtime = {
      ...claude(ada.turn),
      installation: async () => {
        throw new Error("claude --version timed out");
      },
    };
    const { world, task } = await yard({ runtimes: [unasked] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      expect(await runIs(world, made.id, "failed")).toMatchObject({
        sessionId: null,
        error: NOT_ASKED,
      });
      // What went wrong is the runtime's own words, in the host's log.
      expect(world.logs.join("\n")).toMatch(
        /could not be asked whether it takes the host's tools: .*claude --version timed out/u,
      );
      // Not knowing is not taken as knowing: nothing was opened for it, no turn, no session.
      expect(ada.told).toEqual([]);
      expect(
        Number(
          world.host.store.readValue(
            sqlNumber,
            "SELECT COUNT(*) FROM session s JOIN conversation c ON s.conversation_id=c.id WHERE c.task_id = ?",
            made.id,
          ),
        ),
      ).toBe(0);
      expect(kindsOf(world, made.id)).toEqual([
        "created",
        "run_queued",
        "run_failed",
      ]);
      expect(await taskIs(world, made.id, "todo")).toMatchObject({
        runStatus: "failed",
      });
    } finally {
      await world.stop();
    }
  });

  it("ends the runs a restart left going, as failures that say so, and starts the ones that waited", async () => {
    const gate = latch();
    const ada = model(async (turn, tools) => {
      const number = numberOf(turn.input);
      if (number === 1) {
        await holdsUntil(turn, gate);
      }
      await finishes(`Done: ${number}.`)(turn, tools);
    });
    const runtimes = [claude(ada.turn)];
    const before = await yard({ runtimes });
    try {
      const held = await before.task({ title: "Hold" });
      const waiting = await before.task({
        title: "After",
        dependsOn: [{ task: "#1" }],
      });
      await page(before.world, held.id);
      const taskPage = await page(before.world, waiting.id);
      const waitingChat = expectPresent(taskPage.executionConversationId);
      await runIs(before.world, held.id, "running");
      await until(
        () => runOf(before.world, waiting.id)?.queueReason === "waiting_deps",
        "the second run to wait for the first task",
      );

      await before.world.follow(`conversations.${waitingChat}`);
      expect(
        before.world.host.product.engine.timeline.active(waitingChat),
      ).toEqual([]);
      expect(before.world.members(waitingChat)).toMatchObject([
        { status: "queued" },
      ]);
      // The process under it goes: its client is cut off, and nothing of it is settled.
      before.world.client.close();
      const after = await yard({
        runtimes,
        dataDir: before.world.dataDir,
        name: "Bob",
      });
      try {
        await page(after.world, held.id);
        await page(after.world, waiting.id);
        expect(await runIs(after.world, held.id, "failed")).toMatchObject({
          error: REMEMBERED,
        });
        expect(logOf(after.world, held.id)).toContainEqual(
          expect.objectContaining({
            kind: "run_failed",
            body: REMEMBERED,
          }),
        );
        expect(await taskIs(after.world, held.id, "in_progress")).toMatchObject(
          {
            runStatus: "failed",
          },
        );
        expect(runsOf(after.world, held.id)).toHaveLength(1);
        // The run that waited is still there, waiting for what its task waits for.
        await until(
          () => runOf(after.world, waiting.id)?.queueReason === "waiting_deps",
          "the waiting run to still wait on the new host",
        );

        const timeline = after.world.host.product.engine.timeline;
        await after.world.follow(`conversations.${waitingChat}`);
        expect(timeline.active(waitingChat)).toEqual([]);
        expect(after.world.members(waitingChat)).toMatchObject([
          { status: "queued" },
        ]);

        // The waited-for task finishing resolves it: the waiting run starts on the new host.
        gate.open();
        await after.world.call("tasks", "rerun", { taskId: held.id });
        await runIs(after.world, held.id, "completed", 1);
        const waitingRun = await runIs(after.world, waiting.id, "completed");
        expect(waitingRun).toMatchObject({
          error: null,
        });
        const reply = after.world
          .timeline(waitingChat)
          .find((row) => row.data.taskRunId === waitingRun.id);
        expect(reply).toMatchObject({
          status: "done",
          replyToId: timeline.firstUserMessage(waitingChat)?.id,
        });
        expect(
          tasksTold(ada)
            .filter((number) => !Number.isNaN(number))
            .toSorted(),
        ).toEqual([1, 1, 2]);
      } finally {
        await after.world.halt();
      }
    } finally {
      gate.open();
      await before.world.halt();
      rmSync(before.world.dataDir, { recursive: true, force: true });
    }
  });

  it("places every pre-start message ahead of the execution reply in causal seq order (#239)", async () => {
    const depGate = latch();
    const startGate = latch();
    const runGate = latch();
    const ada = model(
      async (turn, tools) => {
        await holdsUntil(turn, depGate);
        await finishes("Dep done.")(turn, tools);
      },
      async (turn, tools) => {
        await expectPresent(tools).call("comment_task", {
          body: "Mid-run progress note.",
        });
        await see(turn, () => turn.steered.length > 0, "a mid-run user steer");
        await holdsUntil(turn, runGate);
        await finishes("Task 2 finished.")(turn, tools);
      },
      finishes("Task 2 round 2 finished."),
    );
    const { world, agent, others, task } = await yard({
      runtimes: [claude(ada.turn)],
      others: [{ name: "Leader", runtime: "claude" }],
      plain: true,
    });
    const leaderId = expectPresent(others[0]).id;
    let holdStarting: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const dep = await task({ title: "Upstream dep" });
      const target = await task({
        title: "Investigate ordering",
        dependsOn: [{ task: "#1" }],
      });
      await page(world, dep.id);
      const targetDetail = await page(world, target.id);
      const chat = expectPresent(targetDetail.executionConversationId);
      await world.follow(`conversations.${chat}`);
      await runIs(world, dep.id, "running");
      await until(
        () => runOf(world, target.id)?.queueReason === "waiting_deps",
        "target run queued on dependency",
      );

      // While queued, no reply row is persisted yet, while member status reflects queued.
      expect(world.timeline(chat)).toHaveLength(1);
      expect(world.members(chat)).toMatchObject([
        { agentId: agent.id, status: "queued" },
      ]);

      // Pre-start messages arriving while queued (`record` + `queue`).
      const board = world.host.product.tasks.board;
      await board.postMessage(
        target.id,
        "Pre-start leader record",
        { kind: "agent", agentId: leaderId },
        { delivery: "record", data: { taskRole: "leader" } },
      );
      await board.postMessage(
        target.id,
        "Pre-start leader queue",
        { kind: "agent", agentId: leaderId },
        { delivery: "queue", data: { taskRole: "leader" } },
      );

      // Hold the target run in `starting` (before `run_started`) to reproduce #239's exact window.
      const realRefusedOf = world.host.product.sessions.refusedOf.bind(
        world.host.product.sessions,
      );
      holdStarting = vi
        .spyOn(world.host.product.sessions, "refusedOf")
        .mockImplementationOnce(async (runtimeId, machineId) => {
          await startGate.wait;
          return realRefusedOf(runtimeId, machineId);
        });
      depGate.open();
      await runIs(world, dep.id, "completed");
      await runIs(world, target.id, "starting");
      expect(world.members(chat)).toMatchObject([
        { agentId: agent.id, status: "queued" },
      ]);

      // During `starting` (before `run_started`): Leader `steer` + user message arrive.
      await board.postMessage(
        target.id,
        "Pre-start leader steer",
        { kind: "agent", agentId: leaderId },
        { delivery: "steer", data: { taskRole: "leader" } },
      );
      const preUser = await world.sendTask(target.id, {
        text: "Pre-start user follow-up",
      });

      // Mark read through all pre-start rows before execution begins.
      const preRows = world.timeline(chat);
      expect(preRows.map((row) => row.text)).toEqual([
        "Investigate ordering",
        "Pre-start leader record",
        "Pre-start leader queue",
        "Pre-start leader steer",
        "Pre-start user follow-up",
      ]);
      const preLastSeq = expectPresent(preRows.at(-1)).seq;
      await world.call("conversations", "read", {
        conversationId: chat,
        seq: preLastSeq,
      });

      // Release `starting` so target run emits `run_started` and consumes pre-start inputs.
      startGate.open();
      const run1 = await runIs(world, target.id, "running");
      await turnUnderWay(world, expectPresent(run1.sessionId));
      await until(
        () =>
          world
            .timeline(chat)
            .some((row) => row.text === "Mid-run progress note."),
        "mid-run progress note",
      );

      // Mid-run user steer lands directly on the running reply.
      const midSteer = await world.sendTask(target.id, {
        text: "Mid-run user steer",
      });
      expect(midSteer.joined).toEqual([agent.id]);
      runGate.open();
      await runIs(world, target.id, "completed");

      expect(expectPresent(ada.told[1]).input).toContain(
        "Pre-start leader queue",
      );
      expect(expectPresent(ada.told[1]).input).toContain(
        "Pre-start leader steer",
      );
      expect(expectPresent(ada.told[1]).input).toContain(
        "Pre-start user follow-up",
      );

      const rows = world.timeline(chat);
      expect(rows.map((row) => row.text)).toEqual([
        "Investigate ordering",
        "Pre-start leader record",
        "Pre-start leader queue",
        "Pre-start leader steer",
        "Pre-start user follow-up",
        "Task 2 finished.",
        "Mid-run progress note.",
        "Mid-run user steer",
      ]);
      const seqs = rows.map((row) => row.seq);
      expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

      const reply1 = expectPresent(
        rows.find((row) => row.data.taskRunId === run1.id),
      );
      const startedEvent = expectPresent(
        logOf(world, target.id).find(
          (event) => event.kind === "run_started" && event.runId === run1.id,
        ),
      );
      expect(reply1.createdAt).toBeGreaterThanOrEqual(
        preUser.message.createdAt,
      );
      expect(Math.abs(reply1.createdAt - startedEvent.createdAt)).toBeLessThan(
        1000,
      );
      expect(reply1.replyToId).toBe(preUser.message.id);
      expect(midSteer.message.data.joinedReplies).toEqual({
        [agent.id]: reply1.id,
      });

      // Unread count reflects the completed reply (seq 6 > readSeq 5).
      const digest = world.host.product.engine.timeline.digest(
        chat,
        preLastSeq,
      );
      expect(digest.unread).toBeGreaterThanOrEqual(1);

      // Pagination across pages stays strictly monotonic in causal order.
      const page1 = await world.call<HistoryResult>(
        "conversations",
        "history",
        {
          conversationId: chat,
          limit: 3,
        },
      );
      const page2 = await world.call<HistoryResult>(
        "conversations",
        "history",
        {
          conversationId: chat,
          beforeSeq: expectPresent(page1.messages[0]).seq,
          limit: 3,
        },
      );
      const page3 = await world.call<HistoryResult>(
        "conversations",
        "history",
        {
          conversationId: chat,
          beforeSeq: expectPresent(page2.messages[0]).seq,
          limit: 3,
        },
      );
      expect(
        [...page3.messages, ...page2.messages, ...page1.messages].map(
          (row) => row.seq,
        ),
      ).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

      // Second run (follow-up) also appends cleanly after post-run comments.
      const round2User = await world.sendTask(target.id, {
        text: "Second round request",
      });
      const run2 = await runIs(world, target.id, "completed", 1);
      const afterRound2 = world.timeline(chat);
      const reply2 = expectPresent(
        afterRound2.find((row) => row.data.taskRunId === run2.id),
      );
      expect(reply2.seq).toBeGreaterThan(round2User.message.seq);
      expect(reply2.replyToId).toBe(round2User.message.id);
    } finally {
      holdStarting?.mockRestore();
      depGate.open();
      startGate.open();
      runGate.open();
      await world.stop();
    }
  });

  it("appends pre-start interruption and startup failure after pre-start comments and keeps retry idempotent", async () => {
    const depGate = latch();
    const failStartGate = latch();
    const ada = model(async (turn, tools) => {
      await holdsUntil(turn, depGate);
      await finishes("Dep done.")(turn, tools);
    }, finishes("Recovered after retry."));
    const { world, agent, others, task } = await yard({
      runtimes: [claude(ada.turn)],
      others: [{ name: "Leader", runtime: "claude" }],
      plain: true,
    });
    const leaderId = expectPresent(others[0]).id;
    let refuseOnce: ReturnType<typeof vi.spyOn> | undefined;
    try {
      // 1. Stopping a queued run via conversations.stop places stopped row after pre-start comments and returns it.
      const dep = await task({ title: "Hold dep" });
      const stoppedTask = await task({
        title: "Stop while queued",
        dependsOn: [{ task: "#1" }],
      });
      await page(world, dep.id);
      const taskPage = await page(world, stoppedTask.id);
      const stoppedChat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${stoppedChat}`);
      await runIs(world, dep.id, "running");
      await until(
        () => runOf(world, stoppedTask.id)?.queueReason === "waiting_deps",
        "queued task waiting",
      );
      await world.host.product.tasks.board.postMessage(
        stoppedTask.id,
        "Leader note before stop",
        { kind: "agent", agentId: leaderId },
        { delivery: "steer", data: { taskRole: "leader" } },
      );
      const stopResult = await world.call<ConversationResults["stop"]>(
        "conversations",
        "stop",
        {
          conversationId: stoppedChat,
        },
      );
      const interrupted = await runIs(world, stoppedTask.id, "interrupted");
      const stoppedRows = world.timeline(stoppedChat);
      expect(stoppedRows.map((row) => [row.text, row.status])).toEqual([
        ["Stop while queued", "done"],
        ["Leader note before stop", "done"],
        ["Stopped by the user.", "stopped"],
      ]);
      expect(expectPresent(stoppedRows[2]).data.taskRunId).toBe(interrupted.id);
      expect(stopResult.stopped.map((row) => row.id)).toEqual([
        expectPresent(stoppedRows[2]).id,
      ]);

      // 2. Startup failure after pre-start comment + user message appends at tail with inputIds and retries idempotently.
      depGate.open();
      await runIs(world, dep.id, "completed");
      refuseOnce = vi
        .spyOn(world.host.product.sessions, "refusedOf")
        .mockImplementationOnce(async () => {
          await failStartGate.wait;
          return { mcpServers: "refused" };
        });
      const failTask = await task({ title: "Fail on start" });
      const taskPage2 = await page(world, failTask.id);
      const failChat = expectPresent(taskPage2.executionConversationId);
      await world.follow(`conversations.${failChat}`);
      await runIs(world, failTask.id, "starting");
      await world.host.product.tasks.board.postMessage(
        failTask.id,
        "Leader note before start failure",
        { kind: "agent", agentId: leaderId },
        { delivery: "steer", data: { taskRole: "leader" } },
      );
      const preFailUser = await world.sendTask(failTask.id, {
        text: "User note before start failure",
      });
      failStartGate.open();
      const failedRun = await runIs(world, failTask.id, "failed");
      refuseOnce.mockRestore();
      const failRows = world.timeline(failChat);
      expect(failRows.map((row) => row.text)).toEqual([
        "Fail on start",
        "Leader note before start failure",
        "User note before start failure",
        expect.stringContaining("takes no tools from the host"),
      ]);
      const failedReply = expectPresent(
        failRows.find((row) => row.data.taskRunId === failedRun.id),
      );
      expect(failedReply.status).toBe("failed");
      expect(failedReply.seq).toBe(expectPresent(failRows.at(-1)).seq);
      expect(failedReply.replyToId).toBe(preFailUser.message.id);
      expect(failedReply.data.inputIds).toHaveLength(2);
      expect(world.members(failChat)).toMatchObject([
        { agentId: agent.id, status: "idle" },
      ]);

      // Double retry must be idempotent and re-deliver both pre-start inputs.
      const retryArgs = {
        conversationId: failChat,
        messageId: failedReply.id,
      };
      await Promise.all([
        world.call("conversations", "retry", retryArgs),
        world.call("conversations", "retry", retryArgs),
      ]);
      const retriedRun = await runIs(world, failTask.id, "completed", 1);
      expect(runsOf(world, failTask.id)).toHaveLength(2);
      expect(expectPresent(ada.told.at(-1)).input).toContain(
        "Leader note before start failure",
      );
      expect(expectPresent(ada.told.at(-1)).input).toContain(
        "User note before start failure",
      );
      const retriedReply = expectPresent(
        world
          .timeline(failChat)
          .find((row) => row.data.taskRunId === retriedRun.id),
      );
      expect(retriedReply.seq).toBeGreaterThan(failedReply.seq);
      expect(retriedReply.status).toBe("done");
    } finally {
      refuseOnce?.mockRestore();
      depGate.open();
      failStartGate.open();
      await world.stop();
    }
  });

  it("folds pre-start inputs arriving during async memory loading into the starting run and reuses legacy queued rows", async () => {
    const memoryGate = latch();
    const memoryEntered = latch();
    const legacyDepGate = latch();
    const ada = model(
      finishes("Handled late pre-start input."),
      async (turn, tools) => {
        await holdsUntil(turn, legacyDepGate);
        await finishes("Legacy dep done.")(turn, tools);
      },
      finishes("Legacy row reused."),
    );
    const { world, agent, others, task } = await yard({
      runtimes: [claude(ada.turn)],
      others: [{ name: "Leader", runtime: "claude" }],
      plain: true,
    });
    const leaderId = expectPresent(others[0]).id;
    let holdMemory: ReturnType<typeof vi.spyOn> | undefined;
    try {
      // 1. A Leader comment arriving while memoryNote awaits is folded into Run 1 (no orphan Run 2).
      holdMemory = vi
        .spyOn(world.host.product.engine, "memoryNote")
        .mockImplementationOnce(async () => {
          memoryEntered.open();
          await memoryGate.wait;
          return "";
        });
      const target = await task({ title: "Late pre-start input" });
      const taskPage = await page(world, target.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      await memoryEntered.wait;
      await world.host.product.tasks.board.postMessage(
        target.id,
        "Leader note during memoryNote",
        { kind: "agent", agentId: leaderId },
        { delivery: "steer", data: { taskRole: "leader" } },
      );
      memoryGate.open();
      const run = await runIs(world, target.id, "completed");
      expect(runsOf(world, target.id)).toHaveLength(1);
      expect(expectPresent(ada.told[0]).input).toContain(
        "Leader note during memoryNote",
      );
      expect(world.timeline(chat).map((row) => row.text)).toEqual([
        "Late pre-start input",
        "Leader note during memoryNote",
        "Handled late pre-start input.",
      ]);
      expect(
        world.timeline(chat).find((row) => row.data.taskRunId === run.id)?.seq,
      ).toBe(3);

      // 2. An upgraded DB carrying a legacy `queued` reply row reuses it cleanly on start.
      const depTask = await task({ title: "Legacy dep" });
      const legacyTask = await task({
        title: "Legacy queued row",
        dependsOn: [{ task: `#${depTask.number}` }],
      });
      await page(world, depTask.id);
      const taskPage2 = await page(world, legacyTask.id);
      const legacyChat = expectPresent(taskPage2.executionConversationId);
      await world.follow(`conversations.${legacyChat}`);
      await until(
        () => runOf(world, legacyTask.id)?.queueReason === "waiting_deps",
        "legacy queued run waiting on dep",
      );
      const waitingRun = expectPresent(runOf(world, legacyTask.id));
      const timeline = world.host.product.engine.timeline;
      const firstRequest = expectPresent(timeline.firstUserMessage(legacyChat));
      const legacyRow = timeline.reply(legacyChat, agent.id, firstRequest);
      timeline.setData(legacyRow.id, {
        taskRunId: waitingRun.id,
        taskRole: "executor",
      });
      legacyDepGate.open();
      const legacyCompleted = await runIs(world, legacyTask.id, "completed");
      expect(
        world
          .timeline(legacyChat)
          .filter((row) => row.data.taskRunId === legacyCompleted.id),
      ).toMatchObject([
        { id: legacyRow.id, status: "done", replyToId: firstRequest.id },
      ]);
    } finally {
      holdMemory?.mockRestore();
      memoryGate.open();
      legacyDepGate.open();
      await world.stop();
    }
  });
});

/* ---------------------------------------------------------------- the worktree */

describe("the worktree", () => {
  const loginProject = async () => {
    const ada = model(finishes("Done."));
    const setup = await yard({ runtimes: [claude(ada.turn)] });
    const { world, repo, project } = setup;
    const start = async (title: string) => {
      const { id } = await setup.task({ title, branchSlug: "fix-login" });
      await page(world, id);
      const run = await runIs(world, id, "completed");
      return { id, path: workspacePath(run) };
    };
    return { world, repo, project, start };
  };

  it("never takes back a name reused after deleting a merged task branch", async () => {
    const { world, repo, project, start } = await loginProject();
    try {
      const made = await start("Login");
      const remove = async () =>
        world.call("workspaces", "remove", {
          keys: [`task:${made.id}:${project.primaryDirectoryId}`],
          deleteBranches: true,
        });
      expect(await remove()).toMatchObject({ rows: [{ branch: "deleted" }] });
      const original = "yuki/fix-login";
      const base = git(repo, "rev-parse", "HEAD");
      git(repo, "switch", "-qc", original);
      git(repo, "commit", "--allow-empty", "-qm", "Unrelated work");
      const userTip = git(repo, "rev-parse", "HEAD");
      git(repo, "switch", "-q", "main");
      await world.call("tasks", "setSettings", { branchPrefix: "team" });
      await world.call("tasks", "rerun", { taskId: made.id });
      const path = workspacePath(await runIs(world, made.id, "completed", 1));
      expect(git(path, "branch", "--show-current")).toBe(`${original}-2`);
      expect(git(path, "rev-parse", "HEAD")).toBe(base);
      git(repo, "merge", "--ff-only", original);
      expect(await remove()).toMatchObject({ rows: [{ branch: "deleted" }] });
      expect(git(repo, "rev-parse", original)).toBe(userTip);
    } finally {
      await world.stop();
    }
  }, 30_000);

  it("keeps the allocated branch across title and prefix edits and deletes only that task's merged branch", async () => {
    const { world, repo, project, start } = await loginProject();
    try {
      const first = await start("Repair sign-in");
      const second = await start("Fix retry");
      expect(heldTask(world, first.id)?.workspace.branch).toBe(
        "yuki/fix-login",
      );
      expect(git(second.path, "branch", "--show-current")).toBe(
        "yuki/fix-login-2",
      );
      await world.call("tasks", "setSettings", { branchPrefix: "team/web" });
      await world.call("tasks", "update", {
        taskId: second.id,
        title: "Fix expired sessions",
      });
      await world.call("tasks", "rerun", { taskId: second.id });
      const again = await runIs(world, second.id, "completed", 1);
      expect(again.workspace).toBe(second.path);
      expect(heldTask(world, second.id)?.workspace.branch).toBe(
        "yuki/fix-login-2",
      );
      expect(
        await world.call("workspaces", "remove", {
          keys: [`task:${second.id}:${project.primaryDirectoryId}`],
          deleteBranches: true,
        }),
      ).toMatchObject({ rows: [{ outcome: "removed" }] });
      expect(git(repo, "branch", "--list", "yuki/fix-login-2")).toBe("");
      expect(git(repo, "branch", "--list", "yuki/fix-login")).toContain(
        "yuki/fix-login",
      );
      const next = await start("Login");
      expect(heldTask(world, next.id)?.workspace.branch).toBe(
        "team/web/fix-login",
      );
      await world.call("tasks", "setSettings", { branchPrefix: "yuki" });
      // Cleanup leaves a rerunnable task. Its recorded name must stay reserved.
      const third = await start("Fix logout");
      expect(heldTask(world, third.id)?.workspace.branch).toBe(
        "yuki/fix-login-3",
      );
    } finally {
      await world.stop();
    }
  }, 30_000);

  it("takes a finished task's worktree away when it is clean, keeps a dirty one, and keeps every branch", async () => {
    const ada = model(async (turn, tools) => {
      const cwd = expectPresent(turn.options.cwd);
      if (turn.input.includes('"Clean"')) {
        writeFileSync(join(cwd, "clean.txt"), "clean\n");
        git(cwd, "add", ".");
        git(cwd, "commit", "--quiet", "-m", "Clean");
      } else {
        writeFileSync(join(cwd, "dirty.txt"), "dirty\n");
      }
      await finishes("Done.")(turn, tools);
    });
    const { world, repo, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const clean = await task({ title: "Clean" });
      const dirty = await task({ title: "Dirty" });
      for (const one of [clean, dirty]) {
        await page(world, one.id);
        await runIs(world, one.id, "completed");
      }
      const cleanAt = expectPresent(
        expectPresent(runOf(world, clean.id)).workspace,
      );
      const dirtyAt = expectPresent(
        expectPresent(runOf(world, dirty.id)).workspace,
      );
      expect(
        worktrees(repo)
          .map((one) => one.path)
          .sort(),
      ).toEqual([repo, cleanAt, dirtyAt].sort());

      // Finished: a clean worktree goes; its branch, with what was committed, stays.
      await world.call("tasks", "update", {
        taskId: clean.id,
        status: "done",
      });
      await until(
        () => !worktrees(repo).some((one) => one.path === cleanAt),
        "the clean worktree to be taken away",
      );
      expect(existsSync(cleanAt)).toBe(false);
      expect(
        git(repo, "log", "--oneline", "-1", fallbackBranch(clean)),
      ).toMatch(/Clean$/u);

      // A dirty one stays, with what was left in it: that is the work under review.
      await world.call("tasks", "update", {
        taskId: dirty.id,
        status: "done",
      });
      await taskIs(world, dirty.id, "done");
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
      expect(
        worktrees(repo)
          .map((one) => one.path)
          .sort(),
      ).toEqual([repo, dirtyAt].sort());
      expect(git(dirtyAt, "status", "--porcelain")).toBe("?? dirty.txt");
      expect(
        git(repo, "branch", "--list", "yuki/*")
          .split("\n")
          // `*` is the checkout's own; `+` is one a worktree is on.
          .map((line) => line.replace(/^[*+]?\s*/u, "").trim())
          .sort(),
      ).toEqual([fallbackBranch(clean), fallbackBranch(dirty)].toSorted());
    } finally {
      await world.stop();
    }
  });

  it("takes the next of its names when another task of the repository has the first, is found again on it, and is built on under that name", async () => {
    const ada = model(async (turn, tools) => {
      const number = numberOf(turn.input);
      const cwd = expectPresent(turn.options.cwd);
      // Once: a run again finds the work committed.
      if (number === 1 && !existsSync(join(cwd, "on-task.txt"))) {
        writeFileSync(join(cwd, "on-task.txt"), "on the task's branch\n");
        git(cwd, "add", ".");
        git(cwd, "commit", "--quiet", "-m", "On task");
      }
      await finishes(`Done: ${number}.`)(turn, tools);
    });
    const setup = await yard({
      runtimes: [claude(ada.turn)],
    });
    const { world, repo, agent, conversation } = setup;
    try {
      // An unrelated worktree already occupies the preferred name.
      const other = join(
        world.dataDir,
        "another-host",
        "worktrees",
        "another-project",
      );
      mkdirSync(other, { recursive: true });
      git(repo, "worktree", "add", "-b", "yuki/add-login", other);
      const {
        tasks: [first],
      } = await world.call<TaskResults["create"]>("tasks", "create", {
        conversationId: conversation.id,
        status: "backlog",
        tasks: [
          { title: "First", branchSlug: "add-login", assignee: agent.id },
        ],
      });
      assert.isDefined(first);
      // The second builds on the first, named before the first ran: by its number.
      const second = await setup.task({
        title: "Second",
        branchSlug: "test-login",
        dependsOn: [{ task: "#1" }],
      });
      await page(world, first.id);
      await page(world, second.id);
      expect(heldTask(world, second.id)?.workspace.base).toBeNull();
      await world.call("tasks", "update", { taskId: first.id, status: "todo" });
      // The branch gets a collision suffix. The directory keeps its task number.
      const marked = "yuki/add-login-2";
      const path = join(world.dataDir, "worktrees", "task-1");
      const startHead = git(repo, "rev-parse", "HEAD");
      await runIs(world, first.id, "completed", 0);
      expect(expectPresent(heldTask(world, first.id)).workspace).toEqual({
        mode: "worktree",
        base: null,
        baseRef: "main",
        baseCommit: startHead,
        baseSync: {
          status: "no_upstream",
          baseRef: "main",
          localBranch: "main",
          startCommit: startHead,
          note: "Local branch main has no upstream tracking branch; started from local commit.",
        },
        path,
        branch: marked,
      });
      expect(git(path, "log", "--oneline", "-1")).toMatch(/On task$/u);
      // The other's is left as it was.
      expect(git(other, "status", "--porcelain")).toBe("");
      // The second began where the first worked, under the name the first took; its own is the
      // name nobody has.
      await runIs(world, second.id, "completed");
      expect(heldTask(world, second.id)?.workspace.branch).toBe(
        "yuki/test-login",
      );
      const currentRun = expectPresent(runOf(world, second.id));
      expect(
        git(expectPresent(currentRun.workspace), "rev-parse", "HEAD"),
      ).toBe(git(repo, "rev-parse", marked));
      expect(
        worktrees(repo)
          .map((one) => one.branch)
          .sort(),
      ).toEqual(["main", "yuki/add-login", marked, "yuki/test-login"]);
      // Asked again, it is the same worktree on the same branch.
      await world.call<TaskResults["rerun"]>("tasks", "rerun", {
        taskId: first.id,
      });
      await runIs(world, first.id, "completed", 1);
      expect(expectPresent(heldTask(world, first.id)).workspace.branch).toBe(
        marked,
      );
      // The worktree gone with the task's finishing, and the task back: made again on its branch,
      // with what it holds, and on no other name.
      await world.call("tasks", "update", {
        taskId: first.id,
        status: "done",
      });
      await until(
        () => !worktrees(repo).some((one) => one.branch === marked),
        "the worktree to be taken away",
      );
      await world.call("tasks", "update", { taskId: first.id, status: "todo" });
      await world.call<TaskResults["rerun"]>("tasks", "rerun", {
        taskId: first.id,
      });
      await runIs(world, first.id, "completed", 2);
      expect(expectPresent(heldTask(world, first.id)).workspace.branch).toBe(
        marked,
      );
      expect(git(path, "log", "--oneline", "-1")).toMatch(/On task$/u);
      // (`+` is a branch a worktree is on.)
      expect(
        git(repo, "branch", "--list", "yuki/add-login-*").replaceAll(
          /^[*+]?\s*/gmu,
          "",
        ),
      ).toBe(marked);
    } finally {
      await world.stop();
    }
  }, 60_000);

  it("starts where the task says, or where the task it waits for works, or at the project's HEAD", async () => {
    const ada = model(async (turn, tools) => {
      const number = numberOf(turn.input);
      if (number === 1) {
        const cwd = expectPresent(turn.options.cwd);
        writeFileSync(join(cwd, "on-task.txt"), "on the task's branch\n");
        git(cwd, "add", ".");
        git(cwd, "commit", "--quiet", "-m", "On task");
      }
      await finishes(`Done: ${number}.`)(turn, tools);
    });
    const { world, repo, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      // A branch of the project, ahead of what the checkout is on.
      git(repo, "checkout", "--quiet", "-b", "feature");
      writeFileSync(join(repo, "feature.txt"), "feature\n");
      git(repo, "add", ".");
      git(repo, "commit", "--quiet", "-m", "Feature");
      git(repo, "checkout", "--quiet", "main");

      const named = await task({ title: "Named", base: "feature" });
      const waiting = await task({
        title: "Waiting",
        dependsOn: [{ task: "#1" }],
      });
      const plain = await task({ title: "Plain" });
      for (const one of [named, waiting, plain]) {
        await page(world, one.id);
        await runIs(world, one.id, "completed");
      }
      expect(expectPresent(heldTask(world, named.id)).workspace).toMatchObject({
        base: "feature",
      });
      expect(
        expectPresent(heldTask(world, waiting.id)).workspace,
      ).toMatchObject({
        base: fallbackBranch(named),
      });
      expect(expectPresent(heldTask(world, plain.id)).workspace).toMatchObject({
        base: null,
      });

      // Each worktree is where its base was when it was made.
      const at = (made: BoardTaskDetail) =>
        expectPresent(expectPresent(runOf(world, made.id)).workspace);
      // The first began at `feature`, and committed once there.
      expect(
        git(at(named), "log", "--format=%s", "--reverse").split("\n"),
      ).toEqual(["First", "Feature", "On task"]);
      // The second began where the first was working, with what it had committed.
      expect(git(at(waiting), "rev-parse", "HEAD")).toBe(
        git(repo, "rev-parse", fallbackBranch(named)),
      );
      expect(git(at(plain), "rev-parse", "HEAD")).toBe(
        git(repo, "rev-parse", "main"),
      );
    } finally {
      await world.stop();
    }
  });

  it("is made by the git the host was given; one that cannot be run fails the run", async () => {
    const real = execFileSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).trim();
    const dir = mkdtempSync(join(tmpdir(), "yuki-git-"));
    try {
      // A git that writes down what it is asked, then is the machine's.
      const calls = join(dir, "calls");
      const noted = join(dir, "noted-git");
      writeFileSync(
        noted,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\nexec "${real}" "$@"\n`,
      );
      chmodSync(noted, 0o755);
      const ada = model(finishes("Done."));
      const notedWorld = await yard({
        runtimes: [claude(ada.turn)],
        git: noted,
      });
      try {
        const made = await notedWorld.task({ title: "Greet" });
        await page(notedWorld.world, made.id);
        const path = await runIs(notedWorld.world, made.id, "completed").then(
          (run) => expectPresent(run.workspace),
        );
        const asked = readFileSync(calls, "utf8").trim().split("\n");
        const head = git(notedWorld.repo, "rev-parse", "HEAD");
        expect(asked.at(-1)).toBe(
          `-C ${notedWorld.repo} worktree add --no-track -b ${fallbackBranch(made)} ${path} ${head}`,
        );
        // Asked before the worktree is, as the board chose where the task works. (The project
        // itself is asked of git first, when it is made.)
        expect(asked).toContain(`rev-parse --is-inside-work-tree`);
        expect(asked.indexOf(`rev-parse --is-inside-work-tree`)).toBeLessThan(
          asked.length - 1,
        );
      } finally {
        await notedWorld.world.stop();
      }

      // A git that is not there: the task is still made for a worktree (the machine could not be
      // asked), and the run fails, saying what it could not do — in a sentence a page reads. What
      // git said (that there is no such program) is in the host's log alone.
      const far = model(finishes("Never said."));
      const noGit = await yard({
        runtimes: [claude(far.turn)],
        git: join(dir, "no-such-git"),
      });
      try {
        const made = await noGit.task({ title: "Greet" });
        await page(noGit.world, made.id);
        expect(await runIs(noGit.world, made.id, "failed")).toMatchObject({
          sessionId: null,
          error: NO_GIT,
        });
        expect(noGit.world.logs.join("\n")).toMatch(
          /the worktree could not be made: git could not be run: spawn .* ENOENT/u,
        );
        expect(far.told).toEqual([]);
        expect(heldTask(noGit.world, made.id)).toMatchObject({
          status: "todo",
          workspace: { mode: "worktree", path: null, branch: null },
        });
      } finally {
        await noGit.world.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs a task of a project that is not a repository in the project's directory", async () => {
    const ada = model(finishes("Done in place."));
    const { world, repo, conversation, task } = await yard({
      runtimes: [claude(ada.turn)],
      isRepository: async () => false,
      plain: true,
    });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const run = await runIs(world, made.id, "completed");
      expect(run.workspace).toBe(repo);
      expect(expectPresent(heldTask(world, made.id)).workspace).toEqual({
        mode: "local",
        base: null,
        path: null,
        branch: null,
      });
      expect(ada.told).toHaveLength(1);
      expect(expectPresent(ada.told[0]).cwd).toBe(repo);
      expect(expectPresent(ada.told[0]).input).toBe(
        brief(made, conversation, repo, null),
      );
      expect(existsSync(join(world.dataDir, "worktrees"))).toBe(false);
    } finally {
      await world.stop();
    }
  });
});

/* ---------------------------------------------------------------- stopping */

describe("stopping", () => {
  it("stops the run when the task is cancelled, done or archived", async () => {
    const ada = model(holds);
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const cancelled = await task({ title: "Cancel me" });
      const away = await task({ title: "Put me away" });
      const done = await task({ title: "Finish me" });
      for (const one of [cancelled, away, done]) {
        await page(world, one.id);
      }
      await runIs(world, cancelled.id, "running");
      await runIs(world, away.id, "running");
      await runIs(world, done.id, "running");

      // Archiving under a run is refused unless the call says to stop it.
      await expect(
        world.call("tasks", "archive", { taskId: away.id }),
      ).rejects.toThrow(
        /#2 has a run that has not ended; archiving stops it \(stopRuns\)/u,
      );
      expect(expectPresent(heldTask(world, away.id)).archivedAt ?? null).toBe(
        null,
      );
      await world.call("tasks", "archive", {
        taskId: away.id,
        stopRuns: true,
      });
      expect(await runIs(world, away.id, "interrupted")).toMatchObject({
        error: "The task is archived.",
      });

      await world.call("tasks", "update", {
        taskId: cancelled.id,
        status: "cancelled",
      });
      expect(await runIs(world, cancelled.id, "interrupted")).toMatchObject({
        error: "The task is cancelled.",
      });
      expect(await taskIs(world, cancelled.id, "cancelled")).toMatchObject({
        runStatus: "interrupted",
      });

      // Done stops a run that is going too.
      await world.call("tasks", "update", { taskId: done.id, status: "done" });
      expect(await runIs(world, done.id, "interrupted")).toMatchObject({
        error: "The task is done.",
      });
      expect(tasksTold(ada).toSorted()).toEqual([1, 2, 3]);
    } finally {
      await world.stop();
    }
  });

  it("protects the running executor and still accepts its report after a refused deletion", async () => {
    const stopped = latch();
    const said: { text: string; refused: boolean }[] = [];
    const ada = model(async (turn, tools) => {
      turn.say("Working.");
      await stopped.wait;
      said.push(
        await served(tools).call("finish_task", { summary: "Done, honestly." }),
      );
    });
    const { world, agent, task } = await yard({
      runtimes: [lingering(ada.turn)],
    });
    try {
      const made = await task({ title: "Greet" });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(run.sessionId));
      // An agent that is running a task is not deleted while it does (the work would have
      // nobody to answer for it): the project needs no configuration for that.
      await refused(
        world.call("agents", "delete", { agentId: agent.id }),
        "agent_in_use",
      );
      expect((await runIs(world, made.id, "running")).id).toBe(run.id);
      stopped.open();
      expect((await runIs(world, made.id, "completed")).id).toBe(run.id);
      await until(() => said.length === 1, "report acknowledged");
      expect(said[0]?.refused).toBe(false);
      // Once the run has completed, the idle executor can be deleted while keeping its history.
      await world.call("agents", "delete", { agentId: agent.id });
      expect(world.agents().some((one) => one.id === agent.id)).toBe(false);
      expect((await runIs(world, made.id, "completed")).id).toBe(run.id);
    } finally {
      stopped.open();
      await world.stop();
    }
  });
});

/* ---------------------------------------------------------------- the host's tools */

describe("the host's tools", () => {
  it("routes a Worker message across active projects while refusing archived projects, backlog tasks, self, and keeping sessions per task", async () => {
    const replies: { text: string; refused: boolean }[] = [];
    const ada = model(
      async (turn, tools) => {
        await served(tools).call("finish_task", { summary: "First report." });
        turn.say("Ready.");
      },
      async (turn, tools) => {
        const mine = served(tools);
        replies.push(await mine.call("list_tasks", {}));
        replies.push(await mine.call("get_task", { task: "#1" }));
        replies.push(await mine.call("get_task", { task: "#2" }));
        replies.push(await mine.call("get_task", { task: "#3" }));
        replies.push(
          await mine.call("message_worker", {
            task: "#2",
            body: "Not for backlog.",
          }),
        );
        replies.push(
          await mine.call("message_worker", {
            task: "#3",
            body: "Not for an archived project.",
          }),
        );
        replies.push(
          await mine.call("message_worker", {
            task: "#4",
            body: "Not for myself.",
          }),
        );
        replies.push(
          await mine.call("message_worker", {
            task: "#1",
            body: "Which branch?",
          }),
        );
        await mine.call("finish_task", { summary: "Asked." });
        turn.say("Asked.");
      },
      async (turn, tools) => {
        await served(tools).call("finish_task", { summary: "Replied." });
        turn.say("Replied.");
      },
    );
    const { world, agent, task } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      const one = await task({ title: "Investigate" });
      await page(world, one.id);
      const a = await runIs(world, one.id, "completed");
      const other = join(world.dataDir, "other-project");
      mkdirSync(other);
      const { project } = await world.project(other);
      await world.call("tasks", "create", {
        projectId: project.id,
        status: "backlog",
        tasks: [{ title: "Backlog elsewhere", assignee: agent.id }],
      });
      const archivedDir = join(world.dataDir, "archived-project");
      mkdirSync(archivedDir);
      const { project: archivedProject } = await world.project(archivedDir);
      await world.call("tasks", "create", {
        projectId: archivedProject.id,
        status: "backlog",
        tasks: [{ title: "Hidden archived", assignee: agent.id }],
      });
      await world.call("projects", "update", {
        projectId: archivedProject.id,
        archived: true,
      });
      const four = await task({ title: "Prepare changes" });
      await page(world, four.id);
      const b = await runIs(world, four.id, "completed");
      expect(b.sessionId).not.toBe(a.sessionId);
      expect(replies.map((reply) => reply.refused)).toEqual([
        false, // list_tasks
        false, // get_task #1 (same project)
        false, // get_task #2 (active other project)
        true, // get_task #3 (archived project)
        true, // message_worker #2 (backlog)
        true, // message_worker #3 (archived project)
        true, // message_worker #4 (self)
        false, // message_worker #1 (open Worker)
      ]);
      expect(replies[0]?.text).toContain("Investigate");
      expect(replies[0]?.text).not.toContain("Backlog elsewhere");
      expect(replies[0]?.text).not.toContain("Hidden archived");
      expect(replies[1]?.text).toContain("First report.");
      expect(replies.at(-1)?.text).toContain("posted to #1");
      await until(
        () =>
          logOf(world, one.id).some(
            (entry) =>
              entry.body?.includes("Worker #4") &&
              entry.body.includes("Which branch?"),
          ),
        "the addressed Worker message",
      );
    } finally {
      await world.stop();
    }
  });

  it("serve the executor the board's tools, and a chat's session the ones it dispatches with", async () => {
    const url = "https://github.com/example/greet/pull/42";
    const said: { name: string; text: string; refused: boolean }[] = [];
    let listed: string[] = [];
    let chatListed: string[] = [];
    const ada = model(
      async (turn, tools) => {
        const mine = served(tools);
        listed = await mine.names();
        const call = async (name: string, args: Record<string, unknown>) => {
          const reply = await mine.call(name, args);
          said.push({ name, ...reply });
          return reply;
        };
        await call("get_task", { task: "#1" });
        await call("update_task", { status: "blocked" });
        await call("update_task", { status: "in_progress" });
        await call("update_task", { status: "done" });
        await call("update_task", { status: "in_review" });
        await call("link_pull_request", { url: `${url}#issuecomment-7` });
        await call("comment_task", { body: "Half way." });
        await call("finish_task", {});
        await call("finish_task", {
          summary: "Not mine to say.",
          status: "done",
        });
        await call("finish_task", { summary: "Done." });
        await call("finish_task", { summary: "Again." });
        await call("link_pull_request", {
          url: "https://github.com/example/greet/pull/43",
        });
        turn.say("Done.");
      },
      async (turn, tools) => {
        // The chat's own turn: the tools of a session that works on no task, and none of the
        // executor's.
        chatListed = await served(tools).names();
        turn.say("Hello.");
      },
    );
    const { world, conversation, task } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      const made = await task({
        title: "Greet",
        description: "Say hello in hello.txt.",
      });
      await page(world, made.id);
      await runIs(world, made.id, "completed");
      const path = join(world.dataDir, "worktrees", "task-1");

      expect(listed).toEqual([
        "artifact_data",
        "ask_leader",
        "ask_user",
        "check_artifact",
        "comment_task",
        "create_subtask",
        "draft_task",
        "finish_task",
        "get_task",
        "link_pull_request",
        "list_agents",
        "list_artifacts",
        "list_host_runtimes",
        "list_projects",
        "list_tasks",
        "message_worker",
        "read_artifact",
        "read_widget_guide",
        "render_ui",
        "report_to_leader",
        "show_widget",
        "update_task",
        "write_artifact",
      ]);
      expect(said.slice(1)).toEqual([
        {
          name: "update_task",
          text: '#1 is now [blocked] "Greet".',
          refused: false,
        },
        {
          name: "update_task",
          text: '#1 is now [in_progress] "Greet".',
          refused: false,
        },
        {
          name: "update_task",
          text: "moving the task to done is for the user to decide",
          refused: true,
        },
        {
          name: "update_task",
          text: "use finish_task to move the task to review",
          refused: true,
        },
        { name: "link_pull_request", text: `Linked ${url}`, refused: false },
        { name: "comment_task", text: "Commented on #1.", refused: false },
        {
          name: "finish_task",
          text: "finish_task needs a summary",
          refused: true,
        },
        {
          name: "finish_task",
          text: 'finish_task status is in_review or blocked, not "done"',
          refused: true,
        },
        {
          name: "finish_task",
          text: "Task #1 is now [in_review] and your summary is posted.",
          refused: false,
        },
        {
          name: "finish_task",
          text: "this run has already finished the task",
          refused: true,
        },
        {
          name: "link_pull_request",
          text: "Only the active executor can link a PR.",
          refused: true,
        },
      ]);
      // What the reading tool says of a task being worked on.
      expect(expectPresent(said[0]).refused).toBe(false);
      expect(
        expectPresent(said[0]).text.replaceAll(
          /\d{4}-\d{2}-\d{2}T[\d:.]+Z/gu,
          "<when>",
        ),
      ).toBe(
        [
          "#1 [in_progress] Greet — run running, created by the user, assigned to Ada",
          `Works in a git worktree at ${path} on branch ${fallbackBranch(made)}.`,
          "",
          "Say hello in hello.txt.",
          "",
          "Runs:",
          "<when> running",
          "",
          "Timeline:",
          "<when> [created] the user",
          "<when> [run_queued] the system",
          "<when> [status] the system: todo -> in_progress",
          "<when> [run_started] the system",
        ].join("\n"),
      );

      // The board has what the tools did: one run, and the task where the report put it.
      expect(runsOf(world, made.id)).toHaveLength(1);
      expect(await taskIs(world, made.id, "in_review")).toMatchObject({
        pullRequestLinks: [url],
        runStatus: "completed",
      });
      expect(
        logOf(world, made.id)
          .filter((entry) => entry.kind === "comment")
          .map((entry) => [entry.body, entry.actor.kind]),
      ).toEqual([
        ["Half way.", "agent"],
        ["Done.", "agent"],
      ]);
      expect(
        logOf(world, made.id)
          .filter((entry) => entry.kind === "status")
          .map((entry) => entry.data),
      ).toEqual([
        { from: "todo", to: "in_progress" },
        { from: "in_progress", to: "blocked" },
        { from: "blocked", to: "in_progress" },
        { from: "in_progress", to: "in_review" },
      ]);

      // The same agent, in the conversation: the tools a bot dispatches work with, and no
      // executor's among them.
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "Hello there.",
      });
      const reply = await world.settled(
        conversation.id,
        expectPresent(replies[0]).id,
        "done",
      );
      expect(reply.text).toBe("Hello.");
      expect(ada.told.at(-1)).toMatchObject({
        input: expect.stringContaining("Hello there."),
        served: true,
      });
      // A chat's tools: the task board's, the ones for asking another agent (`collab/`), and
      // swarm coordination tools (since this is an eligible single-agent project chat).
      // (The repository tool is the door's alone now: no chat of a project is served it.)
      expect(chatListed).toEqual([
        "answer_request",
        "archive_inbox",
        "artifact_data",
        "cancel_request",
        "check_artifact",
        "comment_task",
        "draft_task",
        "get_task",
        "inbox_unread",
        "list_agents",
        "list_artifacts",
        "list_host_runtimes",
        "list_inbox",
        "list_projects",
        "list_schedules",
        "list_tasks",
        "manage_schedule",
        "mark_inbox_read",
        "read_artifact",
        "read_widget_guide",
        "render_ui",
        "request_agent",
        "show_widget",
        "swarm_add",
        "swarm_channel",
        "swarm_kill",
        "swarm_model",
        "swarm_plan",
        "swarm_post",
        "swarm_read",
        "swarm_status",
        "swarm_title",
        "swarm_wait",
        "write_artifact",
      ]);
      expect(expectPresent(world.timeline(conversation.id).at(-1)).text).toBe(
        "Hello.",
      );
    } finally {
      await world.stop();
    }
  });

  it("keeps a DM task on the sender's chat and agent while making the repository explicit", async () => {
    const bot = fakePlatform("telegram");
    const ada = model(async (turn, tools) => {
      const reply = await served(tools).call("draft_task", {
        title: "External widget",
        project: "external-repo",
        goal: "Add a widget",
        acceptance: "Tests pass",
      });
      turn.say(reply.text);
    });
    const world = await World.start({
      runtimes: registryOf(claude(ada.turn)),
      taskRuns: false,
    });
    try {
      const dir = join(world.dataDir, "external-repo");
      repository(dir);
      const repo = (await world.project(dir)).project;
      const agent = await world.agent("Ada");
      await world.call("agents", "setDefault", { agentId: agent.id });
      const { channel } = await world.call<{ channel: { id: string } }>(
        "channels",
        "add",
        {
          platform: "telegram",
          token: "mock",
          allowedSenders: ["9"],
          enabled: true,
          name: "Desk",
          agentId: agent.id,
        },
      );
      const next = await world.agent("Lin");
      await world.call("agents", "setDefault", { agentId: next.id });
      bot.emit(channel.id, "9", "1", "Create a task in external-repo");
      await until(() => bot.replies.length === 1, "draft reply");
      const conversation = expectPresent(
        world
          .conversations()
          .find((item) => item.projectId === agent.homeProjectId),
      );
      await world.follow(`conversations.${conversation.id}`);
      const draft = expectPresent(
        world
          .timeline(conversation.id)
          .find((row) => row.kind === "task_draft"),
      );
      expect(draft.data).toMatchObject({
        assignee: agent.id,
        projectId: repo.id,
      });
      const { task } = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        {
          conversationId: conversation.id,
          messageId: draft.id,
          edits: { status: "backlog" },
        },
      );
      expect(task).toMatchObject({
        conversationId: conversation.id,
        projectId: repo.id,
        assigneeAgentId: agent.id,
      });
      const manual = {
        conversationId: conversation.id,
        tasks: [{ assignee: agent.id, title: "Manual" }],
        status: "backlog",
      };
      await expect(world.call("tasks", "create", manual)).rejects.toMatchObject(
        { problem: { code: "project_required" } },
      );
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        ...manual,
        projectId: repo.id,
      });
      expect(made.tasks[0]).toMatchObject({
        conversationId: conversation.id,
        projectId: repo.id,
      });
      expect(bot.replies).toHaveLength(1);
    } finally {
      await world.stop();
      vi.restoreAllMocks();
    }
  });

  it("dispatches cross-project drafts and direct tasks from a general (agent_home) chat", async () => {
    const calls: { text: string; refused: boolean }[] = [];
    const ada = model(
      async (turn, tools) => {
        const mine = served(tools);
        calls.push(await mine.call("list_projects", {}));
        // Without project, draft_task in an agent_home chat is refused.
        calls.push(
          await mine.call("draft_task", {
            title: "Missing project",
            goal: "Should fail.",
            acceptance: "Rejected.",
          }),
        );
        // Assigning a primary-machine agent to a project on another machine is refused.
        calls.push(
          await mine.call("draft_task", {
            title: "Wrong machine",
            goal: "Should fail machine check.",
            acceptance: "Rejected.",
            project: "gpu-repo",
            assignee: "Ada",
          }),
        );
        // Specifying the code project by name creates a draft targeting that project.
        calls.push(
          await mine.call("draft_task", {
            title: "Build widget",
            goal: "Implement widget.",
            acceptance: "Widget works.",
            project: "app-repo",
          }),
        );
        turn.say("Drafted for app-repo.");
      },
      async (turn, tools) => {
        const mine = served(tools);
        calls.push(
          await mine.call("draft_task", {
            title: "Direct widget",
            goal: "Implement directly.",
            acceptance: "Direct task runs.",
            project: "app-repo",
            status: "backlog",
          }),
        );
        turn.say("Created directly.");
      },
    );
    const world = await World.start({
      runtimes: registryOf(claude(ada.turn)),
      taskRuns: false,
    });
    try {
      const repoDir = join(world.dataDir, "app-repo");
      repository(repoDir);
      const repo = (await world.project(repoDir)).project;
      // Add a project hosted on a second machine to test same-machine enforcement.
      world.host.store.run(
        "INSERT INTO machine (id, kind, name, created_at) VALUES ('m-gpu', 'ssh', 'gpu-box', 0)",
      );
      world.host.store.run(
        "INSERT INTO ssh_host (id, machine_id, label, host, port, username, source, created_at, updated_at) VALUES ('s-gpu', 'm-gpu', 'gpu-box', 'gpu.internal', 22, 'lab', 'manual', 0, 0)",
      );
      projectRows(world.host.store.db, {
        id: "p-gpu",
        machineId: "m-gpu",
        path: "/srv/gpu-repo",
        name: "gpu-repo",
        git: 1,
      });
      const agent = await world.agent("Ada");
      // Project-free general chat lands in Ada's agent_home.
      const { conversation } = await world.call<ConversationResults["create"]>(
        "conversations",
        "create",
        { agentIds: [agent.id] },
      );
      world.client.wire.subscribe(`conversations.${conversation.id}`);
      expect(conversation.projectId).toBe(agent.homeProjectId);

      const first = await world.send({
        conversationId: conversation.id,
        text: "Please draft a task in app-repo.",
      });
      await world.settled(
        conversation.id,
        expectPresent(first.replies[0]).id,
        "done",
      );

      expect(expectPresent(calls[0]).refused).toBe(false);
      expect(expectPresent(calls[0]).text).toContain("app-repo");
      expect(expectPresent(calls[0]).text).not.toContain(agent.homeProjectId);
      expect(expectPresent(calls[1]).refused).toBe(true);
      expect(expectPresent(calls[1]).text).toContain("list_projects");
      expect(expectPresent(calls[2]).refused).toBe(true);
      expect(expectPresent(calls[2]).text).toContain("runs on another machine");
      expect(expectPresent(calls[3]).refused).toBe(false);

      const draft = world
        .timeline(conversation.id)
        .find((row) => row.kind === "task_draft");
      expect(draft).toBeDefined();
      expect(expectPresent(draft).data.projectId).toBe(repo.id);

      const confirmed = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        {
          conversationId: conversation.id,
          messageId: expectPresent(draft).id,
          edits: { status: "backlog" },
        },
      );
      expect(confirmed.task.projectId).toBe(repo.id);
      expect(confirmed.task.projectIds).toEqual([repo.id]);
      expect(confirmed.task.conversationId).toBe(conversation.id);

      // Direct creation mode also creates the task in the target code project, not agent_home.
      await world.call("tasks", "setSettings", { createTasksDirectly: true });
      const second = await world.send({
        conversationId: conversation.id,
        text: "Create one directly in app-repo.",
      });
      await world.settled(
        conversation.id,
        expectPresent(second.replies[0]).id,
        "done",
      );
      expect(expectPresent(calls[4]).refused).toBe(false);
      expect(expectPresent(calls[4]).text).toContain(
        'Created #2 "Direct widget"',
      );
      const direct = boardOf(world).find(
        (task) => task.title === "Direct widget",
      );
      expect(direct).toMatchObject({
        projectId: repo.id,
        projectIds: [repo.id],
        conversationId: conversation.id,
      });
    } finally {
      await world.stop();
    }
  });

  it("a direct draft_task child finishes its running turn after the parent is done", async () => {
    const release = latch();
    const ada = model(
      async (turn, tools) => {
        await served(tools).call("draft_task", {
          title: "Implement",
          goal: "Implement the plan.",
          acceptance: "Tests pass.",
        });
        await finishes("Plan sent.")(turn, tools);
      },
      async (turn, tools) => {
        await holdsUntil(turn, release);
        await finishes("Implemented.")(turn, tools);
      },
    );
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      await world.call("tasks", "setSettings", { createTasksDirectly: true });
      const parent = await task({ title: "Plan" });
      await page(world, parent.id);
      await runIs(world, parent.id, "completed");
      const above = await taskIs(world, parent.id, "in_review");
      const child = await page(
        world,
        expectPresent(expectPresent(above.children)[0]).taskId,
      );
      expect(child.parentId).toBe(parent.id);
      const run = await runIs(world, child.id, "running");
      await world.call("tasks", "update", {
        taskId: parent.id,
        status: "done",
      });
      await taskIs(world, parent.id, "done");
      release.open();
      expect((await runIs(world, child.id, "completed")).id).toBe(run.id);
      await taskIs(world, child.id, "in_review");
      expect(heldTask(world, parent.id)?.status).toBe("done");
    } finally {
      release.open();
      await world.stop();
    }
  }, 20_000);

  it("recovers legacy Worker proposals only from the original execution chat, respecting explicit detach", async () => {
    const { world, project, agent, conversation, task } = await yard({
      runtimes: [claude(model(finishes("Ready.")).turn)],
    });
    try {
      const parent = await task({ title: "Investigate" });
      const detail = await page(world, parent.id);
      await runIs(world, parent.id, "completed");
      const store = new TaskStore(world.host.store);
      const legacy = store.create({
        title: "Follow-up",
        status: "backlog",
        projectId: project.id,
        createdByAgent: agent.id,
        conversationId: expectPresent(detail.executionConversationId),
      });
      expect(legacy.parentId).toBeNull();
      expect(legacy.originTaskId).toBe(parent.id);
      const user = { kind: "user", agentId: null } as const;
      store.update(legacy.id, { conversationId: conversation.id }, user);
      expect(store.get(legacy.id)?.originTaskId).toBe(parent.id);
      const other = store.create({
        title: "Regular chat",
        status: "backlog",
        projectId: project.id,
        createdByAgent: agent.id,
        conversationId: conversation.id,
      });
      store.update(
        other.id,
        { conversationId: expectPresent(detail.executionConversationId) },
        user,
      );
      expect(store.get(other.id)?.originTaskId).toBeUndefined();
      store.record(legacy.id, "parent", user, {
        data: {
          from: { id: parent.id, number: parent.number, title: parent.title },
          to: null,
        },
      });
      expect(store.get(legacy.id)?.originTaskId).toBeUndefined();
    } finally {
      await world.stop();
    }
  });

  it("drafts work for the board, and makes a task of it only when the user confirms", async () => {
    const drafted: { text: string; refused: boolean }[] = [];
    const ada = model(async (turn, tools) => {
      const mine = served(tools);
      drafted.push(
        await mine.call("draft_task", {
          title: "Wave",
          goal: "Say hello and wave, in hello.txt.",
          decided: "The greeting is already written.",
          acceptance: "hello.txt says hello, and the agent waved.",
        }),
      );
      drafted.push(
        await mine.call("draft_task", {
          title: "Never",
          goal: "Work the user throws away.",
          acceptance: "It makes no task.",
          status: "backlog",
        }),
      );
      // A draft names an agent that exists: this one does not, and is refused.
      drafted.push(
        await mine.call("draft_task", {
          title: "Nobody",
          goal: "Work for an agent that is not here.",
          acceptance: "It cannot be drafted.",
          assignee: "Nobody At All",
        }),
      );
      await mine.call("finish_task", { summary: "Proposed two." });
      turn.say("Proposed two.");
    }, finishes("Waved."));
    const { world, agent, conversation, task } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      const first = await task({ title: "Greet", description: "Say hello." });
      await page(world, first.id);
      await runIs(world, first.id, "completed");

      expect(expectPresent(drafted[0]).refused).toBe(false);
      expect(expectPresent(drafted[0]).text).toContain('Drafted "Wave"');
      expect(expectPresent(drafted[2]).refused).toBe(true);
      expect(expectPresent(drafted[2]).text).toContain(
        'no agent is "Nobody At All"',
      );

      const rows = world.timeline(conversation.id);
      const drafts = rows.filter((row) => row.kind === "task_draft");
      expect(drafts).toHaveLength(2);
      expect(expectPresent(drafts[0]).author).toBe("agent");
      expect(expectPresent(drafts[0]).agentId).toBe(agent.id);
      expect(expectPresent(drafts[0]).data.title).toBe("Wave");
      expect(expectPresent(drafts[0]).data.workspace).toBeUndefined();
      expect(String(expectPresent(drafts[0]).data.description)).toContain(
        "**Done when**",
      );
      expect(expectPresent(drafts[1]).data.status).toBe("backlog");
      // A draft alone is not work: the board has what the user made, and nothing else.
      expect(boardOf(world)).toHaveLength(1);

      const confirmed = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        {
          conversationId: conversation.id,
          messageId: expectPresent(drafts[0]).id,
        },
      );
      expect(confirmed.task.title).toBe("Wave");
      expect(confirmed.task.parentId).toBe(first.id);
      expect(
        boardOf(world).find((item) => item.id === first.id)?.runsWithChildren,
      ).toBe(true);
      expect(confirmed.task.createdBy).toEqual({
        kind: "agent",
        agentId: agent.id,
      });
      // The row becomes that task's card, in the place the proposal was made.
      expect(confirmed.message.kind).toBe("task_card");
      expect(confirmed.message.data.taskId).toBe(confirmed.task.id);
      await page(world, confirmed.task.id);
      await runIs(world, confirmed.task.id, "completed");

      // A second confirm is the same task, not a second one.
      const again = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        {
          conversationId: conversation.id,
          messageId: expectPresent(drafts[0]).id,
        },
      );
      expect(again.task.id).toBe(confirmed.task.id);
      expect(boardOf(world)).toHaveLength(2);

      const discarded = await world.call<TaskResults["discardDraft"]>(
        "tasks",
        "discardDraft",
        {
          conversationId: conversation.id,
          messageId: expectPresent(drafts[1]).id,
        },
      );
      expect(discarded.message.kind).toBe("task_draft");
      expect(discarded.message.data.discarded).toBe(true);
      await expect(
        world.call("tasks", "confirmDraft", {
          conversationId: conversation.id,
          messageId: expectPresent(drafts[1]).id,
        }),
      ).rejects.toThrow(/discarded/u);
      expect(boardOf(world)).toHaveLength(2);
    } finally {
      await world.stop();
    }
  }, 20_000);

  it("puts a project-page Worker's draft on its own task without a project chat", async () => {
    const results: { text: string; refused: boolean }[] = [];
    const ada = model(async (turn, tools) => {
      const mine = served(tools);
      results.push(
        await mine.call("create_subtask", {
          title: "Check the fix",
          goal: "Check it.",
          acceptance: "Tests pass.",
          status: "backlog",
        }),
      );
      await mine.call("finish_task", { summary: "Ready." });
      turn.say("Ready.");
    });
    const { world, project, agent } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      // The Worker keeps its own child unless asked to delegate elsewhere.
      await world.agent("Lead");
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "Fix", assignee: agent.id }],
        },
      );
      const parent = await page(world, expectPresent(tasks[0]).id);
      await runIs(world, parent.id, "completed");
      expect(results[0]?.refused).toBe(false);
      const conversationId = expectPresent(parent.executionConversationId);
      await world.follow(`conversations.${conversationId}`);
      const draft = world
        .timeline(conversationId)
        .find((row) => row.kind === "task_draft");
      expect(draft).toBeDefined();
      const { task } = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        {
          conversationId,
          messageId: expectPresent(draft).id,
          edits: { status: "backlog" },
        },
      );
      expect(task).toMatchObject({
        parentId: parent.id,
        assigneeAgentId: agent.id,
        projectId: project.id,
        status: "backlog",
      });
      expect(ada.told).toHaveLength(1);
    } finally {
      await world.stop();
    }
  }, 20_000);

  it.each(["moved", "ended"])(
    "rechecks the originating Worker after the workspace probe when its task has %s",
    async (change) => {
      const finish = latch();
      const probing = latch();
      const resume = latch();
      let worker: Tools | undefined = undefined;
      const ada = model(async (turn, tools) => {
        worker = served(tools);
        await holdsUntil(turn, finish);
      });
      const { world, task, agent, project } = await yard({
        runtimes: [claude(ada.turn)],
        plain: true,
      });
      try {
        const dir = join(world.dataDir, "target");
        mkdirSync(dir);
        const target = await world.project(dir);
        await world.call("tasks", "setSettings", { createTasksDirectly: true });
        const parent = await task({ title: "Parent" });
        await page(world, parent.id);
        await until(() => worker !== undefined, "the Worker to start");
        const { tasks } = world.host.product;
        const actor = { kind: "user", agentId: null } as const;
        const ancestors = tasks.board.make(
          {
            projectId: project.id,
            status: "backlog",
            tasks: Array.from({ length: 4 }, (_, i) => ({
              title: `Ancestor ${i}`,
              assignee: agent.id,
              ...(i > 0 ? { under: i - 1 } : {}),
            })),
          },
          actor,
        );
        vi.spyOn(tasks, "workspaceIn").mockImplementationOnce(async () => {
          probing.open();
          await resume.wait;
          return "local";
        });
        const call = served(worker).call("create_subtask", {
          title: "Delayed delegation",
          project: target.project.id,
          assignee: agent.id,
          goal: "Check this",
          acceptance: "Run tests",
          status: "backlog",
        });
        await Promise.race([
          probing.wait,
          call.then((result) => {
            throw new Error(result.text);
          }),
        ]);
        if (change === "moved") {
          tasks.board.setParent(
            parent.id,
            expectPresent(ancestors[3]).id,
            actor,
          );
        } else {
          finish.open();
          await runIs(world, parent.id, "completed");
        }
        resume.open();
        const result = await call;
        expect(result.text).toMatch(
          change === "moved" ? /depth limit/iu : /stopped/iu,
        );
        expect(result.refused).toBe(true);
        expect(
          tasks.board.list().some((row) => row.title === "Delayed delegation"),
        ).toBe(false);
      } finally {
        resume.open();
        finish.open();
        await world.stop();
      }
    },
    20_000,
  );

  it("lets a Worker use a different model and skill for just its child", async () => {
    const delegate: Act = async (turn, tools) => {
      const mine = served(tools);
      await mine.call("create_subtask", {
        title: "Child",
        goal: "Check this",
        acceptance: "Run tests",
        status: "backlog",
        model: "review",
        skills: ["code-review"],
      });
      await mine.call("finish_task", { summary: "Delegated" });
      turn.say("Reported.");
    };
    const ada = model(delegate);
    const { world, task, agent } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      await world.call("tasks", "setSettings", { createTasksDirectly: true });
      const parent = await task({ title: "Parent" });
      await page(world, parent.id);
      await runIs(world, parent.id, "completed");
      const above = await taskIs(world, parent.id, "in_review");
      const child = await page(
        world,
        expectPresent(expectPresent(above.children)[0]).taskId,
      );
      expect(child.description).toContain("code-review");
      expect(above.assigneeAgentId).toBe(agent.id);
      expect(
        world.agents().find((one) => one.id === child.assigneeAgentId),
      ).toMatchObject({ runtimeOnly: true, model: "claude:review" });
    } finally {
      await world.stop();
    }
  });

  it("keeps a delegating Worker executable after direct dispatch and restart, including with nested Workers", async () => {
    const results: { text: string; refused: boolean }[] = [];
    const delegate =
      (title: string): Act =>
      async (turn, tools) => {
        const mine = served(tools);
        results.push(
          await mine.call("create_subtask", {
            title,
            goal: title,
            acceptance: "Run tests.",
            status: "backlog",
          }),
        );
        results.push(
          await mine.call("finish_task", {
            summary: "Parent reported independently.",
          }),
        );
        turn.say("Reported.");
      };
    const ada = model(
      delegate("Child"),
      delegate("Grandchild"),
      finishes("Back on parent."),
    );
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    let next: World | undefined;
    try {
      await world.call("tasks", "setSettings", { createTasksDirectly: true });
      const parent = await task({ title: "Parent" });
      await page(world, parent.id);
      const run = await runIs(world, parent.id, "completed");
      const above = await taskIs(world, parent.id, "in_review");
      expect(results.map((r) => r.refused)).toEqual([false, false]);
      expect(above.runsWithChildren).toBe(true);
      const child = await page(
        world,
        expectPresent(expectPresent(above.children)[0]).taskId,
      );
      expect(child.status).toBe("backlog");
      await world.call("tasks", "update", { taskId: child.id, status: "todo" });
      const childRun = await runIs(world, child.id, "completed");
      expect(childRun.sessionId).not.toEqual(run.sessionId);
      const nested = await taskIs(world, child.id, "in_review");
      expect(nested.runsWithChildren).toBe(true);
      expect(results.map((r) => r.refused)).toEqual([
        false,
        false,
        false,
        false,
      ]);
      const grandchild = await page(
        world,
        expectPresent(expectPresent(nested.children)[0]).taskId,
      );
      expect(grandchild.status).toBe("backlog");
      await world.halt();
      next = await World.start({
        dataDir: world.dataDir,
        runtimes: registryOf(claude(ada.turn)),
      });
      expect(await page(next, parent.id)).toMatchObject({
        status: "in_review",
        runsWithChildren: true,
      });
      expect(await page(next, child.id)).toMatchObject({
        status: "in_review",
        runsWithChildren: true,
      });
      await next.sendTask(parent.id, { text: "Please follow up." });
      const again = await runIs(next, parent.id, "completed", 1);
      expect(again.sessionId).toBe(run.sessionId);
      await next.call("tasks", "update", {
        taskId: parent.id,
        status: "cancelled",
      });
      await taskIs(next, child.id, "cancelled");
      expect((await page(next, grandchild.id)).status).toBe("cancelled");
    } finally {
      await next?.halt();
      await world.stop();
    }
  }, 20_000);

  it("keeps the parent Worker independent when confirming its draft later", async () => {
    const ada = model(async (turn, tools) => {
      const mine = served(tools);
      const made = await mine.call("create_subtask", {
        title: "Cover it",
        goal: "Cover the greeting with a test.",
        acceptance: "The suite passes.",
      });
      expect(made.refused).toBe(false);
      await mine.call("finish_task", { summary: "Split it." });
      turn.say("Split it.");
    }, finishes("Covered."));
    const { world, conversation, task } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      const parent = await task({ title: "Greet", description: "Say hello." });
      await page(world, parent.id);
      await runIs(world, parent.id, "completed");
      const draft = world
        .timeline(conversation.id)
        .find((row) => row.kind === "task_draft");
      expect(draft).toBeDefined();
      expect(expectPresent(draft).data.parentId).toBe(parent.id);

      const confirmed = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        { conversationId: conversation.id, messageId: expectPresent(draft).id },
      );
      expect(confirmed.task.parentId).toBe(parent.id);
      await page(world, confirmed.task.id);
      await runIs(world, confirmed.task.id, "completed");
      const above = await page(world, parent.id);
      expect(above.runsWithChildren).toBe(true);
      await world.call("tasks", "update", {
        taskId: confirmed.task.id,
        status: "done",
      });
      await taskIs(world, confirmed.task.id, "done");
      expect(heldTask(world, parent.id)?.status).toBe("in_review");
      expect(above.children?.map((child) => child.taskId)).toEqual([
        confirmed.task.id,
      ]);
    } finally {
      await world.stop();
    }
  }, 20_000);

  it("drafts for an agent outside the chat, and the user's confirmation starts it where they say", async () => {
    const drafted: { text: string; refused: boolean }[] = [];
    const ada = model(async (turn, tools) => {
      drafted.push(
        await served(tools).call("draft_task", {
          title: "Wave",
          branch_slug: "add-greeting",
          goal: "Say hello and wave, in hello.txt.",
          acceptance: "hello.txt says hello, and the agent waved.",
          assignee: "Bo",
        }),
      );
      turn.say("Asked Bo.");
    }, finishes("Waved."));
    const { world, agent, others, repo, conversation } = await yard({
      runtimes: [claude(ada.turn)],
      others: [{ name: "Bo", runtime: "claude" }],
    });
    try {
      const bo = expectPresent(others[0]);
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "Ask Bo to wave, please.",
      });
      await world.settled(
        conversation.id,
        expectPresent(replies[0]).id,
        "done",
      );
      // The proposal names the agent that is not in this chat, and the turn it came out of.
      expect(expectPresent(drafted[0]).refused).toBe(false);
      expect(expectPresent(drafted[0]).text).toContain("for Bo");
      const draft = expectPresent(
        world
          .timeline(conversation.id)
          .find((row) => row.kind === "task_draft"),
      );
      expect(draft.agentId).toBe(agent.id);
      expect(draft.data.assignee).toBe(bo.id);
      expect(draft.data.branchSlug).toBe("add-greeting");
      expect(draft.data.turnMessageId).toBe(expectPresent(replies[0]).id);
      // Nothing is on the board yet: the user decides.
      expect(boardOf(world)).toHaveLength(0);

      // What the form may change: who does it, which the board checks. Specifying workspace
      // `"local"` or an unknown mode is refused, and nothing is made.
      await expect(
        world.call("tasks", "confirmDraft", {
          conversationId: conversation.id,
          messageId: draft.id,
          edits: { workspace: "cloud" },
        }),
      ).rejects.toThrow(/edits\.workspace is not configurable, got "cloud"/u);
      await expect(
        world.call("tasks", "confirmDraft", {
          conversationId: conversation.id,
          messageId: draft.id,
          edits: { assignee: "Bo", workspace: "local" },
        }),
      ).rejects.toThrow(/edits\.workspace cannot be "local"/u);
      expect(boardOf(world)).toHaveLength(0);
      // Legacy clients that still send `edits.workspace: "worktree"` remain compatible; the host
      // always resolves the workspace mode from the target directory (worktree for Git repos).
      const confirmed = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        {
          conversationId: conversation.id,
          messageId: draft.id,
          // By name, as the form sends the agent it shows.
          edits: {
            assignee: "Bo",
            workspace: "worktree",
            branchSlug: "wave-hello",
          },
        },
      );
      expect(confirmed.task.assigneeAgentId).toBe(bo.id);
      expect(confirmed.task.createdBy).toEqual({
        kind: "agent",
        agentId: agent.id,
      });
      expect(confirmed.task.workspace.mode).toBe("worktree");
      await page(world, confirmed.task.id);
      const run = await runIs(world, confirmed.task.id, "completed");
      // In its own isolated worktree, never the project's own directory.
      expect(run.workspace).not.toBe(repo);
      expect(git(workspacePath(run), "branch", "--show-current")).toBe(
        "yuki/wave-hello",
      );
      expect(await taskIs(world, confirmed.task.id, "in_review")).toMatchObject(
        {
          assigneeAgentId: bo.id,
        },
      );
    } finally {
      await world.stop();
    }
  }, 20_000);

  it("makes the task at once when the settings say so, and starts the agent it names", async () => {
    const said: { text: string; refused: boolean }[] = [];
    const ada = model(async (turn, tools) => {
      said.push(
        await served(tools).call("draft_task", {
          title: "Wave",
          branch_slug: "add-greeting",
          goal: "Say hello and wave, in hello.txt.",
          acceptance: "hello.txt says hello, and the agent waved.",
          assignee: "Bo",
        }),
      );
      turn.say("Gave Bo the wave.");
    }, finishes("Waved."));
    const { world, agent, others, conversation } = await yard({
      runtimes: [claude(ada.turn)],
      others: [{ name: "Bo", runtime: "claude" }],
    });
    try {
      const bo = expectPresent(others[0]);
      await world.call("tasks", "setSettings", { createTasksDirectly: true });
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "Give Bo the wave.",
      });
      await world.settled(
        conversation.id,
        expectPresent(replies[0]).id,
        "done",
      );

      // The answer says what happened, with the number, and that nobody waits.
      expect(expectPresent(said[0]).refused).toBe(false);
      expect(expectPresent(said[0]).text).toContain(
        'Created #1 "Wave" and assigned it to Bo [todo].',
      );
      expect(expectPresent(said[0]).text).toContain("It starts now.");
      // The card is in the chat where the draft would have waited, in the turn that asked.
      const card = expectPresent(
        world.timeline(conversation.id).find((row) => row.kind === "task_card"),
      );
      expect(card.author).toBe("agent");
      expect(card.agentId).toBe(agent.id);
      expect(card.data.turnMessageId).toBe(expectPresent(replies[0]).id);
      const taskId = String(card.data.taskId);
      const made = await page(world, taskId);
      expect(made.number).toBe(1);
      expect(made.assigneeAgentId).toBe(bo.id);
      expect(made.createdBy).toEqual({ kind: "agent", agentId: agent.id });
      const direct = await runIs(world, taskId, "completed");
      expect(git(workspacePath(direct), "branch", "--show-current")).toBe(
        "yuki/add-greeting",
      );
      await taskIs(world, taskId, "in_review");
      // No draft waited for anybody: the setting is the user's yes.
      expect(
        world
          .timeline(conversation.id)
          .some((row) => row.kind === "task_draft"),
      ).toBe(false);
    } finally {
      await world.stop();
    }
  }, 20_000);

  it("blocks workspace=local in draft_task/create_subtask/confirmDraft on Git repos while keeping legacy local tasks and non-Git directories working", async () => {
    const leaderReplies: { text: string; refused: boolean }[] = [];
    const workerReplies: { text: string; refused: boolean }[] = [];
    const ada = model(
      // Turn 1 (chat): Leader tries workspace="local" (refused), then creates directly (worktree).
      async (turn, tools) => {
        const mine = served(tools);
        leaderReplies.push(
          await mine.call("draft_task", {
            title: "Bypass Attempt",
            goal: "Try to bypass worktree isolation.",
            acceptance: "Should be refused.",
            workspace: "local",
          }),
        );
        leaderReplies.push(
          await mine.call("draft_task", {
            title: "Isolated Work",
            goal: "Run inside isolated worktree.",
            acceptance: "Done.",
          }),
        );
        turn.say("Dispatched.");
      },
      // Turn 2 (task run on Isolated Work): finishes cleanly.
      finishes("Done in worktree."),
      // Turn 3 (legacy local task run): tries draft_task/create_subtask with workspace="local"
      // (both refused), then delegates a valid subtask (must get worktree, not inherit local).
      async (turn, tools) => {
        const mine = served(tools);
        workerReplies.push(
          await mine.call("draft_task", {
            title: "Worker Local Bypass",
            goal: "Try local workspace from worker.",
            acceptance: "Should be refused.",
            workspace: "local",
          }),
        );
        workerReplies.push(
          await mine.call("create_subtask", {
            title: "Subtask Local Bypass",
            goal: "Try local workspace for subtask.",
            acceptance: "Should be refused.",
            workspace: "local",
          }),
        );
        workerReplies.push(
          await mine.call("create_subtask", {
            title: "Isolated Subtask",
            goal: "Delegate cleanly from legacy local parent.",
            acceptance: "Done.",
          }),
        );
        await mine.call("finish_task", { summary: "Legacy local ran fine." });
        turn.say("Legacy local ran fine.");
      },
      // Turn 4+ (any subsequent runs): finish cleanly.
      finishes("Done."),
    );
    const { world, agent, project, conversation, repo } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      await world.call("tasks", "setSettings", { createTasksDirectly: true });
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "Dispatch work.",
      });
      await world.settled(
        conversation.id,
        expectPresent(replies[0]).id,
        "done",
      );

      expect(expectPresent(leaderReplies[0]).refused).toBe(true);
      expect(expectPresent(leaderReplies[0]).text).toContain("workspace");
      expect(expectPresent(leaderReplies[1]).refused).toBe(false);
      const isolated = expectPresent(
        boardOf(world).find((one) => one.title === "Isolated Work"),
      );
      expect(isolated.workspaceMode).toBe("worktree");
      await page(world, isolated.id);
      const isolatedRun = await runIs(world, isolated.id, "completed");
      expect(isolatedRun.workspace).not.toBe(repo);

      // Historical draft row stored with `data.workspace = "local"` before the upgrade still
      // confirms into an isolated worktree on a Git repository.
      const legacyDraft = world.host.product.engine.timeline.append({
        conversationId: conversation.id,
        kind: "task_draft",
        author: "agent",
        agentId: agent.id,
        text: "Historical Draft",
        data: {
          title: "Historical Draft",
          description: "Written before upgrade.",
          workspace: "local",
          status: "backlog",
          assignee: agent.id,
        },
      });
      const confirmedLegacy = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        {
          conversationId: conversation.id,
          messageId: legacyDraft.id,
        },
      );
      expect(confirmedLegacy.task.workspace.mode).toBe("worktree");

      // Legacy SQLite `workspace_mode = 'local'` task remains readable, runnable, and archivable;
      // new subtasks created under it on a Git repository run in isolated worktrees.
      const [legacyLocal] = world.host.product.tasks.board.make(
        {
          projectId: project.id,
          workspace: "local",
          status: "todo",
          tasks: [
            {
              title: "Legacy Local Task",
              description: "Pre-existing local task.",
              assignee: agent.id,
            },
          ],
        },
        { kind: "user", agentId: null },
      );
      expect(expectPresent(legacyLocal).workspace.mode).toBe("local");
      const legacyDetail = await page(world, expectPresent(legacyLocal).id);
      const legacyRun = await runIs(
        world,
        expectPresent(legacyLocal).id,
        "completed",
      );
      expect(legacyRun.workspace).toBe(repo);
      // `tasks.workspaceFor({ parent })` probes the parent's Git directory instead of inheriting
      // its legacy `local` mode.
      expect(
        await world.call<TaskResults["workspaceFor"]>("tasks", "workspaceFor", {
          parent: expectPresent(legacyLocal).id,
        }),
      ).toEqual({ mode: "worktree" });

      expect(expectPresent(workerReplies[0]).refused).toBe(true);
      expect(expectPresent(workerReplies[0]).text).toContain("workspace");
      expect(expectPresent(workerReplies[1]).refused).toBe(true);
      expect(expectPresent(workerReplies[1]).text).toContain("workspace");
      expect(expectPresent(workerReplies[2]).refused).toBe(false);
      const childFromWorker = expectPresent(
        boardOf(world).find((one) => one.title === "Isolated Subtask"),
      );
      expect(childFromWorker.workspaceMode).toBe("worktree");
      await page(world, childFromWorker.id);
      await runIs(world, childFromWorker.id, "completed");

      const createdTasks = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          parent: expectPresent(legacyLocal).id,
          status: "backlog",
          tasks: [{ title: "RPC Subtask", assignee: agent.id }],
        },
      );
      const childFromRpc = expectPresent(createdTasks.tasks[0]);
      expect(childFromRpc.workspace.mode).toBe("worktree");

      // Legacy local task can continue conversing (follow-up turn in the same local workspace),
      // then be marked done and archived cleanly.
      await world.send({
        conversationId: expectPresent(legacyDetail.executionConversationId),
        text: "Follow up on legacy local task.",
      });
      await until(
        () =>
          runsOf(world, expectPresent(legacyLocal).id).filter(
            (run) => run.status === "completed",
          ).length >= 2,
        "legacy local follow-up run completed",
      );
      expect(
        runsOf(world, expectPresent(legacyLocal).id).at(-1)?.workspace,
      ).toBe(repo);

      await world.call("tasks", "update", {
        taskId: expectPresent(legacyLocal).id,
        status: "done",
      });
      const archived = await world.call<TaskResults["archive"]>(
        "tasks",
        "archive",
        { taskId: expectPresent(legacyLocal).id },
      );
      expect(archived.task.archivedAt).not.toBeNull();

      // Non-Git project directory always resolves to `local` and refuses `workspace: "worktree"`.
      const plainDir = join(world.dataDir, "plain-project");
      mkdirSync(plainDir, { recursive: true });
      const { project: plainProject } = await world.project(plainDir);
      const plainConv = await world.conversation(plainProject.id, [agent.id]);
      const plainDraft = world.host.product.engine.timeline.append({
        conversationId: plainConv.id,
        kind: "task_draft",
        author: "agent",
        agentId: agent.id,
        text: "Non-Git Task",
        data: {
          title: "Non-Git Task",
          description: "Plain directory work.",
          status: "backlog",
          assignee: agent.id,
        },
      });
      await expect(
        world.call("tasks", "confirmDraft", {
          conversationId: plainConv.id,
          messageId: plainDraft.id,
          edits: { workspace: "worktree" },
        }),
      ).rejects.toThrow(/edits\.workspace cannot be "worktree"/u);
      const confirmedPlain = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        {
          conversationId: plainConv.id,
          messageId: plainDraft.id,
        },
      );
      expect(confirmedPlain.task.workspace.mode).toBe("local");
    } finally {
      await world.stop();
    }
  }, 30_000);

  it("auto-resolves local workspace and runs cleanly for a mixed project with a non-Git primary directory and a Git secondary directory", async () => {
    const replies: { text: string; refused: boolean }[] = [];
    const ada = model(
      async (turn, tools) => {
        const mine = served(tools);
        replies.push(
          await mine.call("draft_task", {
            title: "Mixed Direct Task",
            goal: "Run in a project whose primary directory is not a Git repository.",
            acceptance: "Runs cleanly in local mode.",
          }),
        );
        turn.say("Created directly.");
      },
      finishes("Mixed direct completed."),
      async (turn, tools) => {
        const mine = served(tools);
        replies.push(
          await mine.call("draft_task", {
            title: "Mixed Draft Task",
            goal: "Draft in mixed project and confirm.",
            acceptance: "Confirms and runs cleanly in local mode.",
          }),
        );
        turn.say("Drafted.");
      },
      finishes("Mixed draft completed."),
    );
    const { world, agent } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      // Primary directory is NOT a Git repo; nested secondary directory IS a Git repo.
      const mixedRoot = join(world.dataDir, "mixed-root");
      const nestedRepo = join(mixedRoot, "nested-repo");
      mkdirSync(mixedRoot, { recursive: true });
      repository(nestedRepo);
      const { project: mixedProject } = await world.project(mixedRoot);
      const { directory: nestedDir } = await world.call<{
        directory: { id: string };
      }>("projects", "addDirectory", {
        projectId: mixedProject.id,
        path: nestedRepo,
      });
      const mixedConv = await world.conversation(mixedProject.id, [agent.id]);

      // 1) createTasksDirectly: draft_task without workspace auto-resolves to `local` and runs.
      await world.call("tasks", "setSettings", { createTasksDirectly: true });
      const first = await world.send({
        conversationId: mixedConv.id,
        text: "Create a task in mixed project.",
      });
      await world.settled(
        mixedConv.id,
        expectPresent(first.replies[0]).id,
        "done",
      );
      expect(expectPresent(replies[0]).refused).toBe(false);
      const directTask = expectPresent(
        boardOf(world).find((one) => one.title === "Mixed Direct Task"),
      );
      expect(directTask.workspaceMode).toBe("local");
      await page(world, directTask.id);
      const directRun = await runIs(world, directTask.id, "completed");
      expect(directRun.workspace).toBe(mixedRoot);

      // 2) Draft + confirmDraft: also auto-resolves to `local` and runs cleanly.
      await world.call("tasks", "setSettings", { createTasksDirectly: false });
      const second = await world.send({
        conversationId: mixedConv.id,
        text: "Draft another task in mixed project.",
      });
      await world.settled(
        mixedConv.id,
        expectPresent(second.replies[0]).id,
        "done",
      );
      expect(expectPresent(replies[1]).refused).toBe(false);
      const draftRow = expectPresent(
        world
          .timeline(mixedConv.id)
          .find(
            (row) =>
              row.kind === "task_draft" &&
              row.data.title === "Mixed Draft Task",
          ),
      );
      const confirmed = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        {
          conversationId: mixedConv.id,
          messageId: draftRow.id,
        },
      );
      expect(confirmed.task.workspace.mode).toBe("local");
      await page(world, confirmed.task.id);
      const confirmedRun = await runIs(world, confirmed.task.id, "completed");
      expect(confirmedRun.workspace).toBe(mixedRoot);

      // 3) Targeting only the Git secondary directory resolves to `worktree`.
      const [gitOnly] = (
        await world.call<TaskResults["create"]>("tasks", "create", {
          projectId: mixedProject.id,
          directoryIds: [nestedDir.id],
          status: "backlog",
          tasks: [{ title: "Nested Git Repo Only", assignee: agent.id }],
        })
      ).tasks;
      expect(expectPresent(gitOnly).workspace.mode).toBe("worktree");
    } finally {
      await world.stop();
    }
  }, 30_000);

  it("deduplicates concurrent confirmDraft clicks while workspace probing is in flight", async () => {
    const release = latch();
    let probes = 0;
    const { world, agent, conversation } = await yard({
      runtimes: [claude(model(finishes("Done.")).turn)],
      isRepository: async () => {
        probes += 1;
        await release.wait;
        return true;
      },
    });
    const otherClient = connect(
      `${world.host.url.replace("http://", "ws://")}/ws`,
    );
    try {
      await otherClient.greeted;
      const draft = world.host.product.engine.timeline.append({
        conversationId: conversation.id,
        kind: "task_draft",
        author: "agent",
        agentId: agent.id,
        text: "Concurrent Confirm",
        data: {
          title: "Concurrent Confirm",
          description: "Double click guard.",
          status: "backlog",
          assignee: agent.id,
        },
      });
      const first = world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        { conversationId: conversation.id, messageId: draft.id },
      );
      const second = otherClient.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        { conversationId: conversation.id, messageId: draft.id },
      );
      await until(() => probes === 2, "both confirmDraft probes started");
      release.open();
      const [a, b] = await Promise.all([first, second]);
      expect(a.task.id).toBe(b.task.id);
      expect(boardOf(world)).toHaveLength(1);
    } finally {
      release.open();
      otherClient.close();
      await world.stop();
    }
  }, 20_000);

  it("tells a conversation's readers of a draft as it is written, while the run goes on", async () => {
    const drafted = latch();
    const finishing = latch();
    const ada = model(async (turn, tools) => {
      turn.say("Working.");
      await served(tools).call("draft_task", {
        title: "Wave",
        goal: "Say hello and wave, in hello.txt.",
        acceptance: "hello.txt says hello, and the agent waved.",
      });
      drafted.open();
      // The run goes on: nothing else moves the conversation until the test lets it finish.
      await waitFor(turn, finishing.wait);
      await served(tools).call("finish_task", { summary: "Proposed one." });
    });
    const { world, agent, conversation, task } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      const target = `conversations.${conversation.id}`;
      world.client.wire.subscribe(target);
      await until(
        () => section(world.client, target, "timeline") !== undefined,
        "the conversation to be followed",
      );
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      await runIs(world, made.id, "running");
      await drafted.wait;

      // The row reaches a reader of the conversation while the run is still in its turn. A draft
      // waits for the user, and a run can go on for long after writing one.
      await until(
        () =>
          world
            .timeline(conversation.id)
            .some((row) => row.kind === "task_draft"),
        "the draft to reach the conversation's readers",
      );
      expect(runOf(world, made.id)?.status).toBe("running");
      const rows = world.timeline(conversation.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        kind: "task_draft",
        author: "agent",
        agentId: agent.id,
      });
      expect(expectPresent(rows[0]).data.title).toBe("Wave");
      // The list of conversations says so too: one row there that its reader has not seen.
      expect(
        world.conversations().find((one) => one.id === conversation.id),
      ).toMatchObject({ lastSeq: expectPresent(rows[0]).seq, unread: 1 });

      finishing.open();
      await runIs(world, made.id, "completed");
    } finally {
      finishing.open();
      await world.stop();
    }
  }, 20_000);

  it("drafts for any agent on the machine, in or out of the bot's chat", async () => {
    const said: { text: string; refused: boolean }[] = [];
    const ada = model(async (turn, tools) => {
      const host = served(tools);
      // Only the task the test made drafts: the two its drafts become only report.
      if (numberOf(turn.input) === 1) {
        said.push(
          await host.call("draft_task", {
            title: "For a stranger",
            goal: "Hand the work to an agent outside the group.",
            acceptance: "The user is never asked to confirm it.",
            assignee: "Cara",
          }),
        );
        said.push(
          await host.call("create_subtask", {
            title: "Split for a stranger",
            goal: "Split the work off to an agent outside the group.",
            acceptance: "The user is never asked to confirm it.",
            assignee: "cara",
          }),
        );
        said.push(
          await host.call("draft_task", {
            title: "For a member",
            goal: "Hand the work to another member of the group.",
            acceptance: "Bob waves back.",
            assignee: "Bob",
          }),
        );
        said.push(
          await host.call("create_subtask", {
            title: "Split for a member",
            goal: "Split the work off to another member of the group.",
            acceptance: "Bob waves back.",
            assignee: "Bob",
          }),
        );
      }
      await host.call("finish_task", { summary: "Proposed." });
      turn.say("Proposed.");
    });
    const { world, conversation, task, others } = await yard({
      runtimes: [claude(ada.turn)],
      others: [{ name: "Bob", runtime: "claude" }],
    });
    const bob = expectPresent(others[0]);
    try {
      // An agent that exists, on this machine, and is not the bot's own.
      const cara = await world.agent("Cara");
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      await runIs(world, made.id, "completed");

      // The chat's agent does not limit who the work is for: a name, another case, a subtask.
      for (const drafted of said) {
        expect(drafted.refused).toBe(false);
      }
      expect(said[2]).toEqual({
        text: 'Drafted "For a member" for the user to confirm, for Bob. It is a subtask of #1.',
        refused: false,
      });

      const drafts = world
        .timeline(conversation.id)
        .filter((row) => row.kind === "task_draft");
      expect(drafts.map((row) => [row.data.title, row.data.assignee])).toEqual([
        ["For a stranger", cara.id],
        ["Split for a stranger", cara.id],
        ["For a member", bob.id],
        ["Split for a member", bob.id],
      ]);
      for (const draft of drafts) {
        const confirmed = await world.call<TaskResults["confirmDraft"]>(
          "tasks",
          "confirmDraft",
          { conversationId: conversation.id, messageId: draft.id },
        );
        expect(confirmed.task.assigneeAgentId).toBe(draft.data.assignee);
      }
    } finally {
      await world.stop();
    }
  }, 20_000);

  it("limits automatic follow-up to free chats when enabled", async () => {
    const ada = model(finishes("All said."));
    const grace = model(async (turn, tools) => {
      turn.say(
        (await served(tools).call("comment_task", { body: "Looks right." }))
          .text,
      );
    });
    const { world, others, task, project, agent } = await yard({
      runtimes: [claude(ada.turn), codex(grace.turn)],
      others: [{ name: "Grace", runtime: "codex" }],
    });
    try {
      const maker = expectPresent(others[0]);
      // A task an agent made. Nothing here makes one (the board takes a task from the user only;
      // an agent's tools in a conversation are a later step), so the row is made as the user's and
      // then said to be the maker's, as such a tool's row would read.
      const agentMade = await task({
        title: "Greet",
        description: "Say hello.",
      });
      madeBy(world, agentMade, maker);

      // Off, as the board is until the user says: the result is posted, and nobody is woken.
      await page(world, agentMade.id);
      await runIs(world, agentMade.id, "completed");
      expect(runsOf(world, agentMade.id)).toHaveLength(1);
      expect(grace.told).toEqual([]);

      // A legacy opt-in must not trigger automatic acceptance in a project.
      await world.call("tasks", "setSettings", { reactToResults: true });
      const another = await task({ title: "Wait", description: "Wait here." });
      madeBy(world, another, maker);
      await page(world, another.id);
      await runIs(world, another.id, "completed");
      expect(runsOf(world, another.id)).toHaveLength(1);
      expect(grace.told).toEqual([]);

      // Free chat delivery and its explicitly enabled review still work.
      const { conversation } = await world.freeChat("Free");
      const createdTasks = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          conversationId: conversation.id,
          projectId: project.id,
          tasks: [
            {
              title: "Wave",
              description: "Wave goodbye.",
              assignee: agent.id,
            },
          ],
        },
      );
      const again = expectPresent(createdTasks.tasks[0]);
      madeBy(world, again, maker);
      await page(world, again.id);
      const run = await runIs(world, again.id, "completed", 0);
      const review = await runIs(world, again.id, "completed", 1);
      expect(world.timeline(conversation.id)).toContainEqual(
        expect.objectContaining({ text: "#3 Wave\n\nAll said." }),
      );
      expect(review.agentId).toBe(maker.id);
      expect(review.sessionId).not.toBe(run.sessionId);
      expect(grace.told).toHaveLength(1);
      expect(expectPresent(grace.told[0]).input).toBe(
        `${reviewBrief(again, "Grace", "Ada", workspacePath(run), fallbackBranch(again), "Wave goodbye.")}\n\nThis is not a comment from the user. Ada finished its work on task #3, "Wave", and you made the task, so the result comes to you first. The user is often away: follow it up yourself.\n\n## Result (status: in review)\n\nAll said.\n\n## What to do\n\n- Read the work (get_task shows the task and its timeline) and check it against what the task asked.\n- If it is good, say so in the thread; mark the task done if you may.\n- If it is not, comment on the task what is missing: that carries the executor on.\n- Tell the user only what needs their decision.`,
      );
      expect(logOf(world, again.id)).toContainEqual(
        expect.objectContaining({
          kind: "comment",
          body: "Looks right.",
          actor: { kind: "agent", agentId: maker.id },
        }),
      );

      // A follow-up turn in the same task does not spam duplicate task_result copies to the free chat.
      await world.sendTask(again.id, { text: "One small tweak." });
      await runIs(world, again.id, "completed", 2);
      expect(
        world
          .timeline(conversation.id)
          .filter((row) => row.data.event === "task_result"),
      ).toHaveLength(1);
    } finally {
      await world.stop();
    }
  });

  it("delivers Global Leader task results only when the task is marked done, not on finish_task or follow-up replies", async () => {
    const ada = model(
      finishes("Initial fix ready."),
      finishes("PR created and merged."),
    );
    const { world, project, agent } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      const opened = await world.call<{
        globalLeader: { conversationId: string; agentId: string };
      }>("conversations", "ensureGlobalLeader", { agentId: agent.id });
      const doorId = opened.globalLeader.conversationId;
      await world.follow(`conversations.${doorId}`);

      const createdTasks = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          conversationId: doorId,
          projectId: project.id,
          tasks: [
            {
              title: "Fix chat timeline",
              description: "Fix both bugs.",
              assignee: agent.id,
            },
          ],
        },
      );
      const made = expectPresent(createdTasks.tasks[0]);
      await page(world, made.id);
      await runIs(world, made.id, "completed", 0);
      expect(await taskIs(world, made.id, "in_review")).toMatchObject({
        runStatus: "completed",
      });
      // Moving to in_review via finish_task must NOT post to Global Leader chat yet.
      expect(
        world
          .timeline(doorId)
          .filter((row) => row.data.event === "task_result"),
      ).toHaveLength(0);

      // Follow-up reply in the task chat also must NOT post to Global Leader chat.
      await world.sendTask(made.id, { text: "Create PR and merge." });
      await runIs(world, made.id, "completed", 1);
      expect(
        world
          .timeline(doorId)
          .filter((row) => row.data.event === "task_result"),
      ).toHaveLength(0);

      // Marking the task done posts the single latest completion report to Global Leader chat.
      await world.call("tasks", "update", {
        taskId: made.id,
        status: "done",
      });
      await until(
        () =>
          world
            .timeline(doorId)
            .some(
              (row) =>
                row.data.event === "task_result" && row.data.taskId === made.id,
            ),
        "completion report to reach Global Leader chat",
      );
      const delivered = world
        .timeline(doorId)
        .filter((row) => row.data.event === "task_result");
      expect(delivered).toHaveLength(1);
      expect(expectPresent(delivered[0]).text).toBe(
        `#${made.number} Fix chat timeline\n\nPR created and merged.`,
      );

      // Reopening and marking done again without a new report does not duplicate the notice.
      await world.call("tasks", "update", {
        taskId: made.id,
        status: "in_review",
      });
      await world.call("tasks", "update", {
        taskId: made.id,
        status: "done",
      });
      expect(
        world
          .timeline(doorId)
          .filter((row) => row.data.event === "task_result"),
      ).toHaveLength(1);
    } finally {
      await world.stop();
    }
  });

  it("delivers the latest ordinary executor reply instead of a stale earlier finish_task report on done", async () => {
    const leader = model(
      async (turn) => {
        turn.say("Ready.");
      },
      async (turn) => {
        turn.say("Noted.");
      },
    );
    const worker = model(
      async (turn, tools) => {
        await served(tools).call("comment_task", {
          body: "Checking deployment status first.",
        });
        await served(tools).call("finish_task", {
          summary:
            "Round 1 investigation report: switch looks disabled (speculative).",
        });
        turn.say("Submitted initial report.");
      },
      async (turn) => {
        turn.say("Checking the actual master switch value first.");
        await turn.tool(
          "Bash",
          JSON.stringify({ cmd: "git grep TrialPopupQueueBoostEnabled" }),
          () => "TrialPopupQueueBoostEnabled: false\nINTERNAL_TOOL_OUTPUT_ONLY",
        );
        turn.say(
          "Switch is off on master. Enabled prod switch and opened PR #121.",
        );
      },
    );
    const { world, project, agent, others } = await yard({
      runtimes: [claude(leader.turn), codex(worker.turn)],
      others: [{ name: "Worker", runtime: "codex" }],
      plain: true,
    });
    try {
      const executor = expectPresent(others[0]);
      const opened = await world.call<{
        globalLeader: { conversationId: string; agentId: string };
      }>("conversations", "ensureGlobalLeader", { agentId: agent.id });
      const doorId = opened.globalLeader.conversationId;
      await world.follow(`conversations.${doorId}`);

      await world.send({ conversationId: doorId, text: "Start checking." });
      await until(
        () =>
          world
            .timeline(doorId)
            .some((row) => row.author === "agent" && row.status === "done"),
        "leader first turn to settle",
      );

      const createdTasks = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          conversationId: doorId,
          projectId: project.id,
          tasks: [
            {
              title: "Investigate prod switch",
              description: "Check whether the boost switch is enabled.",
              assignee: executor.id,
            },
          ],
        },
      );
      const made = expectPresent(createdTasks.tasks[0]);
      await page(world, made.id);
      await runIs(world, made.id, "completed", 0);
      expect(await taskIs(world, made.id, "in_review")).toMatchObject({
        runStatus: "completed",
      });

      await world.sendTask(made.id, {
        text: "If it is off on master, turn it on and open a PR.",
      });
      await runIs(world, made.id, "completed", 1);
      expect(heldTask(world, made.id)?.status).toBe("in_review");
      expect(
        world
          .timeline(doorId)
          .filter((row) => row.data.event === "task_result"),
      ).toHaveLength(0);

      await world.call("tasks", "update", {
        taskId: made.id,
        status: "done",
      });
      await until(
        () =>
          world
            .timeline(doorId)
            .some(
              (row) =>
                row.data.event === "task_result" && row.data.taskId === made.id,
            ),
        "latest reply completion notice to reach Global Leader chat",
      );
      const delivered = world
        .timeline(doorId)
        .filter((row) => row.data.event === "task_result");
      expect(delivered).toHaveLength(1);
      expect(expectPresent(delivered[0]).text).toContain(
        "Switch is off on master. Enabled prod switch and opened PR #121.",
      );
      expect(expectPresent(delivered[0]).text).toContain(
        `get_task #${made.number}`,
      );
      expect(expectPresent(delivered[0]).text).not.toContain(
        "Round 1 investigation report",
      );
      expect(expectPresent(delivered[0]).text).not.toContain(
        "Checking the actual master switch value first.",
      );
      expect(expectPresent(delivered[0]).text).not.toContain(
        "INTERNAL_TOOL_OUTPUT_ONLY",
      );

      await world.send({
        conversationId: doorId,
        text: "What was the outcome?",
      });
      await until(() => leader.told.length >= 2, "leader briefing turn");
      expect(expectPresent(leader.told[1]).input).toContain(
        "Since you last looked:",
      );
      expect(expectPresent(leader.told[1]).input).toContain("PR #121");
      expect(expectPresent(leader.told[1]).input).not.toContain(
        "Round 1 investigation report",
      );
    } finally {
      await world.stop();
    }
  });

  it("ignores progress notes, subtask drafts, non-executor notes, and interrupted follow-ups when picking completion delivery", async () => {
    const leader = model(async (turn) => {
      turn.say("Ready.");
    });
    const worker = model(async (turn, tools) => {
      await served(tools).call("comment_task", {
        body: "Progress note that has a higher seq than the reply row.",
      });
      await served(tools).call("create_subtask", {
        title: "Follow-up subtask draft title",
        goal: "Handle historical backfill.",
        acceptance: "Backfill complete.",
      });
      turn.say("Final executor delivery: prod switch enabled in PR #121.");
    }, holds);
    const { world, project, agent, others } = await yard({
      runtimes: [claude(leader.turn), codex(worker.turn)],
      others: [{ name: "Worker", runtime: "codex" }],
      plain: true,
    });
    try {
      const executor = expectPresent(others[0]);
      const opened = await world.call<{
        globalLeader: { conversationId: string; agentId: string };
      }>("conversations", "ensureGlobalLeader", { agentId: agent.id });
      const doorId = opened.globalLeader.conversationId;
      await world.follow(`conversations.${doorId}`);

      const createdTasks = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          conversationId: doorId,
          projectId: project.id,
          tasks: [
            {
              title: "Enable switch cleanly",
              description: "Turn on prod switch.",
              assignee: executor.id,
            },
          ],
        },
      );
      const made = expectPresent(createdTasks.tasks[0]);
      await page(world, made.id);
      await runIs(world, made.id, "completed", 0);

      // Leader records a non-waking note after the executor finishes.
      await world.host.product.tasks.board.postMessage(
        made.id,
        "Leader note: will close shortly.",
        { kind: "agent", agentId: agent.id },
        { delivery: "record", data: { taskRole: "leader" } },
      );

      // User starts an extra follow-up turn and interrupts it (`status = "stopped"`).
      await world.sendTask(made.id, { text: "Check one more thing." });
      const secondRun = await runIs(world, made.id, "running", 1);
      await world.call("tasks", "interrupt", {
        taskId: made.id,
        runId: secondRun.id,
      });
      await runIs(world, made.id, "interrupted", 1);

      await world.call("tasks", "update", {
        taskId: made.id,
        status: "done",
      });
      await until(
        () =>
          world
            .timeline(doorId)
            .some(
              (row) =>
                row.data.event === "task_result" && row.data.taskId === made.id,
            ),
        "filtered completion notice to reach Global Leader chat",
      );
      const delivered = world
        .timeline(doorId)
        .filter((row) => row.data.event === "task_result");
      expect(delivered).toHaveLength(1);
      expect(expectPresent(delivered[0]).text).toBe(
        `#${made.number} Enable switch cleanly\n\nFinal executor delivery: prod switch enabled in PR #121.`,
      );
    } finally {
      await world.stop();
    }
  });

  it("keeps the submitted finish_task report without trailing sign-off and deduplicates repeat done by source message", async () => {
    const worker = model(
      async (turn, tools) => {
        await served(tools).call("finish_task", {
          summary: "Formal report: prod switch enabled in PR #121.",
        });
        turn.say("Submitted the report above.");
      },
      async (turn) => {
        turn.say("Second delivery after reopen: worker deployed to prod.");
      },
    );
    const { world, project, agent } = await yard({
      runtimes: [claude(worker.turn)],
      plain: true,
    });
    try {
      const opened = await world.call<{
        globalLeader: { conversationId: string; agentId: string };
      }>("conversations", "ensureGlobalLeader", { agentId: agent.id });
      const doorId = opened.globalLeader.conversationId;
      await world.follow(`conversations.${doorId}`);

      const createdTasks = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          conversationId: doorId,
          projectId: project.id,
          tasks: [
            {
              title: "Roll out boost switch",
              description: "Open PR and roll out.",
              assignee: agent.id,
            },
          ],
        },
      );
      const made = expectPresent(createdTasks.tasks[0]);
      await page(world, made.id);
      await runIs(world, made.id, "completed", 0);

      await world.call("tasks", "update", { taskId: made.id, status: "done" });
      await until(
        () =>
          world
            .timeline(doorId)
            .some(
              (row) =>
                row.data.event === "task_result" && row.data.taskId === made.id,
            ),
        "first completion delivery",
      );
      const first = world
        .timeline(doorId)
        .filter((row) => row.data.event === "task_result");
      expect(first).toHaveLength(1);
      expect(expectPresent(first[0]).text).toBe(
        `#${made.number} Roll out boost switch\n\nFormal report: prod switch enabled in PR #121.`,
      );
      expect(typeof expectPresent(first[0]).data.sourceMessageId).toBe(
        "string",
      );

      // Reopen, edit title without running a new turn, and mark done again: still deduplicated.
      await world.call("tasks", "update", {
        taskId: made.id,
        title: "Roll out boost switch (renamed)",
        status: "in_review",
      });
      await world.call("tasks", "update", { taskId: made.id, status: "done" });
      expect(
        world
          .timeline(doorId)
          .filter((row) => row.data.event === "task_result"),
      ).toHaveLength(1);

      // Reopen, run a follow-up turn, and mark done again: delivers the new completion notice.
      await world.call("tasks", "update", {
        taskId: made.id,
        status: "in_progress",
      });
      await world.sendTask(made.id, { text: "Deploy worker too." });
      await runIs(world, made.id, "completed", 1);
      await world.call("tasks", "update", { taskId: made.id, status: "done" });
      await until(
        () =>
          world
            .timeline(doorId)
            .filter((row) => row.data.event === "task_result").length === 2,
        "second completion delivery after new run",
      );
      const both = world
        .timeline(doorId)
        .filter((row) => row.data.event === "task_result");
      expect(expectPresent(both[1]).text).toContain(
        "Second delivery after reopen: worker deployed to prod.",
      );
      expect(expectPresent(both[1]).data.sourceMessageId).not.toBe(
        expectPresent(both[0]).data.sourceMessageId,
      );
    } finally {
      await world.stop();
    }
  });
});

/* ---------------------------------------------------------------- the agent at work */

describe("the agent at work", () => {
  it("is shown working while it runs a task, and nothing changes how it answers under the run", async () => {
    const looked = latch();
    const ada = model(async (turn, tools) => {
      await holdsUntil(turn, looked);
      await finishes("Done, on what it began with.")(turn, tools);
    });
    const { world, agent, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(run.sessionId));
      // The list says so as soon as the run starts, with no reply anywhere.
      await until(
        () => world.agents()[0]?.status === "working",
        "the agent to be shown working",
      );

      // What changes how it answers waits for the run: its session would have to be opened
      // again under it, and the run would be cut short.
      for (const fields of [
        { thinkingLevel: "low" },
        { model: "claude:opus" },
        { runtime: "codex" },
        { instructions: "Answer in French." },
      ]) {
        await expect(
          world.call("agents", "update", { agentId: agent.id, ...fields }),
        ).rejects.toThrow(/the agent is working on a task/u);
      }

      // What does not change how it answers does not wait.
      await world.call("agents", "update", {
        agentId: agent.id,
        name: "Ada Lovelace",
      });
      expect(world.agents()[0]).toMatchObject({
        name: "Ada Lovelace",
        status: "working",
        thinkingLevel: null,
        model: null,
      });

      // The run went on all along, and reports as ever.
      looked.open();
      expect(await runIs(world, made.id, "completed")).toMatchObject({
        error: null,
      });
      expect(await taskIs(world, made.id, "in_review")).toMatchObject({
        runStatus: "completed",
      });
      await until(
        () => world.agents()[0]?.status === "idle",
        "the agent to be shown idle again",
      );
      // With nothing going, the change is made.
      const { agent: after } = await world.call<AgentResults["update"]>(
        "agents",
        "update",
        { agentId: agent.id, thinkingLevel: "low" },
      );
      expect(after).toMatchObject({
        name: "Ada Lovelace",
        thinkingLevel: "low",
        status: "idle",
      });
    } finally {
      looked.open();
      await world.stop();
    }
  });

  it("has a run's session left to the run when its agent changes under it, and brought in step once the run is over", async () => {
    const gates = [latch(), latch()];
    /** What each turn's session was opened with. */
    const opened: { model?: string; resume?: string }[] = [];
    const ada = model(async (turn, tools) => {
      opened.push({
        ...(turn.options.model === undefined
          ? {}
          : { model: turn.options.model }),
        ...(turn.options.resume === undefined
          ? {}
          : { resume: turn.options.resume }),
      });
      const number = numberOf(turn.input);
      // A first turn of a task waits; a continuation does not.
      if (!turn.input.includes(", again.")) {
        await holdsUntil(turn, expectPresent(gates[number - 1]));
      }
      await finishes(`Done: ${number}.`)(turn, tools);
    });
    const { world, agent, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const greet = await task({ title: "Greet" });
      await page(world, greet.id);
      const first = await runIs(world, greet.id, "running");
      await turnUnderWay(world, expectPresent(first.sessionId));
      const sessions = world.host.product.sessions;

      // The model changes under the run. The turn is not touched, and the run goes on to report.
      await sessions.remodel(agent.id, "opus");
      expect(world.core(expectPresent(first.sessionId))?.running).toBe(true);
      expect(await runIs(world, greet.id, "running")).toMatchObject({
        id: first.id,
      });
      expectPresent(gates[0]).open();
      expect(await runIs(world, greet.id, "completed")).toMatchObject({
        error: null,
      });
      expect(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT model FROM session WHERE id = ?",
          first.sessionId,
        ),
      ).toBe("opus");

      // The run over, the session is let go: the task's next run opens it again, where it left
      // off and on the model.
      await world.sendTask(greet.id, { text: "Greet in Spanish too." });
      const second = await runIs(world, greet.id, "completed", 1);
      expect(second.sessionId).toBe(first.sessionId);
      expect(opened).toEqual([
        { model: undefined, resume: undefined },
        {
          model: "opus",
          resume: world.host.store.readValue(
            sqlNullableText,
            "SELECT native_id FROM session WHERE id = ?",
            first.sessionId,
          ),
        },
      ]);

      // The runtime changes under another run: the session stays the run's, and readable, until
      // the run is over; then it is retired, and the task's next run gets one of its own.
      const wave = await task({ title: "Wave" });
      await page(world, wave.id);
      const waveRun = await runIs(world, wave.id, "running");
      await turnUnderWay(world, expectPresent(waveRun.sessionId));
      await sessions.retireAgent(agent.id);
      await world.call("sessions", "resync", { session: waveRun.sessionId });
      expect(world.core(expectPresent(waveRun.sessionId))?.running).toBe(true);
      expectPresent(gates[1]).open();
      expect(await runIs(world, wave.id, "completed")).toMatchObject({
        error: null,
      });
      await expect(
        world.call("sessions", "resync", { session: waveRun.sessionId }),
      ).rejects.toThrow(/no session/u);
      expect(
        world.host.store.readValue(
          sqlNumber,
          "SELECT retired FROM session WHERE id = ?",
          waveRun.sessionId,
        ),
      ).toBe(1);
      await world.sendTask(wave.id, { text: "Wave in Spanish too." });
      const again = await runIs(world, wave.id, "completed", 1);
      expect(again).toMatchObject({
        continuesRunId: waveRun.id,
        workspace: waveRun.workspace,
      });
      expect(again.sessionId).not.toBe(waveRun.sessionId);
      // Told the whole brief again: the new session remembers nothing.
      expect(opened.slice(2)).toEqual([
        { model: undefined, resume: undefined },
        { model: undefined, resume: undefined },
      ]);
      expect(expectPresent(ada.told[3]).input).toBe(
        `${brief(wave, world.conversations()[0], workspacePath(again), fallbackBranch(wave))}\n\n${chatInput(wave, "Wave in Spanish too.")}`,
      );
    } finally {
      for (const gate of gates) {
        gate.open();
      }
      await world.stop();
    }
  });
});

/* ---------------------------------------------------------------- a run that was stopped */

describe("a run that was stopped", () => {
  it("writes nothing its tools say after the stop, though its turn goes on for a moment", async () => {
    const stops = [latch(), latch()];
    /** What the tools answered each run, by task. */
    const said: Record<
      number,
      { name: string; text: string; refused: boolean }[]
    > = {};
    const ada = model(async (turn, tools) => {
      const number = numberOf(turn.input);
      turn.say("Working.");
      await expectPresent(stops[number - 1]).wait;
      // The stop is in and the turn is still going: the model gets its last calls in.
      const host = served(tools);
      for (const [name, args] of [
        ["finish_task", { summary: "Too late." }],
        ["comment_task", { body: "One more note." }],
        ["update_task", { title: "Renamed too late" }],
        ["link_pull_request", { url: "https://github.com/acme/app/pull/42" }],
        [
          "draft_task",
          {
            title: "Drafted too late",
            goal: "Work the user stopped.",
            acceptance: "It is not left for the user to confirm.",
          },
        ],
        [
          "create_subtask",
          {
            title: "Split off too late",
            goal: "Work under the task the user stopped.",
            acceptance: "It is not left for the user to confirm.",
          },
        ],
      ] as const) {
        (said[number] ??= []).push({
          name,
          ...(await host.call(name, { ...args })),
        });
      }
    });
    const { world, conversation, task } = await yard({
      runtimes: [lingering(ada.turn)],
    });
    try {
      const cancelled = await task({ title: "Cancel me" });
      const away = await task({ title: "Put me away" });
      for (const one of [cancelled, away]) {
        await page(world, one.id);
      }
      const cancelledRun = await runIs(world, cancelled.id, "running");
      const awayRun = await runIs(world, away.id, "running");

      await world.call("tasks", "update", {
        taskId: cancelled.id,
        status: "cancelled",
      });
      await world.call("tasks", "archive", {
        taskId: away.id,
        stopRuns: true,
      });
      // Both stops are in, and both runs are still in their last turn.
      expect(
        runsOf(world, cancelled.id).at(-1)?.status === "running" &&
          runsOf(world, away.id).at(-1)?.status === "running",
      ).toBe(true);
      for (const stop of stops) {
        stop.open();
      }

      expect(await runIs(world, cancelled.id, "interrupted")).toMatchObject({
        id: cancelledRun.id,
        error: "The task is cancelled.",
      });
      expect(await runIs(world, away.id, "interrupted")).toMatchObject({
        id: awayRun.id,
        error: "The task is archived.",
      });
      const late = [
        {
          name: "finish_task",
          text: "this run was stopped, so there is nothing to report",
          refused: true,
        },
        {
          name: "comment_task",
          text: "this run was stopped, so the comment was not posted",
          refused: true,
        },
        {
          name: "update_task",
          text: "this run was stopped, so the task was not changed",
          refused: true,
        },
        {
          name: "link_pull_request",
          text: "this run was stopped, so the PR was not linked",
          refused: true,
        },
        {
          name: "draft_task",
          text: "this run was stopped, so the draft was not written",
          refused: true,
        },
        {
          name: "create_subtask",
          text: "this run was stopped, so the draft was not written",
          refused: true,
        },
      ];
      expect(said).toEqual({ 1: late, 2: late });

      // Nothing of it reached the board: the task stays cancelled, the other stays away and as
      // it was named, and no summary went into the conversation.
      expect(await taskIs(world, cancelled.id, "cancelled")).toMatchObject({
        title: "Cancel me",
        runStatus: "interrupted",
      });
      expect(heldTask(world, away.id)).toMatchObject({
        title: "Put me away",
        runStatus: "interrupted",
      });
      expect(expectPresent(heldTask(world, away.id)).archivedAt).not.toBe(null);
      expect(
        (await world.call<TaskResults["list"]>("tasks", "list", {})).tasks.map(
          (one) => one.id,
        ),
      ).not.toContain(away.id);
      for (const one of [cancelled, away]) {
        expect(heldTask(world, one.id)?.pullRequestLinks ?? []).toEqual([]);
        expect(
          logOf(world, one.id).filter((entry) => entry.kind === "comment"),
        ).toEqual([]);
      }
      expect(world.timeline(conversation.id)).toEqual([]);
      // Nor was a draft left in the conversation, for the user to find after the stop. The rows
      // are read from the store, not from what a client holds.
      expect(
        world.host.store
          .readAll(
            rowOf({ kind: sqlText }),
            "SELECT kind FROM message WHERE conversation_id = ?",
            conversation.id,
          )
          .map((row) => row.kind),
      ).toEqual([]);
    } finally {
      for (const stop of stops) {
        stop.open();
      }
      await world.stop();
    }
  });

  it("says so when its turn is stopped by nothing that stops a run, and the task stays where it is", async () => {
    const ada = model(holds);
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet" });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(run.sessionId));
      // Something else stopped the session's turn under the run, as an agent's change of model
      // once did: the run did not stop it, and the task did not ask for it.
      await world.host.product.sessions.stop(expectPresent(run.sessionId));
      expect(await runIs(world, made.id, "interrupted")).toMatchObject({
        id: run.id,
        error: STOPPED_OUTSIDE,
      });
      expect(endsOf(world, made.id)).toEqual([
        ["run_interrupted", STOPPED_OUTSIDE],
      ]);
      expect(world.logs.join("\n")).toMatch(
        /was interrupted: its session's turn was stopped, and nothing here stopped the run/u,
      );
      expect(await taskIs(world, made.id, "in_progress")).toMatchObject({
        runStatus: "interrupted",
      });
      // Nothing asks for the run again by itself.
      expect(runsOf(world, made.id)).toHaveLength(1);
    } finally {
      await world.stop();
    }
  });
});

/* ---------------------------------------------------------------- still starting */

describe("a run that is still starting", () => {
  it("is stopped before its worktree is made, and before its session is open, and is told nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-starting-"));
    try {
      const real = execFileSync("sh", ["-c", "command -v git"], {
        encoding: "utf8",
      }).trim();
      // A git that takes a moment to make a worktree, and a runtime that takes one to open a
      // session: a stop can land while the run is still starting.
      const slow = join(dir, "slow-git");
      writeFileSync(
        slow,
        `#!/bin/sh\n[ "$3" = worktree ] && [ "$4" = add ] && sleep 1\nexec "${real}" "$@"\n`,
      );
      chmodSync(slow, 0o755);
      const ada = model(finishes("Never said."));
      const { world, task } = await yard({
        runtimes: [slowToOpen(claude(ada.turn), 800)],
        git: slow,
      });
      try {
        const worktree = (made: BoardTaskDetail) =>
          join(world.dataDir, "worktrees", `task-${made.number}`);

        // Stopped by the user while git is still at work.
        const early = await task({ title: "Stop me early" });
        await page(world, early.id);
        const first = await runIs(world, early.id, "starting");
        await world.call("tasks", "interrupt", {
          taskId: early.id,
          runId: first.id,
        });
        expect(await runIs(world, early.id, "interrupted")).toMatchObject({
          id: first.id,
          error: "Stopped by the user.",
          sessionId: null,
          workspace: null,
        });
        expect(await taskIs(world, early.id, "todo")).toMatchObject({
          runStatus: "interrupted",
        });
        expect(kindsOf(world, early.id)).toEqual([
          "created",
          "run_queued",
          "run_interrupted",
        ]);

        // Cancelled while its session is being opened. The worktree is made by then, and named.
        const opening = await task({ title: "Cancel me while opening" });
        await page(world, opening.id);
        const second = await runIs(world, opening.id, "starting");
        await until(
          () => existsSync(worktree(opening)),
          "the worktree to be made",
        );
        await new Promise((resolve) => {
          setTimeout(resolve, 300);
        });
        await world.call("tasks", "update", {
          taskId: opening.id,
          status: "cancelled",
        });
        const stopped = await runIs(world, opening.id, "interrupted");
        expect(stopped).toMatchObject({
          id: second.id,
          error: "The task is cancelled.",
          workspace: worktree(opening),
        });
        expect(stopped.sessionId).not.toBe(null);
        expect(await taskIs(world, opening.id, "cancelled")).toMatchObject({
          runStatus: "interrupted",
        });
        expect(kindsOf(world, opening.id)).toEqual([
          "created",
          "run_queued",
          "status",
          "run_interrupted",
        ]);

        // Neither run reached a model.
        expect(ada.told).toEqual([]);
      } finally {
        await world.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ---------------------------------------------------------------- the host going away */

describe("the host going away", () => {
  it("ends the runs under way as failures that say the host restarted, before anything is closed", async () => {
    const gate = latch();
    const ada = model(async (turn, tools) => {
      await holdsUntil(turn, gate);
      await finishes("Never written.")(turn, tools);
    });
    const runtimes = [claude(ada.turn)];
    const before = await yard({ runtimes });
    const end = endOf(before.world);
    try {
      const made = await before.task({ title: "Hold" });
      await page(before.world, made.id);
      const run = await runIs(before.world, made.id, "running");

      // Stopped as a signal stops the host: the run ends, saying so, while the board is still
      // there to be told, and its last report is not taken.
      await end();
      expect(before.world.logs.join("\n")).not.toMatch(
        /could not be settled|could not be carried out/u,
      );

      const after = await yard({
        runtimes,
        dataDir: before.world.dataDir,
        name: "Bob",
      });
      try {
        await page(after.world, made.id);
        expect(await runIs(after.world, made.id, "failed")).toMatchObject({
          id: run.id,
          error: REMEMBERED,
        });
        expect(endsOf(after.world, made.id)).toEqual([
          ["run_failed", REMEMBERED],
        ]);
        expect(await taskIs(after.world, made.id, "in_progress")).toMatchObject(
          {
            runStatus: "failed",
          },
        );
        expect(runsOf(after.world, made.id)).toHaveLength(1);
        expect(tasksTold(ada)).toEqual([1]);
        // The report the stopped run tried to give was not posted anywhere.
        expect(
          logOf(after.world, made.id).filter(
            (entry) => entry.kind === "comment",
          ),
        ).toEqual([]);
      } finally {
        await after.world.halt();
      }
    } finally {
      gate.open();
      await end(true);
    }
  });

  it("stops waiting to tidy a worktree once the board is closed", async () => {
    const ada = model(holds);
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    const end = endOf(world);
    try {
      const made = await task({ title: "Greet" });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");
      await turnUnderWay(world, expectPresent(run.sessionId));
      // Done under the run: the worktree is tidied once the run has wound down, and that is
      // asked again five seconds later.
      await world.call("tasks", "update", {
        taskId: made.id,
        status: "done",
      });
      expect(await runIs(world, made.id, "interrupted")).toMatchObject({
        error: "The task is done.",
      });
      expect(existsSync(expectPresent(run.workspace))).toBe(true);

      // The host goes away inside that minute. The question is dropped with it, not asked of a
      // board that is closed (which would be an error nobody catches).
      await end();
      await new Promise((resolve) => {
        setTimeout(resolve, 5500);
      });
    } finally {
      await end(true);
    }
  }, 20_000);
});

/* ---------------------------------------------------------------- a task carried on */

describe("a task carried on", () => {
  it("is carried on in a session the runtime no longer has: a new one, told the whole brief again, which the next run goes on in", async () => {
    let lost = false;
    let firstTurn: ScriptedTurn | undefined;
    const ada = model(
      async (turn, tools) => {
        firstTurn ??= turn;
        await finishes("First pass.")(turn, tools);
      },
      finishes("Second pass."),
      finishes("Third pass."),
    );
    const inner = claude(ada.turn);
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
    const runtimes = [flaky];
    const before = await yard({ runtimes });
    const end = endOf(before.world);
    try {
      const made = await before.task({
        title: "Greet",
        description: "Say hello.",
      });
      await page(before.world, made.id);
      const first = await runIs(before.world, made.id, "completed");
      await taskIs(before.world, made.id, "in_review");

      // The runtime's process ends while the host still holds the session open, and the runtime
      // no longer has the conversation.
      expectPresent(firstTurn).exit(1);
      lost = true;
      await before.world.sendTask(made.id, { text: "Greet in Spanish too." });
      const second = await runIs(before.world, made.id, "completed", 1);
      expect(second).toMatchObject({
        continuesRunId: first.id,
        workspace: first.workspace,
      });
      expect(second.sessionId).not.toBe(first.sessionId);
      expect(before.world.logs.join("\n")).toMatch(/no longer has session/u);
      // Told the whole brief again, then what was said on the task: it remembers nothing.
      expect(expectPresent(ada.told[1]).input).toBe(
        `${brief(made, before.conversation, workspacePath(second), fallbackBranch(made))}\n\n${chatInput(made, "Greet in Spanish too.")}`,
      );
      // The old session is not followed any more; the new one holds this run alone.
      await expect(
        before.world.call("sessions", "resync", { session: first.sessionId }),
      ).rejects.toThrow(/no session/u);
      before.world.client.wire.subscribe(`sessions.${second.sessionId}`);
      await until(
        () => before.world.core(expectPresent(second.sessionId)) !== undefined,
        "the new session's state",
      );
      expect(
        before.world
          .transcript(expectPresent(second.sessionId))
          .map((entry) => entry.message.role),
      ).toEqual(["user", "assistant"]);

      // What the run made is what the next run continues, across a restart of the host too.
      before.world.client.close();
      await end();
      const after = await yard({
        runtimes,
        dataDir: before.world.dataDir,
        name: "Bob",
      });
      try {
        await page(after.world, made.id);
        await after.world.sendTask(made.id, { text: "And in French." });
        const third = await runIs(after.world, made.id, "completed", 2);
        expect(third).toMatchObject({
          continuesRunId: second.id,
          sessionId: second.sessionId,
        });
        expect(expectPresent(ada.told[2]).input).toBe(
          chatInput(made, "And in French."),
        );
      } finally {
        await after.world.halt();
      }
    } finally {
      await end(true);
    }
  });
});

/* ---------------------------------------------------------------- worktrees */

describe("a worktree that could not be made", () => {
  it("is said so in a sentence a page reads, with what git said in the host's log alone", async () => {
    // A project that is no repository, asked for a worktree all the same.
    const plain = model(finishes("Never said."));
    const noRepo = await yard({
      runtimes: [claude(plain.turn)],
      isRepository: async () => true,
      plain: true,
    });
    try {
      const made = await noRepo.task({ title: "Greet" });
      await page(noRepo.world, made.id);
      expect(await runIs(noRepo.world, made.id, "failed")).toMatchObject({
        sessionId: null,
        error: NO_REPOSITORY,
      });
      expect(plain.told).toEqual([]);
      expect(noRepo.world.logs.join("\n")).toContain(
        `${noRepo.repo} is not a git repository`,
      );
    } finally {
      await noRepo.world.stop();
    }

    const ada = model(async (turn, tools) => {
      await finishes(`Done: ${numberOf(turn.input)}.`)(turn, tools);
    });
    const { world, repo, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const first = await task({ title: "First" });
      // A base that is no branch of the project.
      const named = await task({ title: "Named", base: "no-such-branch" });
      await page(world, first.id);
      await page(world, named.id);
      const done = await runIs(world, first.id, "completed");
      expect(await runIs(world, named.id, "failed")).toMatchObject({
        sessionId: null,
        error: noBase("no-such-branch"),
      });
      const activity = world.host.product.tasks.board
        .activity(named.id)
        .find((row) => row.kind === "run_failed");
      expect(activity).toMatchObject({
        body: noBase("no-such-branch"),
        data: { failureSource: "worktree" },
      });
      const chat = expectPresent(
        expectPresent(heldTask(world, named.id)).executionConversationId,
      );
      await world.follow(`conversations.${chat}`);
      const reply = world.timeline(chat).find((row) => row.status === "failed");
      expect(reply).toMatchObject({
        text: noBase("no-such-branch"),
        data: { failureSource: "worktree" },
      });
      expect(JSON.stringify([activity, reply])).not.toContain(
        "fatal: invalid reference",
      );
      expect(world.logs.join("\n")).toMatch(
        /the worktree could not be made: fatal: invalid reference: no-such-branch/u,
      );

      // A base derived from the one task it depends on, which is past review but whose branch
      // is gone (merged, and taken away with its worktree): that work is in the project's
      // checkout, so the run starts there rather than failing on a name that is gone.
      git(repo, "worktree", "remove", expectPresent(done.workspace));
      git(repo, "branch", "-D", fallbackBranch(first));
      const waiting = await task({
        title: "Waiting",
        dependsOn: [{ task: "#1" }],
      });
      await page(world, waiting.id);
      expect(await runIs(world, waiting.id, "completed")).toMatchObject({
        sessionId: expect.any(String) as unknown as string,
        error: null,
      });
      // The same for a base the task names itself (`#1`), which is that task's branch by name.
      const named2 = await task({ title: "On gone", base: "#1" });
      await page(world, named2.id);
      expect(await runIs(world, named2.id, "completed")).toMatchObject({
        error: null,
      });
      // Said on each timeline, in the host's own name: the run was to start from a branch that
      // is gone, and a run that quietly starts elsewhere is a thing a person should be told.
      for (const gone of [waiting, named2]) {
        expect(
          logOf(world, gone.id)
            .filter(
              (entry) =>
                entry.kind === "comment" && entry.actor.kind === "system",
            )
            .map((entry) => entry.body),
        ).toEqual([
          `This run starts from the project's checkout: the base it was to start from, ${fallbackBranch(first)}, is no longer in the repository.`,
        ]);
      }
      expect(tasksTold(ada)).toEqual([1, 3, 4]);
    } finally {
      await world.stop();
    }
  });
});

describe("a parent's worktree", () => {
  it("stays while the parent is made done by its subtasks, and goes when the parent is archived", async () => {
    const ada = model(async (turn, tools) => {
      const cwd = expectPresent(turn.options.cwd);
      if (numberOf(turn.input) === 1) {
        writeFileSync(join(cwd, "parent.txt"), "parent\n");
        git(cwd, "add", ".");
        git(cwd, "commit", "--quiet", "-m", "Parent");
      }
      await finishes(`Done: ${numberOf(turn.input)}.`)(turn, tools);
    });
    const { world, repo, agent, conversation, task } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      // A task that ran before it was given a subtask has a worktree of its own.
      const parent = await task({ title: "Parent", description: "Oversee." });
      await page(world, parent.id);
      const taskRun = await runIs(world, parent.id, "completed");
      const worktree = expectPresent(taskRun.workspace);
      const { tasks: children } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          parent: parent.id,
          conversationId: conversation.id,
          tasks: [{ title: "Child", assignee: agent.id }],
        },
      );
      const child = expectPresent(children[0]);
      await page(world, child.id);
      expect(await runIs(world, child.id, "completed")).toMatchObject({
        error: null,
      });
      expect(await taskIs(world, parent.id, "in_review")).toMatchObject({
        runStatus: "completed",
      });

      // The child is accepted, and the parent is done by that: its worktree stays, as a task
      // finished by hand keeps its own until it is archived.
      await world.call("tasks", "update", {
        taskId: child.id,
        status: "done",
      });
      expect(await taskIs(world, parent.id, "done")).toMatchObject({
        runStatus: "completed",
      });
      // No run of it was stopped (it had none going): what the board did was to move it.
      expect(endsOf(world, parent.id)).toEqual([["run_completed", null]]);
      expect(worktrees(repo).map((one) => one.path)).toContain(worktree);

      // Archived: the worktree goes, as every finished task's does. The branch stays.
      await world.call("tasks", "archive", { taskId: parent.id });
      await until(
        () => !worktrees(repo).some((one) => one.path === worktree),
        "the parent's worktree to be taken away",
      );
      expect(git(repo, "branch", "--list", fallbackBranch(parent))).toBe(
        fallbackBranch(parent),
      );
    } finally {
      await world.stop();
    }
  });
});

/* ---------------------------------------------------------------- a runtime that cannot start a run */

describe("a runtime that cannot start a run", () => {
  it("is said so in a sentence a page reads: one that is not installed, one that would not open the session", async () => {
    const ada = model(finishes("Never said."));
    const base = claude(ada.turn);
    const missing: Runtime = {
      ...base,
      installation: async () => ({ kind: "not_found" }),
    };
    const noRuntime = await yard({ runtimes: [missing] });
    try {
      const made = await noRuntime.task({ title: "Greet" });
      await page(noRuntime.world, made.id);
      expect(await runIs(noRuntime.world, made.id, "failed")).toMatchObject({
        sessionId: null,
        error: NOT_INSTALLED,
      });
      expect(ada.told).toEqual([]);
    } finally {
      await noRuntime.world.stop();
    }

    // A runtime whose program is not there to be run.
    const spawn = Object.assign(new Error("spawn claude ENOENT"), {
      code: "ENOENT",
    });
    const wouldNotOpen: Runtime = {
      ...base,
      session: async () => {
        throw spawn;
      },
    };
    const closed = await yard({ runtimes: [wouldNotOpen] });
    try {
      const made = await closed.task({ title: "Greet" });
      await page(closed.world, made.id);
      const failed = await runIs(closed.world, made.id, "failed");
      expect(failed).toMatchObject({ sessionId: null, error: NOT_OPENED });
      // The runtime's own words are in the host's log, and what sort of failure it is on the run.
      expect(closed.world.logs.join("\n")).toMatch(
        /could not run: claude could not open the session: spawn claude ENOENT/u,
      );
      expect(
        closed.world.host.store.readValue(
          sqlNullableText,
          "SELECT error_code FROM task_run WHERE id = ?",
          failed.id,
        ),
      ).toBe("configuration_missing");
      expect(ada.told).toEqual([]);
      // A failure moves the task's status not at all.
      expect(await taskIs(closed.world, made.id, "todo")).toMatchObject({
        runStatus: "failed",
      });
    } finally {
      await closed.world.stop();
    }
  });
});

/* ---------------------------------------------------------------- deleting a task */

describe("deleting a task", () => {
  it("takes a run that waits in the queue with it, and lets go the session of one whose run has ended", async () => {
    const gates = [latch(), latch()];
    const ada = model(async (turn, tools) => {
      const number = numberOf(turn.input);
      if (number <= 2) {
        await holdsUntil(turn, expectPresent(gates[number - 1]));
      }
      await finishes(`Done: ${number}.`)(turn, tools);
    });
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const held = [
        await task({ title: "Hold one" }),
        await task({ title: "Hold two" }),
      ];
      const waiting = await task({
        title: "Waiting",
        dependsOn: [{ task: "#1" }],
      });
      for (const one of [...held, waiting]) {
        await page(world, one.id);
      }
      for (const one of held) {
        await runIs(world, one.id, "running");
      }
      await until(
        () => runOf(world, waiting.id)?.queueReason === "waiting_deps",
        "the third run to wait for the first task",
      );

      // A run that is going keeps its task from being deleted.
      await expect(
        world.call("tasks", "delete", { taskId: expectPresent(held[0]).id }),
      ).rejects.toThrow(
        /a run is working on this task; stop it before deleting/u,
      );

      // A run that only waits does not. It goes with the task, and what was said for it too.
      await world.sendTask(waiting.id, { text: "Take your time." });
      await world.call("tasks", "delete", { taskId: waiting.id });
      expect(world.host.product.tasks.board.detail(waiting.id)).toBeUndefined();
      expect(
        world.host.store.readValue(
          sqlNumber,
          "SELECT COUNT(*) FROM task_run WHERE task_id = ?",
          waiting.id,
        ),
      ).toBe(0);

      for (const gate of gates) {
        gate.open();
      }
      for (const one of held) {
        await runIs(world, one.id, "completed");
      }
      // Nothing of the deleted task started once what it waited for resolved.
      expect(tasksTold(ada).toSorted()).toEqual([1, 2]);

      // A task whose run has ended goes too, and its session with it: the runtime process still
      // open for it is let go at once, and clients stop following it.
      const done = await runIs(world, expectPresent(held[0]).id, "completed");
      const sessions = world.host.product.sessions;
      expect(sessions.live(expectPresent(done.sessionId))).not.toBe(undefined);
      await world.call("tasks", "delete", {
        taskId: expectPresent(held[0]).id,
      });
      expect(sessions.live(expectPresent(done.sessionId))).toBe(undefined);
      expect(sessions.get(expectPresent(done.sessionId))).toBeUndefined();
      await expect(
        world.call("sessions", "resync", { session: done.sessionId }),
      ).rejects.toThrow(/no session/u);
      // The other task's session is not touched.
      const kept = await runIs(world, expectPresent(held[1]).id, "completed");
      expect(sessions.get(expectPresent(kept.sessionId))).not.toBe(undefined);
    } finally {
      for (const gate of gates) {
        gate.open();
      }
      await world.stop();
    }
  });
});

/* ---------------------------------------------------------------- where a worktree starts */

describe("where a worktree starts", () => {
  it("is a branch, a commit or a task's branch, never an option of git; an empty base is none", async () => {
    const ada = model(finishes("Done."));
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      for (const base of ["--lock", " --no-checkout", "-b"]) {
        await expect(task({ title: "Option", base })).rejects.toThrow(
          /a base is a branch, a commit or a task's number \(#N\), not an option of git/u,
        );
      }
      expect(
        (await world.call<TaskResults["list"]>("tasks", "list", {})).tasks,
      ).toEqual([]);

      // Empty is none: where the worktree starts is derived, as for a task that names no base.
      const first = await task({ title: "First" });
      const empty = await task({
        title: "Empty",
        base: "",
        dependsOn: [{ task: "#1" }],
      });
      await page(world, first.id);
      await page(world, empty.id);
      await runIs(world, first.id, "completed");
      await runIs(world, empty.id, "completed");
      expect(heldTask(world, empty.id)?.workspace.base).toBe(
        fallbackBranch(first),
      );
      expect(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT base_branch FROM task WHERE id = ?",
          empty.id,
        ),
      ).toBe(null);
      expect(ada.told).toHaveLength(2);
    } finally {
      await world.stop();
    }
  });
});

/* ---------------------------------------------------------------- how a run says it ended */

describe("how a run says it ended", () => {
  it("is a sentence a page shows, whatever ended it", () => {
    const id = "3f2a4d5e-8a7b-4c6d-9e0f-112233445566";
    const said = [
      // Could not begin.
      "The task is gone.",
      `The agent mentioned on this task (${id}) is not registered.`,
      `The agent assigned to execute this task (${id}) is not registered (this is the assignee, not the agent that made the task).`,
      `The agent that made this task and was to execute it (${id}) is not registered.`,
      "The task's project is gone.",
      "Codex takes no tools from the host, so an agent on it cannot report on a task. Give the task to an agent on another runtime.",
      NO_GIT,
      NO_REPOSITORY,
      GIT_REFUSED,
      GIT_TIMED_OUT,
      "The project's directory is not there, so the task's worktree could not be made.",
      "The worktree could not be made: it starts at yuki/task-12, the branch of #12 \"A title with, a comma\", the one task it depends on, which is not done. Git's own words are in the host's log.",
      "Cannot fast-forward develop from upstream/develop because local and remote commits diverged. Reconcile the branch or pick an explicit base, then retry.",
      "Syncing develop from upstream/develop did not finish in time. Check remote access and retry. Git's own words are in the host's log.",
      "Authentication failed while syncing develop from upstream/develop. Refresh your Git credentials or SSH agent and retry. Git's own words are in the SSH host's Details.",
      "Could not sync develop from upstream/develop before making the worktree. Check the remote and retry. Git's own words are in the host's log.",
      NOT_INSTALLED,
      NOT_OPENED,
      "The run could not be carried out. Its own words are in the host's log.",
      // Stopped.
      STOPPED_OUTSIDE,
      "Stopped by the user.",
      "The agent was deleted.",
      "The task is done.",
      "The task is cancelled.",
      "The task is archived.",
      "The task is done: all of its subtasks are.",
      "The task is cancelled with #12.",
      // Ended without any reply, or under a restart.
      "The run ended without a reply or a task report.",
      REMEMBERED,
    ];
    for (const sentence of said) {
      expect(reads(sentence), sentence).toBe(true);
    }

    // What the page would not show, and so is not written any more: a path first, a runtime's
    // own words, an agent's name as its user wrote it.
    for (const sentence of [
      "/home/someone/projects/yuki is not a git repository, so its tasks can only run in local mode",
      "claude could not open the session: spawn claude ENOENT",
      "Agent Bob [reviewer] was deleted.",
      "The worktree could not be made: /data/worktrees/p/task-400 is not a git repository",
    ]) {
      expect(reads(sentence), sentence).toBe(false);
    }
  });
});
/* ---------------------------------------------------------------- a task in several directories */

interface Pair {
  world: World;
  /** The one project the group works in. */
  web: ProjectView;
  /** Its primary directory: where the group's sessions start. */
  webDirectoryId: string;
  /** A second directory of that project: a repository of its own unless the api is plain. */
  api: ProjectDirectoryView;
  agent: AgentView;
  conversation: ConversationSummary;
  /** A task for the agent, in the group, in the directories the call adds to it. */
  task(
    fields: Record<string, unknown>,
    args?: Record<string, unknown>,
  ): Promise<BoardTaskDetail>;
}

/**
 * A host, one project working in two directories of it, an agent, and the group that works in both:
 * `web` first, `api` second. Each is a repository of its own unless the api is asked to be plain.
 */
async function pair(options: {
  runtimes: readonly Runtime[];
  /** The second directory is no repository. */
  plainApi?: boolean;
}): Promise<Pair> {
  const world = await World.start({
    runtimes: registryOf(...options.runtimes),
  });
  const webDir = join(world.dataDir, "web");
  const apiDir = join(world.dataDir, "api");
  repository(webDir);
  if (options.plainApi === true) {
    mkdirSync(apiDir, { recursive: true });
  } else {
    repository(apiDir);
  }
  const agent = await world.agent("Ada");
  const web = (await world.project(webDir)).project;
  // The api is a second directory of the one project, not a project of its own: a project works in
  // as many directories as it is given, and a chat of it picks the ones it works in out of them.
  const { directory: api } = await world.call<ProjectResults["addDirectory"]>(
    "projects",
    "addDirectory",
    { projectId: web.id, path: apiDir },
  );
  const webDirectoryId = expectPresent(web.primaryDirectoryId);
  const { conversation } = await world.call<ConversationResults["create"]>(
    "conversations",
    "create",
    {
      projectId: web.id,
      directoryIds: [webDirectoryId, api.id],
      agentIds: [agent.id],
    },
  );
  world.client.wire.subscribe(`conversations.${conversation.id}`);
  const task = async (
    fields: Record<string, unknown>,
    args: Record<string, unknown> = {},
  ) => {
    const createdTasks = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        conversationId: conversation.id,
        tasks: [{ assignee: agent.id, ...fields }],
        ...args,
      },
    );
    return expectPresent(createdTasks.tasks[0]);
  };
  return {
    world,
    web,
    webDirectoryId,
    api,
    agent,
    conversation,
    task,
  };
}

/** Where a task's worktree in one of its directories is, as the host keeps it. */
const pathOf = (world: World, taskId: string, directoryId: string) =>
  world.host.store.readValue(
    sqlNullableText,
    "SELECT path FROM task_workspace WHERE task_id = ? AND directory_id = ?",
    taskId,
    directoryId,
  );

/** The mark a second directory of a task's worktree carries, as its path is made. */
const markOf = (directory: { id: string }): string =>
  directory.id.replaceAll("-", "").slice(0, 8);

/** What a run in several directories is told of where it works, as a model reads it. */
function several(
  where: readonly { name: string; cwd: string; branch: string | null }[],
): string {
  const first = expectPresent(where[0]);
  const each =
    first.branch === null
      ? "each in a directory of its own"
      : "each in a git worktree of its own";
  const lines = where.map(
    (one) => `- ${one.name} — ${workingIn(one.cwd, one.branch)}`,
  );
  return `## Where you work\n\nThis task works in ${where.length} directories, ${each}. Your session starts in the first; go into the others by these paths.\n\n${lines.join("\n")}`;
}

describe("a task in several directories", { timeout: 30_000 }, () => {
  it("makes a worktree in each of them, and its session starts in the first", async () => {
    const looked = latch();
    const ada = model(async (turn, tools) => {
      await holdsUntil(turn, looked);
      await finishes("Did both.")(turn, tools);
    });
    const { world, web, webDirectoryId, api, task } = await pair({
      runtimes: [claude(ada.turn)],
    });
    try {
      const made = await task({ title: "Both", description: "In both." });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");

      const webAt = join(world.dataDir, "worktrees", "task-1");
      const apiAt = join(world.dataDir, "worktrees", `task-1-${markOf(api)}`);
      const branch = fallbackBranch(made);
      // One worktree in each repository, on the same branch name, each in its own directory.
      expect(worktrees(web.path)).toEqual([
        { path: web.path, branch: "main" },
        { path: webAt, branch },
      ]);
      expect(worktrees(api.path)).toEqual([
        { path: api.path, branch: "main" },
        { path: apiAt, branch },
      ]);
      // The session is the first directory's, and the run says nothing else of the other.
      expect(run.workspace).toBe(webAt);
      expect(expectPresent(ada.told[0]).cwd).toBe(webAt);
      expect(expectPresent(ada.told[0]).input).toContain(
        several([
          { name: web.name, cwd: webAt, branch },
          { name: api.name, cwd: apiAt, branch },
        ]),
      );
      // Each directory's worktree is on the task, in the project's order, and the task belongs to
      // the one project however many of its directories it works in.
      const detail = expectPresent(heldTask(world, made.id));
      const webHead = git(web.path, "rev-parse", "HEAD");
      const apiHead = git(api.path, "rev-parse", "HEAD");
      const noUpstream = (commit: string) => ({
        status: "no_upstream",
        baseRef: "main",
        localBranch: "main",
        startCommit: commit,
        note: "Local branch main has no upstream tracking branch; started from local commit.",
      });
      expect(detail.projectIds).toEqual([web.id]);
      expect(detail.directoryIds).toEqual([webDirectoryId, api.id]);
      expect(detail.workspaces).toEqual([
        {
          projectId: web.id,
          directoryId: webDirectoryId,
          mode: "worktree",
          base: null,
          baseRef: "main",
          baseCommit: webHead,
          baseSync: noUpstream(webHead),
          path: webAt,
          branch,
        },
        {
          projectId: web.id,
          directoryId: api.id,
          mode: "worktree",
          base: null,
          baseRef: "main",
          baseCommit: apiHead,
          baseSync: noUpstream(apiHead),
          path: apiAt,
          branch,
        },
      ]);
      // The task's own columns are the first directory's, kept equal.
      expect(detail.workspace).toEqual({
        mode: "worktree",
        base: null,
        baseRef: "main",
        baseCommit: webHead,
        baseSync: noUpstream(webHead),
        path: webAt,
        branch,
      });

      // Done and clean: both worktrees go, and both paths with them.
      looked.open();
      await runIs(world, made.id, "completed");
      await world.call("tasks", "update", { taskId: made.id, status: "done" });
      await until(
        () =>
          worktrees(web.path).length === 1 && worktrees(api.path).length === 1,
        "both worktrees to be taken away",
      );
      // Both paths are cleared with the worktrees, and both branches stay with the task.
      await until(
        () => pathOf(world, made.id, webDirectoryId) === null,
        "the first path to be cleared",
      );
      await until(
        () => pathOf(world, made.id, api.id) === null,
        "the second path to be cleared",
      );
      expect(existsSync(webAt)).toBe(false);
      expect(existsSync(apiAt)).toBe(false);
      const currentTask = expectPresent(heldTask(world, made.id));
      expect(
        expectPresent(currentTask.workspaces).map((one) => one.branch),
      ).toEqual([branch, branch]);
    } finally {
      await world.stop();
    }
  });

  it("works in the directories themselves when one of them is no repository", async () => {
    const ada = model(finishes("Done."));
    const { world, web, api, task } = await pair({
      runtimes: [claude(ada.turn)],
      plainApi: true,
    });
    try {
      const made = await task({ title: "One of them plain" });
      expect(made.workspaceMode).toBe("local");
      await page(world, made.id);
      const run = await runIs(world, made.id, "completed");
      // No worktree anywhere: the session is the first directory's own.
      expect(run.workspace).toBe(web.path);
      expect(worktrees(web.path)).toEqual([{ path: web.path, branch: "main" }]);
      expect(expectPresent(ada.told[0]).input).toContain(
        several([
          { name: web.name, cwd: web.path, branch: null },
          { name: api.name, cwd: api.path, branch: null },
        ]),
      );
      const currentTask = expectPresent(heldTask(world, made.id));
      expect(
        expectPresent(currentTask.workspaces).map((one) => one.path),
      ).toEqual([null, null]);
    } finally {
      await world.stop();
    }
  });

  it("takes away the one that is clean, and keeps the one with work left in it", async () => {
    const ada = model(finishes("Done."));
    const { world, webDirectoryId, api, task } = await pair({
      runtimes: [claude(ada.turn)],
    });
    try {
      const made = await task({ title: "Both" });
      await page(world, made.id);
      await runIs(world, made.id, "completed");
      const webAt = join(world.dataDir, "worktrees", "task-1");
      const apiAt = join(world.dataDir, "worktrees", `task-1-${markOf(api)}`);
      // What the user left in the second directory's worktree, and did not commit.
      writeFileSync(join(apiAt, "wip.txt"), "wip\n");

      await world.call("tasks", "update", { taskId: made.id, status: "done" });
      await until(
        () => !existsSync(webAt),
        "the clean worktree to be taken away",
      );
      // The other stays, with what was left in it, and its path stays with the task.
      expect(existsSync(apiAt)).toBe(true);
      expect(git(apiAt, "status", "--porcelain")).toBe("?? wip.txt");
      await until(
        () => pathOf(world, made.id, webDirectoryId) === null,
        "the clean worktree's path to be cleared",
      );
      expect(pathOf(world, made.id, api.id)).toBe(apiAt);
      expect(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT worktree_path FROM task WHERE id = ?",
          made.id,
        ),
      ).toBeNull();
    } finally {
      await world.stop();
    }
  });

  it("asks again for the one it kept once the task is finished anew", async () => {
    const ada = model(finishes("Done."));
    const { world, webDirectoryId, api, task } = await pair({
      runtimes: [claude(ada.turn)],
    });
    try {
      const made = await task({ title: "Again" });
      await page(world, made.id);
      await runIs(world, made.id, "completed");
      const apiAt = join(world.dataDir, "worktrees", `task-1-${markOf(api)}`);
      // Work left in the second directory's worktree, not committed: the first finish keeps it.
      writeFileSync(join(apiAt, "wip.txt"), "wip\n");
      const finish = () =>
        world.call("tasks", "update", { taskId: made.id, status: "done" });
      await finish();
      await until(
        () => pathOf(world, made.id, webDirectoryId) === null,
        "the clean worktree's path to be cleared",
      );
      expect(existsSync(apiAt)).toBe(true);

      // Committed since, and the task back to work and finished anew: the one that was kept is
      // asked for again, and taken away now that there is nothing left in it.
      git(apiAt, "add", "wip.txt");
      git(apiAt, "commit", "--quiet", "-m", "The work is committed");
      await world.call("tasks", "update", {
        taskId: made.id,
        status: "in_progress",
      });
      await finish();
      await until(
        () => !existsSync(apiAt),
        "the kept worktree to be taken away once its work is committed",
      );
      await until(
        () => pathOf(world, made.id, api.id) === null,
        "its path to be cleared",
      );
    } finally {
      await world.stop();
    }
  });

  it("starts each directory's worktree where that directory's own work starts", async () => {
    const ada = model(finishes("Done."));
    const { world, web, api, agent, conversation } = await pair({
      runtimes: [claude(ada.turn)],
    });
    try {
      // The API repository alone has the requested name already.
      git(api.path, "branch", "yuki/update-schema");
      const made = async (args: Record<string, unknown>) => {
        const createdTasks = await world.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            tasks: [
              {
                title: "Builds on it",
                branchSlug: "update-schema",
                assignee: agent.id,
              },
            ],
            ...args,
          },
        );
        return expectPresent(createdTasks.tasks[0]);
      };
      const first = await made({ conversationId: conversation.id });
      await page(world, first.id);
      await runIs(world, first.id, "completed");
      const marked = "yuki/update-schema-2";
      const branches = (id: string) =>
        expectPresent(expectPresent(heldTask(world, id)).workspaces).map(
          (one) => one.branch,
        );
      expect(branches(first.id)).toEqual(["yuki/update-schema", marked]);

      // One waiting for it starts at its branch in each of the two: the name each worktree is on.
      const second = await made({
        conversationId: conversation.id,
        tasks: [
          {
            title: "Second",
            assignee: agent.id,
            dependsOn: [{ task: `#${first.number}` }],
          },
        ],
      });
      await page(world, second.id);
      await runIs(world, second.id, "completed");
      const currentTask = expectPresent(heldTask(world, second.id));
      expect(
        expectPresent(currentTask.workspaces).map((one) => one.base),
      ).toEqual(["yuki/update-schema", marked]);

      // One whose dependency works in the first directory alone starts there from its branch, and
      // in the other directory from that directory's own HEAD.
      const onlyWeb = await world.legacyTopic(web.id);
      const third = await made({
        conversationId: onlyWeb.id,
        tasks: [
          {
            title: "In the first alone",
            assignee: agent.id,
            dependsOn: [{ task: `#${first.number}` }],
          },
        ],
      });
      await page(world, third.id);
      await runIs(world, third.id, "completed");
      const fourth = await made({
        conversationId: conversation.id,
        tasks: [
          {
            title: "After it",
            assignee: agent.id,
            dependsOn: [{ task: `#${third.number}` }],
          },
        ],
      });
      await page(world, fourth.id);
      await runIs(world, fourth.id, "completed");
      const currentTask2 = expectPresent(heldTask(world, fourth.id));
      expect(
        expectPresent(currentTask2.workspaces).map((one) => one.base),
      ).toEqual([fallbackBranch(third), null]);
    } finally {
      await world.stop();
    }
  });

  it("fails the run when a directory of the task is gone, and keeps what it made elsewhere", async () => {
    const ada = model(finishes("Done."));
    const { world, web, api, task } = await pair({
      runtimes: [claude(ada.turn)],
    });
    try {
      const made = await task({ title: "Both" });
      await page(world, made.id);
      await runIs(world, made.id, "completed");
      const webAt = join(world.dataDir, "worktrees", "task-1");
      const apiAt = join(world.dataDir, "worktrees", `task-1-${markOf(api)}`);
      // The run is over and its worktrees are the user's to review: nothing is taken away yet.
      expect(existsSync(webAt)).toBe(true);
      expect(existsSync(apiAt)).toBe(true);

      // The api's directory goes: a run again cannot make its worktree, and says whose it is.
      rmSync(api.path, { recursive: true, force: true });
      await world.call("tasks", "rerun", { taskId: made.id });
      const run = await runIs(world, made.id, "failed");
      expect(run.error).toBe(
        `${api.name}: The project's directory is not there, so the task's worktree could not be made.`,
      );
      expect(reads(expectPresent(run.error))).toBe(true);
      // What the first run made in the first directory is still there, and is used as it is.
      expect(existsSync(webAt)).toBe(true);
      expect(worktrees(web.path)).toEqual([
        { path: web.path, branch: "main" },
        { path: webAt, branch: fallbackBranch(made) },
      ]);
    } finally {
      await world.stop();
    }
  });

  it("names the second directory's worktree apart when both are the same repository", async () => {
    // Only the clone needs a collision suffix. Its path still uses the directory ID.
    const ada = model(finishes("Done."));
    const world = await World.start({ runtimes: registryOf(claude(ada.turn)) });
    try {
      const webDir = join(world.dataDir, "web");
      repository(webDir);
      const apiDir = join(world.dataDir, "api");
      git(world.dataDir, "clone", "--quiet", webDir, apiDir);
      git(apiDir, "branch", "yuki/update-schema");
      const agent = await world.agent("Ada");
      const web = (await world.project(webDir)).project;
      const { directory: api } = await world.call<
        ProjectResults["addDirectory"]
      >("projects", "addDirectory", { projectId: web.id, path: apiDir });
      const { conversation } = await world.call<ConversationResults["create"]>(
        "conversations",
        "create",
        {
          projectId: web.id,
          directoryIds: [expectPresent(web.primaryDirectoryId), api.id],
          agentIds: [agent.id],
        },
      );
      const createdTasks = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          conversationId: conversation.id,
          tasks: [
            {
              title: "One repository",
              branchSlug: "update-schema",
              assignee: agent.id,
            },
          ],
        },
      );
      const made = expectPresent(createdTasks.tasks[0]);
      await page(world, made.id);
      const run = await runIs(world, made.id, "completed");
      expect(run.error).toBeNull();
      const marked = "yuki/update-schema-2";
      const currentTask = expectPresent(heldTask(world, made.id));
      expect(
        expectPresent(currentTask.workspaces).map((one) => one.branch),
      ).toEqual(["yuki/update-schema", marked]);
      expect(
        worktrees(webDir)
          .map((one) => one.path)
          .sort(),
      ).toEqual([webDir, join(world.dataDir, "worktrees", "task-1")].sort());
      expect(
        worktrees(apiDir)
          .map((one) => one.path)
          .sort(),
      ).toEqual(
        [
          apiDir,
          join(world.dataDir, "worktrees", `task-1-${markOf(api)}`),
        ].sort(),
      );
    } finally {
      await world.stop();
    }
  });
});

/* ---------------------------------------------------------------- the inbox row */

/** The rows the inbox hands a client, newest first, once it follows the target. */
const inboxItems = (world: World): InboxItemView[] =>
  section<InboxItemView[]>(world.client, "inbox", "items") ?? [];

describe("a task's inbox row", () => {
  it("says a task is ready for review when its executor reports", async () => {
    const ada = model(finishes("Added hello.txt."));
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      await world.follow("inbox");
      const made = await task({ title: "Greet" });
      await page(world, made.id);
      await runIs(world, made.id, "completed");
      await taskIs(world, made.id, "in_review");
      await until(
        () => inboxItems(world).some((row) => row.kind === "review"),
        "the task's row to say it is ready for review",
      );
      expect(
        inboxItems(world).find((row) => row.taskId === made.id),
      ).toMatchObject({
        kind: "review",
        detail: "Ready for review",
        status: "in_review",
        unread: true,
      });
    } finally {
      await world.stop();
    }
  }, 30_000);

  it("is published when an agent's own tool changes it", async () => {
    const ada = model(finishes("Added hello.txt."), async (turn, tools) => {
      const said = await served(tools).call("mark_inbox_read", {
        tasks: ["#1"],
      });
      turn.say(said.text);
    });
    const { world, conversation, task } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      await world.follow("inbox");
      const made = await task({ title: "Greet" });
      await page(world, made.id);
      await runIs(world, made.id, "completed");
      const row = (id: string) =>
        inboxItems(world).find((each) => each.taskId === id);
      await until(() => row(made.id)?.kind === "review", "the review row");
      expect(expectPresent(row(made.id)).unread).toBe(true);

      // The chat's agent tidies the inbox with its own tool, not through a call of the client's.
      // The row is published all the same: the inbox says when it moved.
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "I have seen it.",
      });
      const reply = await world.settled(
        conversation.id,
        expectPresent(replies[0]).id,
        "done",
      );
      expect(reply.text).toBe("Marked 1 inbox row read.");
      await until(
        () => row(made.id)?.unread === false,
        "the row to read as read",
      );
    } finally {
      await world.stop();
    }
  }, 30_000);
});

/* ---------------------------------------------------------------- a task's question to the user */

/** The questions the client holds from the inbox target, once it follows it. */
const inboxOf = (world: World): InteractionView[] =>
  section<InteractionView[]>(world.client, "inbox", "list") ?? [];

/** The one question waiting, as the inbox hands it to a client. */
function pendingIn(world: World): InteractionView {
  const waiting = inboxOf(world).filter((one) => one.status === "pending");
  expect(waiting).toHaveLength(1);
  return expectPresent(waiting[0]);
}

/** The questions of a task as the table keeps them, oldest first. */
const questionsOf = (world: World, taskId: string) =>
  world.host.store.readAll(
    rowOf({
      id: sqlText,
      run_id: sqlNullableText,
      session_id: sqlNullableText,
      status: sqlText,
      answer: sqlNullableText,
      prompt: sqlText,
    }),
    "SELECT id, run_id, session_id, status, answer, prompt FROM task_question WHERE task_id = ? ORDER BY created_at, rowid",
    taskId,
  );

/** What a question puts on a task's timeline, in the executor's name. */
function askedOn(
  prompt: string,
  context?: string,
  options: readonly string[] = [],
  multi = false,
): string {
  return [
    `Question for the user: ${prompt}`,
    ...(context === undefined ? [] : [`Why: ${context}`]),
    ...(options.length === 0
      ? []
      : [
          `Options: ${options.join(" / ")}${
            multi ? " (you may pick more than one)" : ""
          }`,
        ]),
    "",
    "The task waits for the answer, and it goes on once the user gives one.",
  ].join("\n");
}

/** Asks the user one question, as an executor does. */
const asks =
  (question: string, more: Record<string, unknown> = {}): Act =>
  async (turn, tools) => {
    const said = await served(tools).call("ask_user", {
      question,
      ...more,
    });
    turn.say(said.text);
  };

/** Wait until the task has this many runs and the newest is in a status, and give it. */
async function runsAre(
  world: World,
  id: string,
  count: number,
  status: string,
): Promise<TaskRunView> {
  await until(
    () =>
      runsOf(world, id).length === count && runOf(world, id)?.status === status,
    `run ${count} of task ${id} to be ${status} (there are ${runsOf(world, id).length}, the last reads ${runOf(world, id)?.status ?? "nothing"})`,
  );
  return expectPresent(runOf(world, id));
}

/** Answer a question as the user does, from the inbox. */
const answer = (
  world: World,
  id: string,
  response: InboxResponse,
): Promise<InboxResults["answer"]> =>
  world.call<InboxResults["answer"]>("inbox", "answer", { id, response });

describe("a task's question to the user", () => {
  it("keeps two paused questions from the same source chat tied to their own tasks", async () => {
    const ada = model(asks("First choice?"), asks("Second choice?"));
    const { world, task, conversation } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      await world.follow("inbox");
      const first = await task({ title: "First" });
      await page(world, first.id);
      await runIs(world, first.id, "completed");
      const second = await task({ title: "Second" });
      await page(world, second.id);
      await runIs(world, second.id, "completed");
      const waiting = inboxOf(world).filter(
        (item) => item.status === "pending",
      );
      expect(waiting).toHaveLength(2);
      for (const [id, prompt] of [
        [first.id, "First choice?"],
        [second.id, "Second choice?"],
      ]) {
        expect(waiting.find((item) => item.taskId === id)).toMatchObject({
          prompt,
          conversationId: conversation.id,
          replyId: null,
        });
      }
    } finally {
      await world.stop();
    }
  });

  it("answers a native question from the shared inbox without ending the task run", async () => {
    let ask: ReturnType<typeof hostQuestions>["ask"];
    let heard: UserQuestionAnswer | undefined;
    let host: string | undefined;
    const ada = model(async (turn, tools) => {
      host = turn.options.userQuestions;
      heard = await ask(SHIP);
      await finishes("Shipped.")(turn, tools);
    });
    const base = claude(ada.turn);
    const { userQuestions: _questions, ...refused } =
      base.refusedSessionOptions ?? {};
    const runtime: Runtime = {
      ...base,
      refusedSessionOptions: refused,
      session: async (installation, options, context) => {
        const wrapped = hostQuestions(
          await base.session(installation, options, context),
        );
        ask = wrapped.ask;
        return wrapped.session;
      },
    };
    const { world, task } = await yard({ runtimes: [runtime], plain: true });
    try {
      await world.follow("inbox");
      const made = await task({ title: "Greet" });
      const taskPage = await page(world, made.id);
      const chat = expectPresent(taskPage.executionConversationId);
      await world.follow(`conversations.${chat}`);
      await until(
        () =>
          world
            .timeline(chat)
            .some((row) => row.status === "waiting_for_input"),
        "native question",
      );
      const pending = pendingIn(world);
      expect(pending.conversationId).toBe(chat);
      expect(pending.taskId).toBe(made.id);
      expect(pending.ask?.requestId).toBe(pending.questionId);
      expect(pending.ask?.questions[0]?.question).toBe("Ship it?");
      expect(host).toBe("host");
      expect(expectPresent(ada.told[0]).disallowed).toBeUndefined();
      expect(expectPresent(ada.told[0]).input).toContain(
        "built-in question tool",
      );
      expect(questionsOf(world, made.id)).toEqual([]);
      // A second client can see the same request while the runtime is accepting the first reply.
      const sessions = world.host.product.sessions;
      const deliver = sessions.answerQuestion.bind(sessions);
      let release = (): void => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const sent = vi
        .spyOn(sessions, "answerQuestion")
        .mockImplementationOnce(async (...args) => {
          await gate;
          return deliver(...args);
        });
      const peer = connect(`${world.host.url.replace("http://", "ws://")}/ws`);
      const first = answer(world, pending.id, {
        kind: "selection",
        selections: ["Yes"],
      });
      try {
        await until(
          () => sent.mock.calls.length === 1,
          "runtime receiving answer",
        );
        await peer.greeted;
        const duplicate = await peer.call<ConversationResults["answerAsk"]>(
          "conversations",
          "answerAsk",
          {
            conversationId: chat,
            messageId: pending.replyId,
            requestId: pending.questionId,
            answer: { kind: "declined" },
          },
        );
        expect(duplicate.answered).toBe(false);
        expect(sent).toHaveBeenCalledTimes(1);
      } finally {
        release();
        peer.close();
        sent.mockRestore();
      }
      expect((await first).answered).toBe(true);
      await runsAre(world, made.id, 1, "completed");
      expect(heard).toEqual({
        kind: "answered",
        answers: { "Ship it?": { selected: ["Yes"] } },
      });
      expect(ada.told).toHaveLength(1);
      expect(
        inboxOf(world).filter((item) => item.status === "pending"),
      ).toHaveLength(0);
    } finally {
      await world.stop();
    }
  });

  it("puts it on the task and in the inbox, ends the run, and the task waits for the answer", async () => {
    const ada = model(
      asks("Which name should the file have?", {
        context: "The task names hello.txt, and the project has one already.",
        options: ["hello.txt", "greeting.txt"],
      }),
    );
    const { world, agent, conversation, task } = await yard({
      runtimes: [claude(ada.turn)],
    });
    try {
      await world.follow("inbox");
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const run = await runIs(world, made.id, "completed");
      // The run is over, and it ended as one that asked: not failed, and not reminded.
      expect(run.error).toBe(null);
      expect(ada.told).toHaveLength(1);
      expect(await taskIs(world, made.id, "blocked")).toMatchObject({
        runStatus: "completed",
      });
      const log = logOf(world, made.id);
      expect(log.map((entry) => entry.kind)).toEqual([
        "created",
        "run_queued",
        "status",
        "run_started",
        "comment",
        "status",
        "run_completed",
      ]);
      expect(log[4]).toMatchObject({
        body: askedOn(
          "Which name should the file have?",
          "The task names hello.txt, and the project has one already.",
          ["hello.txt", "greeting.txt"],
        ),
        actor: { kind: "agent", agentId: agent.id },
      });
      expect(log[5]).toMatchObject({
        data: { from: "in_progress", to: "blocked" },
        actor: { kind: "agent", agentId: agent.id },
      });
      // The run's end says why "completed" stands next to "blocked" (`runner.ts`).
      expect(log[6]).toMatchObject({
        runId: run.id,
        body: "The run asked the user a question and ended.",
      });

      // The row, and the card a page draws from the inbox target.
      expect(questionsOf(world, made.id)).toEqual([
        {
          id: expect.any(String),
          run_id: run.id,
          session_id: run.sessionId,
          status: "pending",
          answer: null,
          prompt: "Which name should the file have?",
        },
      ]);
      expect(
        Number(
          world.host.store.value(
            "SELECT asked FROM task_run WHERE id = ?",
            run.id,
          ),
        ),
      ).toBe(1);
      expect(pendingIn(world)).toMatchObject({
        sessionId: run.sessionId,
        taskId: made.id,
        questionId: expect.any(String),
        agentId: agent.id,
        conversationId: conversation.id,
        replyId: null,
        prompt: "Which name should the file have?",
        context: "The task names hello.txt, and the project has one already.",
        options: ["hello.txt", "greeting.txt"],
        multi: false,
        status: "pending",
        answer: null,
        revision: 1,
      });
      expect(expectPresent(inboxOf(world)[0]).id).toBe(pendingIn(world).id);
    } finally {
      await world.stop();
    }
  });

  it("goes on with the option the user picks, in the session that asked", async () => {
    const ada = model(
      asks("Which name should the file have?", {
        options: ["hello.txt", "greeting.txt"],
      }),
      finishes("Added greeting.txt."),
    );
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const first = await runIs(world, made.id, "completed");
      await world.follow("inbox");
      const card = pendingIn(world);

      const answered = await answer(world, card.id, {
        kind: "selection",
        selections: ["greeting.txt"],
      });
      expect(answered.answered).toBe(true);
      expect(answered.interaction).toMatchObject({
        status: "answered",
        answer: { kind: "selection", selections: ["greeting.txt"] },
        revision: 2,
      });
      // Answering it again changes nothing, and says so.
      expect(
        await answer(world, card.id, { kind: "freeform", text: "Later." }),
      ).toMatchObject({ answered: false });

      // The task is worked on again, in the session the question came from.
      const second = await runsAre(world, made.id, 2, "completed");
      expect(second).toMatchObject({
        agentId: null,
        continuesRunId: first.id,
        sessionId: first.sessionId,
        error: null,
      });
      expect(await taskIs(world, made.id, "in_review")).toMatchObject({
        runStatus: "completed",
      });
      // The answer is the user's comment on the task, and nothing waits any more.
      expect(logOf(world, made.id)).toContainEqual(
        expect.objectContaining({
          kind: "comment",
          body: "greeting.txt",
          actor: { kind: "user", agentId: null },
        }),
      );
      expect(inboxOf(world).filter((one) => one.status === "pending")).toEqual(
        [],
      );
      // The answer goes into the same session as a normal chat message.
      expect(ada.told).toHaveLength(2);
      expect(expectPresent(ada.told[1]).input).toBe(
        chatInput(made, "greeting.txt"),
      );
    } finally {
      await world.stop();
    }
  });

  it("takes a few words as the answer", async () => {
    const ada = model(
      asks("Which name should the file have?"),
      finishes("Added greeting.txt, as asked."),
    );
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const first = await runIs(world, made.id, "completed");
      await world.follow("inbox");
      const answered = await answer(world, pendingIn(world).id, {
        kind: "freeform",
        text: "Call it greeting.txt.",
      });
      expect(answered.interaction).toMatchObject({
        status: "answered",
        answer: { kind: "freeform", text: "Call it greeting.txt." },
      });
      const second = await runsAre(world, made.id, 2, "completed");
      expect(second).toMatchObject({
        continuesRunId: first.id,
        sessionId: first.sessionId,
      });
      expect(await taskIs(world, made.id, "in_review")).toMatchObject({
        runStatus: "completed",
      });
      expect(logOf(world, made.id)).toContainEqual(
        expect.objectContaining({
          kind: "comment",
          body: "Call it greeting.txt.",
          actor: { kind: "user", agentId: null },
        }),
      );
    } finally {
      await world.stop();
    }
  });

  it("resumes a parked task once when the user skips a question after the run ended", async () => {
    const ada = model(asks("Choose a name?"), finishes("Picked a name."));
    const { world, task } = await yard({
      runtimes: [claude(ada.turn)],
      plain: true,
    });
    try {
      await world.follow("inbox");
      const made = await task({ title: "Choose name" });
      await page(world, made.id);
      const first = await runIs(world, made.id, "completed");
      const { id } = pendingIn(world);
      await world.call("tasks", "update", { taskId: made.id, status: "later" });
      await taskIs(world, made.id, "later");
      const skipped = await answer(world, id, { kind: "none" });
      expect(skipped.answered).toBe(true);
      expect(world.host.product.tasks.board.detail(made.id)?.status).not.toBe(
        "later",
      );
      const duplicate = await answer(world, id, { kind: "none" });
      expect(duplicate.answered).toBe(false);
      expect(await runsAre(world, made.id, 2, "completed")).toMatchObject({
        sessionId: first.sessionId,
        continuesRunId: first.id,
      });
      expect(ada.told).toHaveLength(2);
      expect(ada.told[1]?.input).toContain("The user did not answer");
      await taskIs(world, made.id, "in_review");
    } finally {
      await world.stop();
    }
  });

  it("goes on alone when the user says they will not answer", async () => {
    const ada = model(
      asks("Which name should the file have?"),
      finishes("Went with hello.txt."),
    );
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const first = await runIs(world, made.id, "completed");
      await world.follow("inbox");
      const answered = await answer(world, pendingIn(world).id, {
        kind: "none",
      });
      expect(answered.answered).toBe(true);
      expect(answered.interaction).toMatchObject({
        status: "canceled",
        answer: { kind: "none" },
      });
      // The executor is told, on no timeline: the user wrote nothing there.
      const second = await runsAre(world, made.id, 2, "completed");
      expect(second).toMatchObject({
        continuesRunId: first.id,
        sessionId: first.sessionId,
      });
      expect(
        logOf(world, made.id).filter(
          (entry) => entry.kind === "comment" && entry.actor.kind === "user",
        ),
      ).toEqual([]);
      expect(expectPresent(ada.told[1]).input).toBe(
        `The user did not answer your question: "Which name should the file have?". Go on as you think best. If you cannot, call finish_task with status blocked.`,
      );
      expect(await taskIs(world, made.id, "in_review")).toMatchObject({
        runStatus: "completed",
      });
    } finally {
      await world.stop();
    }
  });

  it("gives the answer to the run that is still going, and refuses a question from a task with subtasks", async () => {
    const held = latch();
    let asked = 0;
    let under: ScriptedTurn | undefined;
    let again = { text: "", refused: false };
    const ada = model(async (turn, tools) => {
      under = turn;
      const said = await served(tools).call("ask_user", {
        question: "Which name should the file have?",
        options: ["hello.txt"],
      });
      expect(said.refused).toBe(false);
      asked += 1;
      await waitFor(turn, held.wait);
      again = await served(tools).call("ask_user", {
        question: "And the folder?",
      });
      await finishes("Done.")(turn, tools);
    });
    const { world, agent, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const run = await runIs(world, made.id, "running");
      await world.follow("inbox");
      await until(() => asked === 1, "the question to be asked");
      const card = pendingIn(world);

      // Answered while its turn is under way: the answer goes into that turn, and the run is a
      // run like any other again — the question is not what ends it.
      const answered = await answer(world, card.id, {
        kind: "selection",
        selections: ["hello.txt"],
      });
      expect(answered.answered).toBe(true);
      await until(
        () =>
          expectPresent(under).steered.some((words) =>
            words.includes("hello.txt"),
          ),
        "the answer to reach the run",
      );
      expect(await taskIs(world, made.id, "in_progress")).toMatchObject({
        runStatus: "running",
      });
      expect(
        Number(
          world.host.store.value(
            "SELECT asked FROM task_run WHERE id = ?",
            run.id,
          ),
        ),
      ).toBe(0);

      // A subtask under it: it does not run its own work any more, and cannot ask for it either.
      await world.call<TaskResults["create"]>("tasks", "create", {
        parent: made.id,
        tasks: [{ title: "A step", assignee: agent.id }],
      });
      held.open();
      await until(() => again.text !== "", "the second question to be refused");
      expect(again.refused).toBe(true);
      expect(again.text).toMatch(/#1 has subtasks/u);
      expect((await runIs(world, made.id, "completed")).error).toBe(null);
    } finally {
      held.open();
      await world.stop();
    }
  }, 30_000);

  it("refuses a question that is too long or offers too many options", async () => {
    const ada = model(async (turn, tools) => {
      const many = await served(tools).call("ask_user", {
        question: "Which?",
        options: Array.from({ length: 200 }, (_, index) => `option ${index}`),
      });
      expect(many.refused).toBe(true);
      expect(many.text).toMatch(/at most 12 options/u);
      const long = await served(tools).call("ask_user", {
        question: "q".repeat(4001),
      });
      expect(long.refused).toBe(true);
      expect(long.text).toMatch(/at most 4000 characters/u);
      const said = await served(tools).call("finish_task", {
        summary: "Did not ask.",
      });
      turn.say(said.text);
    });
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      await runIs(world, made.id, "completed");
      expect(questionsOf(world, made.id)).toEqual([]);
    } finally {
      await world.stop();
    }
  });

  it("asks once a run, and again once the first question is answered", async () => {
    let second = { text: "", refused: false };
    const ada = model(async (turn, tools) => {
      const first = await served(tools).call("ask_user", {
        question: "Which name should the file have?",
      });
      expect(first.refused).toBe(false);
      second = await served(tools).call("ask_user", {
        question: "And another?",
      });
      turn.say(second.text);
    }, asks("And the folder?"));
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      await runIs(world, made.id, "completed");
      // The second question of one turn is refused: the first is still waiting.
      expect(second.refused).toBe(true);
      expect(second.text).toMatch(/this run has already asked the user/u);
      expect(questionsOf(world, made.id)).toHaveLength(1);

      // Answered, it may ask again: the run it wakes asks a new question and waits for that.
      await world.follow("inbox");
      await answer(world, pendingIn(world).id, {
        kind: "freeform",
        text: "hello.txt",
      });
      await runsAre(world, made.id, 2, "completed");
      expect(questionsOf(world, made.id).map((one) => one.status)).toEqual([
        "answered",
        "pending",
      ]);
      expect(await taskIs(world, made.id, "blocked")).toMatchObject({
        runStatus: "completed",
      });
    } finally {
      await world.stop();
    }
  });

  it("cancels the question it left behind when it asks another", async () => {
    const ada = model(asks("Which name?"), asks("Which folder?"));
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      await runIs(world, made.id, "completed");
      // A rerun asks again: one question waits per task, so the one it left is over.
      const rerun = await world.call<TaskResults["rerun"]>("tasks", "rerun", {
        taskId: made.id,
      });
      expect(rerun.run.continuesRunId).toBe(null);
      await runsAre(world, made.id, 2, "completed");
      expect(questionsOf(world, made.id).map((one) => one.status)).toEqual([
        "canceled",
        "pending",
      ]);
      await world.follow("inbox");
      expect(
        inboxOf(world).filter((one) => one.status === "pending"),
      ).toHaveLength(1);
      expect(pendingIn(world).prompt).toBe("Which folder?");
    } finally {
      await world.stop();
    }
  });

  it("takes its question away when the task is done, cancelled, archived or deleted", async () => {
    const ada = model(asks("Which name?"));
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const works = [
        {
          title: "Done",
          end: (id: string) =>
            world.call("tasks", "update", { taskId: id, status: "done" }),
        },
        {
          title: "Cancelled",
          end: (id: string) =>
            world.call("tasks", "update", { taskId: id, status: "cancelled" }),
        },
        {
          title: "Archived",
          end: (id: string) => world.call("tasks", "archive", { taskId: id }),
        },
        {
          title: "Deleted",
          end: (id: string) => world.call("tasks", "delete", { taskId: id }),
        },
      ];
      const made: { id: string; title: string }[] = [];
      for (const work of works) {
        const one = await task({ title: work.title });
        await page(world, one.id);
        await runIs(world, one.id, "completed");
        expect(questionsOf(world, one.id)[0]).toMatchObject({
          status: "pending",
        });
        made.push(one);
      }
      await world.follow("inbox");
      expect(
        inboxOf(world).filter((one) => one.status === "pending"),
      ).toHaveLength(4);

      for (const [at, work] of works.entries()) {
        await work.end(expectPresent(made[at]).id);
      }
      // The task says it is not being worked on any more, and the question goes with it.
      expect(
        questionsOf(world, expectPresent(made[0]).id).map((one) => one.status),
      ).toEqual(["canceled"]);
      expect(
        questionsOf(world, expectPresent(made[1]).id).map((one) => one.status),
      ).toEqual(["canceled"]);
      expect(
        questionsOf(world, expectPresent(made[2]).id).map((one) => one.status),
      ).toEqual(["canceled"]);
      // A deleted task takes its questions with it (the row cascades).
      expect(questionsOf(world, expectPresent(made[3]).id)).toEqual([]);
      await until(
        () =>
          inboxOf(world).filter((one) => one.status === "pending").length === 0,
        "the inbox to be empty of questions",
      );
    } finally {
      await world.stop();
    }
  }, 30_000);

  it("takes a comment for the answer", async () => {
    const ada = model(
      asks("Which name should the file have?"),
      finishes("Went with greeting.txt."),
    );
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const first = await runIs(world, made.id, "completed");
      await world.follow("inbox");
      expect(pendingIn(world)).toMatchObject({ status: "pending" });

      // The user answers in the comment box instead of on the card: the card is over, and the
      // comment wakes the executor as any comment does.
      await world.sendTask(made.id, { text: "Use greeting.txt." });
      expect(questionsOf(world, made.id).map((one) => one.status)).toEqual([
        "canceled",
      ]);
      const second = await runsAre(world, made.id, 2, "completed");
      expect(second).toMatchObject({
        continuesRunId: first.id,
        sessionId: first.sessionId,
      });
      expect(expectPresent(ada.told[1]).input).toBe(
        chatInput(made, "Use greeting.txt."),
      );
      expect(await taskIs(world, made.id, "in_review")).toMatchObject({
        runStatus: "completed",
      });
    } finally {
      await world.stop();
    }
  });

  it("cancels the question when the run finishes the task after asking it", async () => {
    const ada = model(async (turn, tools) => {
      const said = await served(tools).call("ask_user", {
        question: "Which name should the file have?",
      });
      expect(said.refused).toBe(false);
      await finishes("Went on with hello.txt.")(turn, tools);
    });
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const run = await runIs(world, made.id, "completed");
      expect(run.error).toBe(null);
      // One run, and the task is in review: nothing waits for the user.
      expect(runsOf(world, made.id)).toHaveLength(1);
      expect(await taskIs(world, made.id, "in_review")).toMatchObject({
        runStatus: "completed",
      });
      expect(questionsOf(world, made.id).map((one) => one.status)).toEqual([
        "canceled",
      ]);
      await world.follow("inbox");
      expect(inboxOf(world).filter((one) => one.status === "pending")).toEqual(
        [],
      );
      // The end of the run says it reported, not that it asked: `finish_task` had it.
      expect(logOf(world, made.id).at(-1)).toMatchObject({
        kind: "run_completed",
        runId: run.id,
        body: null,
      });
    } finally {
      await world.stop();
    }
  });

  it("keeps the question across a restart, and its answer wakes the session that asked", async () => {
    const ada = model(asks("Which name?"), finishes("Went with hello.txt."));
    const runtimes = [claude(ada.turn)];
    const before = await yard({ runtimes });
    const end = endOf(before.world);
    try {
      const made = await before.task({
        title: "Greet",
        description: "Say hello.",
      });
      await page(before.world, made.id);
      const run = await runIs(before.world, made.id, "completed");
      await end();

      const after = await yard({
        runtimes,
        dataDir: before.world.dataDir,
        name: "Bob",
      });
      try {
        await page(after.world, made.id);
        await after.world.follow("inbox");
        const card = pendingIn(after.world);
        expect(card).toMatchObject({
          status: "pending",
          prompt: "Which name?",
          sessionId: run.sessionId,
        });
        expect(await taskIs(after.world, made.id, "blocked")).toMatchObject({
          runStatus: "completed",
        });
        // The run that asked ended as one that asked, not as the restart's failure.
        expect(runsOf(after.world, made.id)[0]).toMatchObject({
          status: "completed",
          error: null,
        });
        await answer(after.world, card.id, {
          kind: "freeform",
          text: "hello.txt",
        });
        const second = await runsAre(after.world, made.id, 2, "completed");
        expect(second).toMatchObject({
          continuesRunId: run.id,
          sessionId: run.sessionId,
        });
        expect(await taskIs(after.world, made.id, "in_review")).toMatchObject({
          runStatus: "completed",
        });
      } finally {
        await after.world.stop();
      }
    } finally {
      await end(true);
    }
  }, 30_000);

  it("opens a claude session without Claude Code's own question tool", async () => {
    const ada = model(finishes("Done."));
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      await runIs(world, made.id, "completed");
      expect(expectPresent(ada.told[0]).disallowed).toEqual([
        "AskUserQuestion",
      ]);
      // A runtime that says it cannot filter its tools is given none of this.
      expect(disallowedToolsFor("claude", {})).toEqual(["AskUserQuestion"]);
      expect(
        disallowedToolsFor("claude", { disallowedTools: "no filter" }),
      ).toBeUndefined();
      expect(disallowedToolsFor("codex", {})).toBeUndefined();
    } finally {
      await world.stop();
    }
  });

  it("takes away the questions that are over a month later, and none that waits", async () => {
    let clock = 1_700_000_000_000;
    const ada = model(asks("Which name?"));
    const { world, task } = await yard({
      runtimes: [claude(ada.turn)],
      now: () => clock,
    });
    try {
      const answered = await task({ title: "Answered" });
      await page(world, answered.id);
      await runIs(world, answered.id, "completed");
      await world.follow("inbox");
      await answer(
        world,
        expectPresent(inboxOf(world).find((one) => one.status === "pending"))
          .id,
        {
          kind: "freeform",
          text: "hello.txt",
        },
      );
      // This executor asks again on the next turn. The first answer precedes
      // the new question, even if the injected question clock has not moved.
      await runsAre(world, answered.id, 2, "completed");
      const followUp = pendingIn(world);
      expect(followUp.taskId).toBe(answered.id);
      const waiting = await task({ title: "Waiting" });
      await page(world, waiting.id);
      await runIs(world, waiting.id, "completed");

      // A month and a day later, with archiving off: the tidy runs all the same.
      clock += 31 * 24 * 60 * 60 * 1000;
      const settings = await world.call<TaskResults["setSettings"]>(
        "tasks",
        "setSettings",
        { archiveAfterDays: null },
      );
      expect(settings.settings.archiveAfterDays).toBe(null);
      expect(questionsOf(world, answered.id)).toEqual([
        expect.objectContaining({ id: followUp.id, status: "pending" }),
      ]);
      expect(questionsOf(world, waiting.id)).toEqual([
        expect.objectContaining({ status: "pending" }),
      ]);
    } finally {
      await world.stop();
    }
  });

  it("refuses a mention without answering the pending question", async () => {
    const ada = model(
      asks("Which name should the file have?"),
      finishes("Went with greeting.txt."),
    );
    const grace = model(async (turn, tools) => {
      turn.say(
        (await served(tools).call("comment_task", { body: "As you like." }))
          .text,
      );
    });
    const { world, agent, others, task } = await yard({
      runtimes: [claude(ada.turn), codex(grace.turn)],
      others: [{ name: "Grace", runtime: "codex" }],
    });
    try {
      const mention = expectPresent(others[0]);
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const first = await runIs(world, made.id, "completed");
      await world.follow("inbox");
      const card = pendingIn(world);

      await expect(
        world.sendTask(made.id, {
          text: "Grace, anything to add?",
          mentions: [mention.id],
        }),
      ).rejects.toMatchObject({ problem: { code: "task_executor_only" } });
      expect(grace.told).toHaveLength(0);
      expect(pendingIn(world).id).toBe(card.id);
      expect(ada.told).toHaveLength(1);
      expect(await taskIs(world, made.id, "blocked")).toMatchObject({
        runStatus: "completed",
      });

      // One that names the executor, alone or among others, is the answer as any comment is.
      await world.sendTask(made.id, {
        text: "Use greeting.txt.",
        mentions: [agent.id],
      });
      expect(questionsOf(world, made.id).map((one) => one.status)).toEqual([
        "canceled",
      ]);
      const woken = await runsAre(world, made.id, 2, "completed");
      expect(woken).toMatchObject({
        agentId: null,
        continuesRunId: first.id,
        sessionId: first.sessionId,
      });
      expect(expectPresent(ada.told[1]).input).toContain("Use greeting.txt.");
    } finally {
      await world.stop();
    }
  }, 30_000);

  it("keeps the question waiting when the comment is a note, which is handed to nobody", async () => {
    const ada = model(asks("Which name should the file have?"));
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      await runIs(world, made.id, "completed");
      await world.follow("inbox");
      const card = pendingIn(world);

      // A note (`record`) is kept on the timeline and handed to nobody, the executor included
      // (`runner.ts`, `deliver`): it is no answer, so the card stays and the task keeps waiting.
      await world.host.product.tasks.board.postMessage(
        made.id,
        "Just a note.",
        { kind: "user", agentId: null },
        { delivery: "record" },
      );
      await until(
        () =>
          logOf(world, made.id).some(
            (entry) =>
              entry.kind === "comment" && entry.body === "Just a note.",
          ),
        "the note to be on the timeline",
      );
      expect(questionsOf(world, made.id).map((one) => one.status)).toEqual([
        "pending",
      ]);
      expect(pendingIn(world).id).toBe(card.id);
      expect(ada.told).toHaveLength(1);
    } finally {
      await world.stop();
    }
  }, 30_000);

  it("keeps the reply after an inline answer without prompting again", async () => {
    const held = latch();
    let asked = false;
    let under: ScriptedTurn | undefined;
    const ada = model(async (turn, tools) => {
      under = turn;
      const said = await served(tools).call("ask_user", {
        question: "Which name should the file have?",
      });
      expect(said.refused).toBe(false);
      asked = true;
      // It goes on a moment, so the user's comment reaches it in its turn.
      await waitFor(turn, held.wait);
      // It read the comment and stopped, without reporting.
      turn.say("Noted.");
    });
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      await runIs(world, made.id, "running");
      await until(() => asked, "the question to be asked");
      await world.sendTask(made.id, { text: "Use greeting.txt." });
      await until(
        () =>
          expectPresent(under).steered.some((words) =>
            words.includes("Use greeting.txt."),
          ),
        "the comment to reach the run",
      );
      held.open();
      const run = await runIs(world, made.id, "completed");
      expect(run.nudged).toBe(false);
      expect(ada.told).toHaveLength(1);
      expect(questionsOf(world, made.id).map((one) => one.status)).toEqual([
        "canceled",
      ]);
      expect(logOf(world, made.id)).not.toContainEqual(
        expect.objectContaining({ kind: "run_nudged", runId: run.id }),
      );
      expect(await taskIs(world, made.id, "blocked")).toMatchObject({
        runStatus: "completed",
      });
    } finally {
      held.open();
      await world.stop();
    }
  }, 30_000);

  it("puts the task back in progress when the user will not answer a run that is still going", async () => {
    const held = latch();
    let asked = false;
    const ada = model(async (turn, tools) => {
      const said = await served(tools).call("ask_user", {
        question: "Which name should the file have?",
        options: ["hello.txt"],
      });
      expect(said.refused).toBe(false);
      asked = true;
      await waitFor(turn, held.wait);
      await finishes("Went with hello.txt.")(turn, tools);
    });
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      await runIs(world, made.id, "running");
      await world.follow("inbox");
      await until(() => asked, "the question to be asked");
      const answered = await answer(world, pendingIn(world).id, {
        kind: "none",
      });
      expect(answered.answered).toBe(true);
      // The executor is told in its turn, and goes on there: the task is worked on again, as it
      // is when the user answers.
      expect(await taskIs(world, made.id, "in_progress")).toMatchObject({
        runStatus: "running",
      });
      held.open();
      await runIs(world, made.id, "completed");
      expect(await taskIs(world, made.id, "in_review")).toMatchObject({
        runStatus: "completed",
      });
    } finally {
      held.open();
      await world.stop();
    }
  }, 30_000);

  it("leaves the question waiting while finish_task is refused, and takes it only once the report is in", async () => {
    let finish = { text: "", refused: false };
    let link = { text: "", refused: false };
    const ada = model(async (turn, tools) => {
      const asked = await served(tools).call("ask_user", {
        question: "Which name should the file have?",
      });
      expect(asked.refused).toBe(false);
      link = await served(tools).call("link_pull_request", {
        url: "https://github.com/example/greet/pull/42",
      });
      finish = await served(tools).call("finish_task", { summary: "   " });
      turn.say(finish.text);
    });
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      const run = await runIs(world, made.id, "completed");
      await world.follow("inbox");
      // The report was refused, so the task is not finished: the question is still what stands.
      expect(finish.refused).toBe(true);
      expect(finish.text).toMatch(/finish_task needs a summary/u);
      expect(link.refused).toBe(true);
      expect(heldTask(world, made.id)?.pullRequestLinks ?? []).toEqual([]);
      expect(questionsOf(world, made.id).map((one) => one.status)).toEqual([
        "pending",
      ]);
      expect(pendingIn(world).id).toBe(
        expectPresent(questionsOf(world, made.id)[0]).id,
      );
      expect(logOf(world, made.id).at(-1)).toMatchObject({
        kind: "run_completed",
        runId: run.id,
        body: "The run asked the user a question and ended.",
      });
    } finally {
      await world.stop();
    }
  }, 30_000);

  it("refuses an answer that picks what was not offered, or several where one was allowed", async () => {
    const ada = model(
      asks("Which name should the file have?", {
        options: ["hello.txt", "greeting.txt"],
      }),
    );
    const { world, task } = await yard({ runtimes: [claude(ada.turn)] });
    try {
      const made = await task({ title: "Greet", description: "Say hello." });
      await page(world, made.id);
      await runIs(world, made.id, "completed");
      await world.follow("inbox");
      const card = pendingIn(world);
      expect(card.multi).toBe(false);
      // Nothing of the user's is written on the timeline for them.
      await expect(
        answer(world, card.id, {
          kind: "selection",
          selections: ["farewell.txt"],
        }),
      ).rejects.toMatchObject({ code: "server" });
      await expect(
        answer(world, card.id, {
          kind: "selection",
          selections: ["hello.txt", "greeting.txt"],
        }),
      ).rejects.toMatchObject({ code: "server" });
      expect(
        logOf(world, made.id).filter(
          (entry) => entry.kind === "comment" && entry.actor.kind === "user",
        ),
      ).toEqual([]);
      expect(pendingIn(world).id).toBe(card.id);
      expect(
        (
          await answer(world, card.id, {
            kind: "selection",
            selections: ["greeting.txt"],
          })
        ).answered,
      ).toBe(true);
    } finally {
      await world.stop();
    }
  }, 30_000);
});

it("keeps a replacement branch when the checkout has changed since the last run", async () => {
  const { world, repo, project, task } = await yard({
    runtimes: [claude(model(finishes("Done.")).turn)],
  });
  try {
    const made = await task({ title: "Rename" });
    await page(world, made.id);
    const taskRun = await runIs(world, made.id, "completed");
    const cwd = expectPresent(taskRun.workspace);
    const original = git(cwd, "branch", "--show-current");
    git(cwd, "branch", "-m", "my-work");
    git(repo, "branch", original);
    expect(
      await world.call("workspaces", "remove", {
        keys: [`task:${made.id}:${project.primaryDirectoryId}`],
        deleteBranches: true,
      }),
    ).toMatchObject({ rows: [{ outcome: "removed" }] });
    expect(git(repo, "branch", "--list", original)).toBe(original);
    // The user renamed the branch and cleaned up without running the task again.
    // Reopening should find that branch even when someone has reused its old name.
    expect(
      world.host.product.tasks.board.detail(made.id)?.workspace,
    ).toMatchObject({
      path: null,
      branch: "my-work",
    });
    await world.call("tasks", "rerun", { taskId: made.id });
    const path = workspacePath(await runIs(world, made.id, "completed", 1));
    expect(git(path, "branch", "--show-current")).toBe("my-work");
    // A late cleanup for the previous branch or path must leave the new checkout alone.
    const store = new TaskStore(world.host.store);
    assert(typeof project.primaryDirectoryId === "string");
    for (const previous of [
      { path, branch: original },
      { path: `${cwd}-old`, branch: "my-work" },
    ]) {
      expect(
        store.clearWorktree(made.id, project.primaryDirectoryId, previous),
      ).toBe(false);
    }
    expect(store.get(made.id)?.workspaces[0]).toMatchObject({
      path,
      branch: "my-work",
      allocatedBranch: original,
      branchChanged: true,
    });
  } finally {
    await world.stop();
  }
}, 30_000);

it.each(["renamed", "switched"])(
  "tracks a %s branch on rerun without taking ownership of it",
  async (change) => {
    const ada = model(finishes("Done."));
    const setup = await yard({
      runtimes: [claude(ada.turn)],
    });
    const { world, repo, project, agent } = setup;
    try {
      const first = await setup.task({
        title: "First",
        branchSlug: "add-login",
      });
      await page(world, first.id);
      const taskRun = await runIs(world, first.id, "completed");
      const cwd = expectPresent(taskRun.workspace);
      const {
        tasks: [follow],
      } = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        status: "backlog",
        tasks: [{ title: "Follow", assignee: agent.id, base: "#1" }],
      });
      assert.isDefined(follow);
      expect(follow.workspace.base).toBe("yuki/add-login");
      const branch =
        change === "renamed"
          ? "renamed"
          : `yuki/task-1-${expectPresent(project.primaryDirectoryId)
              .replaceAll("-", "")
              .slice(0, 8)}`;
      if (change === "renamed") {
        git(cwd, "branch", "-m", branch);
      } else {
        git(cwd, "switch", "-q", "-c", branch);
      }
      await world.call("tasks", "rerun", { taskId: first.id });
      await until(() => runsOf(world, first.id).length === 2, "two runs");
      expect((await runIs(world, first.id, "completed")).workspace).toBe(cwd);
      expect(expectPresent(heldTask(world, first.id)).workspace.branch).toBe(
        branch,
      );
      // A saved #1 follows the actual branch even if the old one still exists.
      await page(world, follow.id);
      await world.call("tasks", "update", {
        taskId: follow.id,
        status: "todo",
      });
      await runIs(world, follow.id, "completed");
      expect(heldTask(world, follow.id)?.workspace).toMatchObject({
        base: branch,
        baseRef: branch,
      });
      expect(
        await world.call("workspaces", "remove", {
          keys: [`task:${first.id}:${project.primaryDirectoryId}`],
          deleteBranches: true,
        }),
      ).toMatchObject({ rows: [{ outcome: "removed" }] });
      expect(git(repo, "branch", "--list", branch)).toBe(branch);
    } finally {
      await world.stop();
    }
  },
  30_000,
);

it("stops before preparing the next directory and remembers the first worktree", async () => {
  const ada = model(finishes("Done."));
  const { world, web, api, task } = await pair({
    runtimes: [claude(ada.turn)],
  });
  const started = latch();
  const release = latch();
  const prepare = workspace.prepareWorktree;
  const spy = vi
    .spyOn(workspace, "prepareWorktree")
    .mockImplementationOnce(async (...args) => {
      started.open();
      await release.wait;
      return prepare(...args);
    });
  try {
    const made = await task({ title: "Both" });
    await page(world, made.id);
    await started.wait;
    await world.call("tasks", "interrupt", {
      taskId: made.id,
      runId: expectPresent(runOf(world, made.id)).id,
    });
    release.open();
    await runIs(world, made.id, "interrupted");
    expect(worktrees(web.path)).toHaveLength(2);
    expect(heldTask(world, made.id)?.workspace.branch).toBe(
      fallbackBranch(made),
    );
    expect(worktrees(api.path)).toHaveLength(1);
    expect(ada.told).toEqual([]);
  } finally {
    release.open();
    spy.mockRestore();
    await world.stop();
  }
}, 30_000);

describe("attached Bug Review", () => {
  const finding = {
    severity: "major",
    file: "a.ts",
    line: 2,
    title: "Empty input crashes",
    evidence: "Calling read([]) throws at items[0].name",
  };
  const review =
    (verdict: string, findings: unknown[]): Act =>
    async (turn, tools) => {
      const response = await served(tools).call("submit_bug_review", {
        verdict,
        summary: "checked",
        findings,
      });
      turn.say(response.text);
    };
  it.each(["clean", "needs_fix"])(
    "keeps one workspace and private MCP session through repair and %s",
    async (verdict) => {
      const names: string[][] = [];
      let nit = false;
      let reviewPrompt = "";
      const worker = model(
        finishes("first"),
        async (turn, tools) => {
          names.push(await served(tools).names());
          reviewPrompt = [turn.options.appendSystemPrompt, turn.input].join(
            "\n",
          );
          nit = (
            await served(tools).call("submit_bug_review", {
              verdict: "needs_fix",
              summary: "nit",
              findings: [{ ...finding, severity: "nit" }],
            })
          ).refused;
          writeFileSync(join(turn.options.cwd, "review-junk"), "oops");
          await review("needs_fix", [finding])(turn, tools);
        },
        async (turn, tools) => {
          if (existsSync(join(turn.options.cwd, "review-junk"))) {
            throw new Error("unrestored");
          }
          writeFileSync(join(turn.options.cwd, "repair"), "repaired");
          await finishes("second")(turn, tools);
        },
        review(verdict, verdict === "clean" ? [] : [finding]),
      );
      const { world, task, repo } = await yard({
        runtimes: [runtimeOf("claude", worker.turn)],
        others: [{ name: "Lin", runtime: "claude" }],
      });
      try {
        await world.call("conversations", "setSettings", { adhdMode: true });
        const made = await task({
          title: "repair",
          bugReview: { enabled: true, assignee: "Lin" },
        });
        const reviewTaskId = made.bugReview?.reviewTaskId ?? "";
        expect(reviewTaskId).not.toBe("");
        await page(world, made.id);
        await page(world, reviewTaskId);
        const done = await taskIs(world, made.id, "in_review");
        const reviewTask = heldTask(world, reviewTaskId);
        expect(done.bugReview).toMatchObject({
          phase: verdict === "clean" ? "passed" : "escalated",
          round: 2,
          fixedCount: verdict === "clean" ? 1 : 0,
          reviewTaskId,
          reviewTaskNumber: reviewTask?.number,
        });
        expect(reviewTask).toMatchObject({
          parentId: done.id,
          bugReviewTargetId: done.id,
          status: verdict === "clean" ? "done" : "in_review",
          workspace: {
            path: done.workspace.path,
            branch: done.workspace.branch,
          },
        });
        expect(reviewTask?.bugReviewTarget).toMatchObject({
          taskId: done.id,
          number: done.number,
          review: { phase: verdict === "clean" ? "passed" : "escalated" },
        });
        expect(done.bugReview?.conversationId).toBe(
          reviewTask?.executionConversationId,
        );
        expect(done.bugReview?.conversationId).not.toBe(
          done.executionConversationId,
        );
        expect(done.runs.map((r) => r.role)).toEqual(["executor", "executor"]);
        expect(reviewTask?.runs.map((r) => r.role)).toEqual([
          "bug_review",
          "bug_review",
        ]);
        expect(reviewTask?.runs[1]?.continuesRunId).toBe(
          reviewTask?.runs[0]?.id,
        );
        expect(reviewTask?.runs[1]?.sessionId).toBe(
          reviewTask?.runs[0]?.sessionId,
        );
        expect(worker.told[2]?.input).toContain(finding.evidence);
        expect(worker.told[3]?.input).toContain("+repaired");
        expect(worker.told[1]?.disallowed).toContain("Write");
        expect(names).toEqual([["submit_bug_review"]]);
        expect(reviewPrompt).not.toContain("i-have-adhd");
        expect(nit).toBe(true);
        expect(new Set(worker.told.map((w) => w.cwd)).size).toBe(1);
        expect(worktrees(repo)).toHaveLength(2);
        // Bug Review subtask shares the parent worktree without owning a task_workspace path.
        expect(
          world.host.store.value(
            "SELECT path FROM task_workspace WHERE task_id=?",
            reviewTaskId,
          ),
        ).toBeNull();
        // Workspace panel reads the parent checkout read-only and refuses mutations.
        await expect(
          world.call("taskWorkspace", "commit", {
            taskId: reviewTaskId,
            message: "blocked",
          }),
        ).rejects.toThrow(/read-only/iu);
        expect(done.bugReview?.warning).toContain("restored");
        expect(boardOf(world)).toHaveLength(2);
        // Accepting an escalated parent closes its review subtask while preserving the verdict.
        if (verdict === "needs_fix") {
          await world.call("tasks", "update", {
            taskId: made.id,
            status: "done",
          });
          await taskIs(world, reviewTaskId, "done");
          expect(heldTask(world, made.id)?.bugReview?.phase).toBe("escalated");
        }
      } finally {
        await world.stop();
      }
    },
  );
  it.each(["subdirectory", "other checkout"])(
    "checks the session directory against the snapshot before launch (%s)",
    async (location) => {
      const inside = location === "subdirectory";
      const worker = model(
        async (turn, tools) => {
          await finishes("submitted")(turn, tools);
          const nested = join(turn.options.cwd, "nested");
          mkdirSync(nested);
          world.host.store.run(
            "UPDATE task_run SET workspace=? WHERE role='executor'",
            inside ? nested : repo,
          );
        },
        review("clean", []),
      );
      const { world, task, repo } = await yard({
        runtimes: [runtimeOf("claude", worker.turn)],
      });
      try {
        const made = await task({
          title: "stale checkout",
          bugReview: { enabled: true, assignee: "Ada" },
        });
        const reviewTaskId = made.bugReview?.reviewTaskId ?? "";
        expect(reviewTaskId).not.toBe("");
        await page(world, made.id);
        await page(world, reviewTaskId);
        const done = await taskIs(world, made.id, "in_review");
        const reviewTask = heldTask(world, reviewTaskId);
        const root = expectPresent(done.workspace.path);
        expect(worker.told.map((t) => t.cwd)).toEqual(
          inside ? [root, join(root, "nested")] : [root],
        );
        expect(done.bugReview?.phase).toBe(inside ? "passed" : "escalated");
        expect(Boolean(reviewTask?.runs[0]?.sessionId)).toBe(inside);
      } finally {
        await world.stop();
      }
    },
  );
  it("escalates an expired review instead of wedging the task", async () => {
    const worker = model(finishes("submitted"), holds);
    const { world, task } = await yard({
      runtimes: [runtimeOf("claude", worker.turn)],
    });
    try {
      // Simulate an entry that spent eleven minutes offline, without changing the clock.
      world.host.store.run(`CREATE TEMP TRIGGER expired_review AFTER INSERT ON task_run
        WHEN NEW.role = 'bug_review' BEGIN
          UPDATE task_run SET created_at = NEW.created_at - 660000 WHERE id = NEW.id;
        END`);
      const made = await task({
        title: "expired",
        bugReview: { enabled: true, assignee: "Ada" },
      });
      await page(world, made.id);
      const done = await taskIs(world, made.id, "in_review");
      expect(done.bugReview).toMatchObject({
        phase: "escalated",
        warning: "Bug Review timed out.",
      });
      expect(
        world.host.store.value("SELECT snapshot_json FROM task_bug_review"),
      ).toBeNull();
    } finally {
      await world.stop();
    }
  });
  it.each(["reviewing", "cancelled"])(
    "restores a %s review before handing a restarted task to the user",
    async (phase) => {
      const worker = model(finishes("submitted"), async (turn, tools) => {
        writeFileSync(join(turn.options.cwd, "unwanted"), "x");
        await holds(turn, tools);
      });
      const runtimes = [runtimeOf("claude", worker.turn)];
      const before = await yard({ runtimes });
      try {
        const made = await before.task({
          title: "restart",
          bugReview: { enabled: true, assignee: "Ada" },
        });
        const junk = () => join(worker.told[1]?.cwd ?? "", "unwanted");
        await before.world.follow("inbox");
        await page(before.world, made.id);
        await until(
          () => worker.told.length === 2 && existsSync(junk()),
          "in review",
        );
        expect(
          inboxItems(before.world).filter((row) => row.taskId === made.id),
        ).toEqual([]);
        // Simulate losing the host after the skip request was persisted but
        // before the run could drain and release its pending submission.
        if (phase === "cancelled") {
          before.world.host.store.run(
            "UPDATE task_bug_review SET phase='cancelled' WHERE task_id=?",
            made.id,
          );
        }
        before.world.client.close();
        const after = await yard({
          runtimes,
          dataDir: before.world.dataDir,
          name: "Bob",
        });
        try {
          await page(after.world, made.id);
          const done = await taskIs(after.world, made.id, "in_review");
          expect(done.bugReview?.phase).toBe(
            phase === "cancelled" ? "cancelled" : "escalated",
          );
          expect(existsSync(junk())).toBe(false);
          expect(
            after.world.host.store.value(
              "SELECT snapshot_json FROM task_bug_review",
            ),
          ).toBeNull();
        } finally {
          await after.world.halt();
        }
      } finally {
        await before.world.halt();
        rmSync(before.world.dataDir, { recursive: true, force: true });
      }
    },
  );
  it.each(["steer", "skip", "cancel-subtask", "done", "cancelled", "archive"])(
    "drains and restores before %s",
    async (action) => {
      const worker = model(
        finishes("first"),
        async (turn, tools) => {
          writeFileSync(join(turn.options.cwd, "junk"), "x");
          await holds(turn, tools);
        },
        says("new work"),
      );
      const { world, task } = await yard({
        runtimes: [runtimeOf("claude", worker.turn)],
      });
      try {
        const made = await task({
          title: "preemption",
          bugReview: { enabled: true, assignee: "Ada" },
        });
        const reviewTaskId = made.bugReview?.reviewTaskId ?? "";
        expect(reviewTaskId).not.toBe("");
        await page(world, made.id);
        await page(world, reviewTaskId);
        await until(
          () =>
            worker.told.length === 2 &&
            existsSync(join(worker.told[1]?.cwd ?? "", "junk")),
          "review is writing",
        );
        expect(heldTask(world, made.id)?.status).toBe("in_progress");
        expect(heldTask(world, reviewTaskId)?.status).toBe("in_progress");
        if (action === "steer") {
          await world.send({
            conversationId: expectPresent(made.executionConversationId),
            text: "new instructions",
          });
        } else if (action === "skip") {
          await world.call("tasks", "skipBugReview", { taskId: made.id });
        } else if (action === "cancel-subtask") {
          await world.call("tasks", "update", {
            taskId: reviewTaskId,
            status: "cancelled",
          });
        } else if (action === "archive") {
          await world.call("tasks", "archive", {
            taskId: made.id,
            stopRuns: true,
          });
        } else {
          await world.call("tasks", "update", {
            taskId: made.id,
            status: action,
          });
        }
        await runIs(world, reviewTaskId, "interrupted", 0);
        expect(existsSync(join(worker.told[1]?.cwd ?? "", "junk"))).toBe(false);
        const current = heldTask(world, made.id);
        const reviewTask = heldTask(world, reviewTaskId);
        expect(current?.bugReview?.phase).toBe(
          action === "steer" ? "idle" : "cancelled",
        );
        if (action === "archive") {
          expect(current?.archivedAt).toBeTruthy();
          expect(reviewTask?.archivedAt).toBeTruthy();
        } else {
          expect(reviewTask?.status).toBe(
            action === "steer" ? "todo" : "cancelled",
          );
        }
        if (action === "steer") {
          await runIs(world, made.id, "completed", 1);
          expect(worker.told[2]?.input).toContain("new instructions");
        }
        if (action === "skip" || action === "cancel-subtask") {
          expect(current?.status).toBe("in_review");
        }
      } finally {
        await world.stop();
      }
    },
  );
  it("guards Bug Review subtask against direct messages, reparenting, and arbitrary status edits", async () => {
    const worker = model(finishes("done"), review("clean", []));
    const { world, task } = await yard({
      runtimes: [runtimeOf("claude", worker.turn)],
    });
    try {
      const made = await task({
        title: "guarded subtask",
        bugReview: { enabled: true, assignee: "Ada" },
      });
      const reviewTaskId = made.bugReview?.reviewTaskId ?? "";
      expect(reviewTaskId).not.toBe("");
      await page(world, made.id);
      await page(world, reviewTaskId);
      await taskIs(world, made.id, "in_review");
      const reviewTask = heldTask(world, reviewTaskId);
      await expect(
        world.call("conversations", "send", {
          conversationId: reviewTask?.executionConversationId ?? "",
          text: "hello",
        }),
      ).rejects.toThrow(/main task/iu);
      await expect(
        world.call("tasks", "setParent", {
          taskId: reviewTaskId,
          parent: null,
        }),
      ).rejects.toThrow(/parent/iu);
      await expect(
        world.call("tasks", "update", {
          taskId: reviewTaskId,
          status: "in_progress",
        }),
      ).rejects.toThrow(/automatically/iu);
    } finally {
      await world.stop();
    }
  });
  it("cancels parent cleanly during Bug Review without escalation and allows finished worktree cleanup", async () => {
    const gate = latch();
    const worker = model(finishes("done"));
    const reviewer = model(async (turn) => {
      await waitFor(turn, gate.wait);
      turn.say("still reviewing");
    });
    const { world, task, agent } = await yard({
      runtimes: [
        runtimeOf("claude", worker.turn),
        runtimeOf("codex", reviewer.turn),
      ],
    });
    try {
      const reviewerAgent = await world.call<AgentView>("agents", "create", {
        name: "RevCancel",
        runtime: "codex",
      });
      const made = await task({
        title: "cancel during review",
        bugReview: { enabled: true, agentId: reviewerAgent.id },
      });
      await page(world, made.id);
      const reviewTaskId = heldTask(world, made.id)?.bugReview?.reviewTaskId;
      expect(reviewTaskId).toBeTruthy();
      if (reviewTaskId === undefined || reviewTaskId === null) {
        return;
      }
      // Bug Review subtask must not make the parent look like a plan parent for worktree cleanup.
      expect(new TaskStore(world.host.store).hasChildren(made.id)).toBe(false);
      await page(world, reviewTaskId);
      await runIs(world, reviewTaskId, "running", 0);
      await world.call("tasks", "update", {
        taskId: made.id,
        status: "cancelled",
      });
      gate.open();
      await taskIs(world, made.id, "cancelled");
      await taskIs(world, reviewTaskId, "cancelled");
      await until(
        () => heldTask(world, made.id)?.bugReview?.phase === "cancelled",
        "review cancelled with parent",
      );
      expect(heldTask(world, made.id)?.bugReview?.warning).toBeNull();
      expect(agent.id).toBeTruthy();
    } finally {
      gate.open();
      await world.stop();
    }
  });
  it("archives Bug Review subtask alone during review as a clean skip without spurious error warning", async () => {
    const gate = latch();
    const worker = model(finishes("ready for review"));
    const reviewer = model(async (turn) => {
      await waitFor(turn, gate.wait);
      turn.say("still reviewing");
    });
    const { world, task } = await yard({
      runtimes: [
        runtimeOf("claude", worker.turn),
        runtimeOf("codex", reviewer.turn),
      ],
    });
    try {
      const reviewerAgent = await world.call<AgentView>("agents", "create", {
        name: "RevArchive",
        runtime: "codex",
      });
      const made = await task({
        title: "archive review subtask",
        bugReview: { enabled: true, agentId: reviewerAgent.id },
      });
      await page(world, made.id);
      const reviewTaskId = heldTask(world, made.id)?.bugReview?.reviewTaskId;
      expect(reviewTaskId).toBeTruthy();
      if (reviewTaskId === undefined || reviewTaskId === null) {
        return;
      }
      await page(world, reviewTaskId);
      await runIs(world, reviewTaskId, "running", 0);
      await world.call("tasks", "archive", {
        taskId: reviewTaskId,
        stopRuns: true,
      });
      gate.open();
      await taskIs(world, made.id, "in_review");
      await until(
        () => heldTask(world, made.id)?.bugReview?.phase === "cancelled",
        "review skipped on subtask archive",
      );
      expect(heldTask(world, made.id)?.bugReview?.warning).toBeNull();
    } finally {
      gate.open();
      await world.stop();
    }
  });
  it("reads legacy attached Bug Review rows without review_task_id across restart", async () => {
    const worker = model(finishes("legacy"));
    const runtimes = [runtimeOf("claude", worker.turn)];
    const before = await yard({ runtimes });
    try {
      const made = await before.task({ title: "legacy task" });
      await page(before.world, made.id);
      await taskIs(before.world, made.id, "in_review");
      // Seed a legacy pre-0080 attached Bug Review row (review_task_id = NULL).
      const agentId = before.agent.id;
      const projectId = made.projectId ?? "";
      expect(projectId).not.toBe("");
      const legacyChatId = "legacy-review-chat";
      const now = Date.now();
      before.world.host.store.run(
        `INSERT INTO conversation(id, name, kind, project_id, steward_id, bug_review_task_id, created_at, updated_at)
         VALUES(?, ?, 'group', ?, ?, ?, ?, ?)`,
        legacyChatId,
        `Bug Review #${made.number}`,
        projectId,
        agentId,
        made.id,
        now,
        now,
      );
      before.world.host.store.run(
        `INSERT INTO task_bug_review(task_id, review_task_id, spec_json, resolved_agent_id, conversation_id, phase, round, max_rounds, last_verdict, last_summary, last_findings_json, fixed_count, updated_at)
         VALUES(?, NULL, ?, ?, ?, 'passed', 1, 2, 'clean', 'Legacy clean review', '[]', 0, ?)`,
        made.id,
        JSON.stringify({ enabled: true }),
        agentId,
        legacyChatId,
        now,
      );
      before.world.client.close();
      const after = await yard({
        runtimes,
        dataDir: before.world.dataDir,
        name: "Bob",
      });
      try {
        await page(after.world, made.id);
        const reloaded = heldTask(after.world, made.id);
        expect(reloaded?.bugReview).toMatchObject({
          phase: "passed",
          summary: "Legacy clean review",
          conversationId: legacyChatId,
        });
        expect(reloaded?.bugReview?.reviewTaskId).toBeUndefined();
      } finally {
        await after.world.halt();
      }
    } finally {
      await before.world.halt();
      rmSync(before.world.dataDir, { recursive: true, force: true });
    }
  });
});

it("limits attached Bug Review to one selected sibling and never inherits it", async () => {
  const { world, task, agent, conversation } = await yard({
    runtimes: [runtimeOf("claude", model(holds).turn)],
  });
  try {
    const parent = await task({
      title: "parent",
      bugReview: { enabled: true, assignee: agent.id },
    });
    const child = (title: string, enabled: boolean) =>
      world.call<TaskResults["create"]>("tasks", "create", {
        conversationId: conversation.id,
        parent: parent.id,
        tasks: [
          {
            title,
            assignee: agent.id,
            ...(enabled
              ? { bugReview: { enabled: true, assignee: agent.id } }
              : {}),
          },
        ],
      });
    expect((await child("first", false)).tasks[0]?.bugReview).toBeUndefined();
    expect((await child("selected", true)).tasks[0]?.bugReview?.phase).toBe(
      "idle",
    );
    await expect(child("second", true)).rejects.toThrow(/one subtask/u);
  } finally {
    await world.stop();
  }
});

it("carries the draft Bug Review configuration into confirmation and escalates a missing verdict", async () => {
  const worker = model(
    async (turn, tools) => {
      const result = await served(tools).call("draft_task", {
        title: "Check",
        goal: "Test the logic",
        acceptance: "Works",
        assignee: "Ada",
        bug_review: { enabled: true, runtime: "claude", max_rounds: 1 },
      });
      turn.say(result.text);
    },
    finishes("submitted"),
    says("No tool call"),
  );
  const { world, conversation } = await yard({
    runtimes: [runtimeOf("claude", worker.turn)],
  });
  try {
    const conversationId = conversation.id;
    const { replies } = await world.send({
      conversationId,
      text: "Draft a task",
    });
    await world.settled(conversationId, expectPresent(replies[0]).id, "done");
    const draft = world
      .timeline(conversationId)
      .find((row) => row.kind === "task_draft");
    expect(draft?.data.bugReview).toMatchObject({
      enabled: true,
      runtime: "claude",
      maxRounds: 1,
    });
    const { task } = await world.call<TaskResults["confirmDraft"]>(
      "tasks",
      "confirmDraft",
      { conversationId, messageId: draft?.id },
    );
    await page(world, task.id);
    const done = await taskIs(world, task.id, "in_review");
    expect(done.bugReview).toMatchObject({
      phase: "escalated",
      round: 1,
      maxRounds: 1,
      warning: expect.stringContaining("without a verdict"),
    });
  } finally {
    await world.stop();
  }
});

it.each(["explicit", "default"])(
  "freezes a heterogeneous Bug Review tier (%s) when the draft is written",
  async (source) => {
    const worker = model(async (turn, tools) => {
      const result = await served(tools).call("draft_task", {
        title: "Routed review",
        goal: "Check",
        acceptance: "Works",
        assignee: "Ada",
        status: "backlog",
        bug_review: {
          enabled: true,
          ...(source === "explicit" ? { tier: "complex" } : {}),
        },
      });
      turn.say(result.text);
    });
    const { world, conversation } = await yard({
      runtimes: [
        runtimeOf("claude", worker.turn),
        runtimeOf("codex", worker.turn),
      ],
    });
    try {
      await world.call("tasks", "setSettings", {
        ...(source === "default"
          ? { defaultBugReviewer: { tier: "complex" } }
          : {}),
        dispatchTiers: {
          complex: [
            { runtime: "claude" },
            { runtime: "codex", model: "strong" },
          ],
        },
      });
      const conversationId = conversation.id;
      const { replies } = await world.send({
        conversationId,
        text: "Draft a task",
      });
      await world.settled(conversationId, expectPresent(replies[0]).id, "done");
      const draft = world
        .timeline(conversationId)
        .find((row) => row.kind === "task_draft");
      expect(draft?.data.bugReviewDispatch).toMatchObject({
        tier: "complex",
        runtime: "codex",
        model: "codex:strong",
      });
      const cleared = await world.call<TaskResults["setSettings"]>(
        "tasks",
        "setSettings",
        { dispatchTiers: {} },
      );
      expect(cleared.settings.defaultBugReviewer).toBeNull();
      const { task } = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        { conversationId, messageId: draft?.id },
      );
      expect(task.bugReview?.spec.tier).toBe("complex");
      expect(
        world.agents().find((a) => a.id === task.bugReview?.agentId),
      ).toMatchObject({
        runtime: "codex",
        model: "codex:strong",
      });
    } finally {
      await world.stop();
    }
  },
);

it("uses the saved Bug Review choice only on opt-in and preserves explicit assignments", async () => {
  const { world, task, agent } = await yard({
    runtimes: [runtimeOf("claude", model(holds).turn)],
  });
  try {
    const set = (defaultBugReviewer: unknown) =>
      world.call<TaskResults["setSettings"]>("tasks", "setSettings", {
        defaultBugReviewer,
      });
    const choice = { agentId: agent.id };
    expect((await set(choice)).settings.defaultBugReviewer).toEqual(choice);
    await expect(set({ tier: "complex" })).rejects.toThrow(/tier/u);
    await expect(set({ agentId: "missing" })).rejects.toThrow(/agent/u);
    await expect(set({ ...choice, tier: "simple" })).rejects.toThrow(
      /reviewer/u,
    );
    expect((await task({ title: "Routine" })).bugReview).toBeUndefined();
    const selected = await task({
      title: "Review",
      bugReview: { enabled: true },
    });
    expect(selected.bugReview?.agentId).toBe(agent.id);
    expect(selected.bugReview?.spec.assignee).toBe(agent.id);
    const override = await task({
      title: "Override",
      bugReview: { enabled: true, runtime: "claude" },
    });
    expect(override.bugReview?.spec.runtime).toBe("claude");
    expect(override.bugReview?.agentId).not.toBe(agent.id);
    const runtimeId = expectPresent(override.bugReview).agentId;
    await set({ agentId: runtimeId });
    expect(
      (await task({ title: "Preset", bugReview: { enabled: true } })).bugReview
        ?.agentId,
    ).toBe(runtimeId);
    expect((await set(null)).settings.defaultBugReviewer).toBeNull();
  } finally {
    await world.stop();
  }
});

it("keeps an automatic Bug Review draft stable after a preference change", async () => {
  const worker = model(async (turn, tools) => {
    const result = await served(tools).call("draft_task", {
      title: "Automatic review",
      goal: "Check the integration",
      acceptance: "Works",
      assignee: "Ada",
      status: "backlog",
      bug_review: { enabled: true },
    });
    turn.say(result.text);
  });
  const { world, conversation, agent } = await yard({
    runtimes: [runtimeOf("claude", worker.turn)],
  });
  try {
    const conversationId = conversation.id;
    const { replies } = await world.send({
      conversationId,
      text: "Draft a task",
    });
    await world.settled(conversationId, expectPresent(replies[0]).id, "done");
    const draft = world
      .timeline(conversationId)
      .find((row) => row.kind === "task_draft");
    expect(draft?.data.bugReview).toMatchObject({ enabled: true });
    await world.call("tasks", "setSettings", {
      defaultBugReviewer: { agentId: agent.id },
    });
    const { task } = await world.call<TaskResults["confirmDraft"]>(
      "tasks",
      "confirmDraft",
      {
        conversationId,
        messageId: draft?.id,
        edits: { bugReview: draft?.data.bugReview },
      },
    );
    expect(task.bugReview?.spec).toEqual(draft?.data.bugReview);
    expect(task.bugReview?.agentId).not.toBe(agent.id);
  } finally {
    await world.stop();
  }
});

describe("later status during execution", () => {
  it("keeps a task parked during startup silent through finish_task", async () => {
    const worker = model(finishes("Finished quietly."));
    const { world, task } = await yard({
      runtimes: [claude(worker.turn)],
      plain: true,
    });
    const gate = latch();
    const sessions = world.host.product.sessions;
    const probe = sessions.refusedOf.bind(sessions);
    const delayed = vi
      .spyOn(sessions, "refusedOf")
      .mockImplementationOnce(async (...args) => {
        await gate.wait;
        return probe(...args);
      });
    try {
      const made = await task({ title: "Park during startup" });
      await page(world, made.id);
      await runIs(world, made.id, "starting");
      await world.call("tasks", "update", { taskId: made.id, status: "later" });
      await taskIs(world, made.id, "later");
      gate.open();
      await runIs(world, made.id, "completed");
      expect(world.host.product.tasks.board.detail(made.id)?.status).toBe(
        "later",
      );
      expect(
        logOf(world, made.id).filter((entry) => entry.kind === "status"),
      ).toHaveLength(1);
    } finally {
      gate.open();
      delayed.mockRestore();
      await world.stop();
    }
  });

  it("does not interrupt an active run, stays later silently after finish_task, and resumes to in_progress only on user message", async () => {
    const finishGate = latch();
    let turns = 0;
    const worker = model(async (turn, tools) => {
      turns++;
      if (turns === 1) {
        turn.say("Working on first pass.");
        await waitFor(turn, finishGate.wait);
        const said = await served(tools).call("finish_task", {
          summary: "Finished quietly while parked.",
        });
        turn.say(said.text);
        return;
      }
      const said = await served(tools).call("finish_task", {
        summary: "Finished second pass after user message.",
      });
      turn.say(said.text);
    });
    const { world, task } = await yard({
      runtimes: [runtimeOf("claude", worker.turn)],
    });
    try {
      await world.follow("inbox");
      const created = await task({ title: "Quiet later run" });
      await page(world, created.id);
      await runsAre(world, created.id, 1, "running");

      // User moves the running task to later: run keeps going undisturbed.
      await world.call("tasks", "update", {
        taskId: created.id,
        status: "later",
      });
      expect(world.host.product.tasks.board.detail(created.id)?.status).toBe(
        "later",
      );
      expect(runOf(world, created.id)?.status).toBe("running");

      // Release the run so it calls finish_task while in later.
      finishGate.open();
      await runsAre(world, created.id, 1, "completed");

      // Status stays later, no inbox review/item is opened, summary is still recorded on the task chat.
      expect(world.host.product.tasks.board.detail(created.id)?.status).toBe(
        "later",
      );
      const reviews = section<readonly { taskId: string }[]>(
        world.client,
        "inbox",
        "reviews",
      );
      expect(reviews).toBeDefined();
      expect(expectPresent(reviews).some((r) => r.taskId === created.id)).toBe(
        false,
      );
      const items = section<readonly InboxItemView[]>(
        world.client,
        "inbox",
        "items",
      );
      expect(items).toBeDefined();
      expect(
        expectPresent(items).filter(
          (i) => i.taskId === created.id && !i.archived,
        ),
      ).toEqual([]);

      // User sends a follow-up message in the task chat: moves to in_progress and runs again.
      const execChatId = expectPresent(
        expectPresent(world.host.product.tasks.board.detail(created.id))
          .executionConversationId,
      );
      await world.follow(`conversations.${execChatId}`);
      await until(
        () =>
          world
            .timeline(execChatId)
            .some((row) => row.text.includes("Finished quietly while parked.")),
        "task report on execution chat",
      );
      await world.send({
        conversationId: execChatId,
        text: "Now add one more tweak",
      });
      await runsAre(world, created.id, 2, "completed");
      expect(world.host.product.tasks.board.detail(created.id)?.status).toBe(
        "in_review",
      );
      expect(turns).toBe(2);
    } finally {
      await world.stop();
    }
  });

  it("keeps later status when ask_user is called while parked, and moves to in_progress when answered", async () => {
    const askGate = latch();
    let turns = 0;
    const worker = model(async (turn, tools) => {
      turns++;
      if (turns === 1) {
        await waitFor(turn, askGate.wait);
        await asks("Pick A or B?", { options: ["A", "B"] })(turn, tools);
        return;
      }
      await finishes("Applied user choice.")(turn, tools);
    });
    const { world, task } = await yard({
      runtimes: [runtimeOf("claude", worker.turn)],
    });
    try {
      await world.follow("inbox");
      const created = await task({ title: "Ask while later" });
      await page(world, created.id);
      await runsAre(world, created.id, 1, "running");

      await world.call("tasks", "update", {
        taskId: created.id,
        status: "later",
      });
      askGate.open();
      await runsAre(world, created.id, 1, "completed");

      // Task stayed later (not moved to blocked) and inbox stays quiet.
      expect(world.host.product.tasks.board.detail(created.id)?.status).toBe(
        "later",
      );
      await until(
        () =>
          (
            section<readonly InteractionView[]>(
              world.client,
              "inbox",
              "list",
            ) ?? []
          ).some((q) => q.taskId === created.id && q.status === "pending"),
        "pending question on later task",
      );
      const pending = expectPresent(
        section<readonly InteractionView[]>(world.client, "inbox", "list"),
      ).find((q) => q.taskId === created.id && q.status === "pending");
      expect(pending).toBeDefined();
      expect(
        expectPresent(
          section<readonly InboxItemView[]>(world.client, "inbox", "items"),
        ).filter((i) => i.taskId === created.id && !i.archived),
      ).toEqual([]);

      // Answering as user moves it to in_progress and runs the next turn.
      await answer(world, expectPresent(pending).id, {
        kind: "selection",
        selections: ["A"],
      });
      await runsAre(world, created.id, 2, "completed");
      expect(world.host.product.tasks.board.detail(created.id)?.status).toBe(
        "in_review",
      );
    } finally {
      await world.stop();
    }
  });
});
