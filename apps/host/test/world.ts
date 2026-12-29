/*
 * A host under test: started on a scratch directory, with one real client on it (the client Wire
 * the clients hold, over a real WebSocket) and runtimes whose model is a script (oar's
 * `scriptedRuntime`: the same records and control semantics as a vendor's, with no binary and no
 * login). What a page reads from the host is what the tests read through this.
 */
import { expectPresent } from "../../../test/expect-present";
import {
  type ScriptedTurn,
  scriptedRuntime,
} from "./fixtures/oar-free-testing";
import type {
  AgentResults,
  AgentView,
  BoardTaskDetail,
  TaskArgs,
  ConversationArgs,
  ConversationResults,
  ConversationSections,
  ConversationSummary,
  MessageView,
  ProjectResults,
  ProjectView,
  SshHostView,
  TimelineSection,
  TranscriptSection,
  ViewCore,
  ViewMessageRow,
} from "@yuki/client-contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { connect, section, until, type Client } from "./client";
import { Projects } from "../src/projects";
import { startHost, type Host, type HostOptions } from "../src/host";

export type {
  InventoryResult,
  ScriptedTurn,
} from "./fixtures/oar-free-testing";
export { section, until } from "./client";
export type { Client } from "./client";
export type { MessageView } from "@yuki/client-contracts";

export type Turn = (turn: ScriptedTurn) => void | Promise<void>;
export type Registry = NonNullable<HostOptions["runtimes"]>;
export type Runtime = ReturnType<Registry["list"]>[number];
export type Session = Awaited<ReturnType<Runtime["session"]>>;
export type SessionOptions = Parameters<Runtime["session"]>[1];
export type RawEvent = ReturnType<Session["records"]>[number];
export type RawEventObserver = Parameters<Session["rawEvents"]>[0];
export type EventObserver = Parameters<Session["events"]>[0];
export type Event = Parameters<EventObserver>[0];
type OmitEnvelope<T> = T extends unknown
  ? Omit<
      T,
      "sessionId" | "agentPath" | "spanId" | "seq" | "receivedAt" | "elided"
    >
  : never;
export type EventBody = OmitEnvelope<Event>;
export type ControlOutcome = Awaited<ReturnType<Session["prompt"]>>;
export type PromptOptions = NonNullable<Parameters<Session["prompt"]>[1]>;
export type SessionEdge = ReturnType<Session["graph"]>["edges"][number];
export type ResumedSessionOptions = NonNullable<
  Runtime["resumedSessionOptions"]
>;
export type UsageReport = Extract<Event, { readonly kind: "usage" }>["usage"];
export type Send = ConversationArgs["send"];

/** A scripted runtime under a name the clients know, with the brand a page draws. */
export function runtimeOf(id: string, turn: Turn, brand = id): Runtime {
  return scriptedRuntime({ id, brand: { name: brand, icon: null }, turn });
}

/** The registry of a test host: only the runtimes it names. */
export const registryOf = (...runtimes: readonly Runtime[]): Registry => ({
  get: (id) => runtimes.find((runtime) => runtime.id === id),
  list: () => runtimes,
});

/** A turn that says something, then waits to be told to go on (`release`). */
export function gated(said = "Working"): { turn: Turn; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    turn: async (turn) => {
      turn.say(said);
      await gate;
      turn.say(" done.");
    },
    release,
  };
}

/** A turn that says something and then waits to be stopped. */
export const WAITING: Turn = async (turn) => {
  turn.say("so far");
  await new Promise<void>((resolve) => {
    turn.signal.addEventListener("abort", () => {
      resolve();
    });
  });
};

/** A turn that thinks, runs a tool, and answers. */
export const LOOKS: Turn = async (turn) => {
  turn.think("Let me look.");
  await turn.tool(
    "Bash",
    JSON.stringify({ command: "ls" }),
    () => "a.txt\nb.txt",
  );
  turn.say("Here is what I found.");
};

/** The `claude` runtime, which answers as `LOOKS`. */
export const CLAUDE = runtimeOf("claude", LOOKS, "Claude Code");

/** A runtime whose session says what a script says, turn by turn, beyond what a scripted turn can: oar's own frames, and a turn's end by any failure class. */
/** What a script has a runtime say: one of oar's events, without its envelope. */
export type Say = Record<string, unknown>;
type Script = (
  emit: (event: Say, record?: number) => void,
  frame: (native: Say, events?: Say[], record?: number) => void,
) => void | Promise<void>;

/** A runtime whose session says what a script says: oar's frames, and the events read out of them. */
export function puppet(runtime = "pi") {
  let observer: EventObserver = () => undefined;
  let watcher: RawEventObserver = () => undefined;
  let seq = 0;
  let script: Script = () => undefined;
  /** A record's envelope; `record` names the record an event came from (a turn's end is its result's). */
  const envelope = (record: number | undefined) => ({
    sessionId: "native-1",
    agentPath: [],
    seq: record ?? ++seq,
    receivedAt: Date.now(),
  });
  /** One event oar read out of a frame. */
  const emit = (event: Say, record?: number) => {
    observer({ ...envelope(record), ...event } as unknown as Event);
  };
  /** One of the runtime's own frames, with the events oar read out of it. */
  const frame = (native: Say, events: Say[] = [], record?: number) => {
    watcher({
      kind: "frame",
      ...envelope(record),
      body: { type: String(native.type), native, events },
    } as unknown as RawEvent);
  };
  const session = {
    id: "native-1",
    capabilities: { attribution: "opaque" },
    status: () => ({ value: { kind: "idle" }, seq }),
    usage: () => ({ value: { total: null }, seq }),
    contextUsage: () => ({ value: null, seq }),
    effort: () => ({ value: null, seq }),
    serviceTier: () => ({ value: null, seq }),
    graph: () => ({ nodes: [{ id: "native-1" }], edges: [] }),
    // The host asks for the frames first: observers hear a record in the order they came.
    rawEvents: (next: RawEventObserver) => {
      watcher = next;
      return () => undefined;
    },
    events: (next: EventObserver) => {
      observer = next;
      return () => undefined;
    },
    prompt: async () => {
      setTimeout(() => void script(emit, frame), 0);
      return { kind: "accepted" as const };
    },
    abort: async () => ({
      kind: "rejected" as const,
      code: "no_active_turn",
      reason: "no turn is under way",
    }),
    dispose: async () => undefined,
  };
  return {
    runtime: {
      ...scriptedRuntime({
        id: runtime,
        brand: { name: "Puppet", icon: null },
        turn: () => undefined,
      }),
      session: async () => session,
    } as unknown as Runtime,
    session: session as unknown as Session,
    play: (next: Script) => (script = next),
  };
}

export interface WorldOptions {
  runtimes: Registry;
  /** The same directory an earlier host kept everything in. */
  dataDir?: string;
  /** What the task board is told about a directory: whether it is inside a git work tree. */
  isRepository?: ((path: string) => Promise<boolean>) | undefined;
  /** The git program clones and the task board's question run; a test hands in a scripted one. */
  git?: string | undefined;
  /** The task board's archiver: `false` leaves its hourly look off, `now` is the time it reads. */
  timer?: boolean | undefined;
  now?: (() => number) | undefined;
  /** False leaves tasks where they are: the board alone, for a test of it. */
  taskRuns?: boolean | undefined;
  /** How long an agent may take to tidy a chat's title; a test hands in a short one. */
  namingTimeoutMs?: number | undefined;
  /** How SSH hosts are reached; a test hands in a fake `ssh` and a config directory of its own. */
  ssh?: HostOptions["ssh"];
  /** Optional Rust acceleration test overrides forwarded to `startHost`. */
  rustAcceleration?: HostOptions["rustAcceleration"];
  /** Optional embedded browser test overrides forwarded to `startHost`. */
  browsers?: HostOptions["browsers"];
  /** Optional coalescing/rate-limit overrides for Worker reports delivered to the global Leader. */
  leaderReportBatch?: HostOptions["leaderReportBatch"];
}

/** A host on a scratch directory, with one client on it, and what the host said to its log. */
export class World {
  readonly host: Host;
  readonly client: Client;
  readonly dataDir: string;
  readonly logs: string[] = [];

  private constructor(
    host: Host,
    client: Client,
    dataDir: string,
    logs: string[],
  ) {
    this.host = host;
    this.client = client;
    this.dataDir = dataDir;
    this.logs = logs;
  }

  static async start(options: WorldOptions): Promise<World> {
    const dataDir =
      options.dataDir ?? mkdtempSync(join(tmpdir(), "yuki-test-"));
    const logs: string[] = [];
    const host = await startHost({
      dataDir,
      port: 0,
      runtimes: options.runtimes,
      warn: (message) => {
        logs.push(message);
      },
      ...(options.isRepository === undefined
        ? {}
        : { isRepository: options.isRepository }),
      ...(options.git === undefined ? {} : { git: options.git }),
      ...(options.timer === undefined ? {} : { timer: options.timer }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.taskRuns === undefined ? {} : { taskRuns: options.taskRuns }),
      ...(options.namingTimeoutMs === undefined
        ? {}
        : { namingTimeoutMs: options.namingTimeoutMs }),
      ...(options.ssh === undefined ? {} : { ssh: options.ssh }),
      ...(options.rustAcceleration === undefined
        ? {}
        : { rustAcceleration: options.rustAcceleration }),
      ...(options.browsers === undefined ? {} : { browsers: options.browsers }),
      ...(options.leaderReportBatch === undefined
        ? {}
        : { leaderReportBatch: options.leaderReportBatch }),
    });
    const client = connect(`${host.url.replace("http://", "ws://")}/ws`);
    await client.greeted;
    // As the app's shell does: follow the lists, so what they hold follows the host.
    for (const target of [
      "agents",
      "projects",
      "conversations",
      "machines",
      "places",
      "tasks",
    ]) {
      client.wire.subscribe(target);
    }
    await until(
      () => (client.state().targets.agents?.version ?? 0) > 0,
      "the lists to be followed",
    );
    return new World(host, client, dataDir, logs);
  }

  get call(): Client["call"] {
    return this.client.call;
  }

  /** Create one task and fail at setup if the host did not return it. */
  async createTask(input: TaskArgs["create"]): Promise<BoardTaskDetail> {
    const { tasks } = await this.call("tasks", "create", input);
    expect(tasks).toHaveLength(1);
    return expectPresent(tasks[0], "created task");
  }

  /** An agent on the `claude` runtime (unless named otherwise). */
  async agent(name: string, runtime = "claude"): Promise<AgentView> {
    return (
      await this.call<AgentResults["create"]>("agents", "create", {
        name,
        runtime,
      })
    ).agent;
  }

  /** A directory as a project; the host's own by default. */
  async project(
    path: string = this.dataDir,
  ): Promise<ProjectResults["create"]> {
    return this.call<ProjectResults["create"]>("projects", "create", {
      path,
    });
  }

  /** Historical project topic, imported directly. New clients cannot create one. */
  async legacyTopic(
    projectId: string,
    name?: string,
    directoryIds?: readonly string[],
    participants: readonly string[] = [],
    ownContext = false,
  ) {
    const projects = new Projects(this.host.store);
    const project = projects.require(projectId);
    const directories = projects.selection(projectId, directoryIds);
    const { engine, views } = this.host.product;
    const chat = engine.conversations.create(
      {
        directoryIds: directories.map((d) => d.id),
        name,
        agentIds:
          ownContext && participants.length === 1 ? [...participants] : [],
        ownContext,
      },
      {
        project,
        directories,
        agentOf: (id) => this.agents().find((one) => one.id === id),
      },
    );
    for (const id of participants) {
      engine.conversations.touch(chat.id, id);
    }
    engine.publishConversation(chat.id);
    this.client.wire.subscribe(`conversations.${chat.id}`);
    await until(
      () => this.conversations().some((item) => item.id === chat.id),
      "the historical chat to be listed",
    );
    return views.summary(chat);
  }

  /** Create a historical multi-agent topic in a project. */
  async legacyGroup(projectId: string, agentIds: string[]) {
    return this.legacyTopic(projectId, undefined, undefined, agentIds);
  }

  /** Open a Worker directly without making it the project's initial Leader. */
  async workerChat(projectId: string, agentId: string) {
    const { conversation } = await this.call<
      ConversationResults["openProjectChat"]
    >("conversations", "openProjectChat", { projectId, agentId });
    this.client.wire.subscribe(`conversations.${conversation.id}`);
    return conversation;
  }

  /** A conversation in a project with these members; the client follows its timeline. */
  async conversation(
    projectId: string,
    agentIds: string[],
  ): Promise<ConversationSummary> {
    const { conversation } = await this.call<ConversationResults["create"]>(
      "conversations",
      "create",
      {
        projectId,
        agentIds,
      },
    );
    this.client.wire.subscribe(`conversations.${conversation.id}`);
    return conversation;
  }

  /**
   * An agent, and a free chat with it alone in its own directory: where a chat's agent can be
   * changed, as a project's chat's cannot (a project's chats go to its Leader).
   */
  async freeChat(
    name = "Ada",
    runtime?: string,
  ): Promise<{
    agent: AgentView;
    conversation: ConversationSummary;
  }> {
    const agent = await this.agent(name, runtime);
    const { conversation } = await this.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { agentIds: [agent.id] },
    );
    this.client.wire.subscribe(`conversations.${conversation.id}`);
    return { agent, conversation };
  }

  /** An agent on the host's directory, and a conversation with it alone. */
  async chat(
    name = "Ada",
    runtime?: string,
  ): Promise<{
    agent: AgentView;
    project: ProjectResults["create"];
    conversation: ConversationSummary;
  }> {
    const agent = await this.agent(name, runtime);
    const project = await this.project();
    const conversation = await this.conversation(project.project.id, [
      agent.id,
    ]);
    return { agent, project, conversation };
  }

  sendTask(taskId: string, input: Omit<Send, "conversationId">) {
    const conversationId =
      this.host.product.tasks.board.detail(taskId)?.executionConversationId;
    if (conversationId === undefined || conversationId === "") {
      throw new Error("Missing task conversation");
    }
    return this.send({ ...input, conversationId });
  }

  send(input: Send): Promise<ConversationResults["send"]> {
    return this.call<ConversationResults["send"]>(
      "conversations",
      "send",
      input,
    );
  }

  /** Wait until a reply row is in a status, and give the row as it then reads. */
  async settled(
    conversationId: string,
    messageId: string,
    status: string,
  ): Promise<MessageView> {
    await until(
      () => this.row(conversationId, messageId)?.status === status,
      `reply to be ${status} (it reads ${this.row(conversationId, messageId)?.status})`,
    );
    return expectPresent(this.row(conversationId, messageId));
  }

  /** Wait until the member points at a session, follow it, and name it. */
  async session(conversationId: string, agentId: string): Promise<string> {
    let id: string | null | undefined;
    await until(() => {
      id = this.members(conversationId).find(
        (member) => member.agentId === agentId,
      )?.sessionId;
      return id != null;
    }, "the member's session");
    this.client.wire.subscribe(`sessions.${id}`);
    await until(
      () => this.core(expectPresent(id)) !== undefined,
      "the session's state",
    );
    return expectPresent(id);
  }

  /* ---------------------------------------------------------------- what the client holds */

  ops(): string[] {
    return this.client.state().ops;
  }

  agents(): AgentView[] {
    return section<AgentView[]>(this.client, "agents", "list") ?? [];
  }

  projects(): ProjectView[] {
    return section<ProjectView[]>(this.client, "projects", "list") ?? [];
  }

  /** The SSH hosts, once the client follows them (`follow("sshHosts")`). */
  sshHosts(): SshHostView[] {
    return section<SshHostView[]>(this.client, "sshHosts", "list") ?? [];
  }

  /** Follow a target as a page does, and wait for its first state. */
  async follow(target: string): Promise<void> {
    this.client.wire.subscribe(target);
    await until(
      () => (this.client.state().targets[target]?.version ?? 0) > 0,
      `${target} to be followed`,
    );
  }

  conversations(): ConversationSummary[] {
    return (
      section<ConversationSummary[]>(this.client, "conversations", "list") ?? []
    );
  }

  /** The conversation's timeline, oldest first. */
  timeline(conversationId: string): MessageView[] {
    return (
      section<TimelineSection>(
        this.client,
        `conversations.${conversationId}`,
        "timeline",
      )?.messages ?? []
    );
  }

  members(conversationId: string): ConversationSections["members"] {
    return (
      section<ConversationSections["members"]>(
        this.client,
        `conversations.${conversationId}`,
        "members",
      ) ?? []
    );
  }

  row(conversationId: string, messageId: string): MessageView | undefined {
    return this.timeline(conversationId).find((row) => row.id === messageId);
  }

  core(sessionId: string): ViewCore | undefined {
    return section<ViewCore>(this.client, `sessions.${sessionId}`, "core");
  }

  transcript(sessionId: string): ViewMessageRow[] {
    return (
      section<TranscriptSection>(
        this.client,
        `sessions.${sessionId}`,
        "transcript",
      )?.messages ?? []
    );
  }

  /* ---------------------------------------------------------------- the end */

  #halted = false;

  /** Close the client and the host, once: a yard's close asks again of a host a test halted to start another on its directory. The directory stays. */
  async halt(): Promise<void> {
    if (this.#halted) {
      return;
    }
    this.#halted = true;
    this.client.close();
    await this.host.stop();
  }

  async stop(): Promise<void> {
    await this.halt();
    rmSync(this.dataDir, { recursive: true, force: true });
  }
}

/** Assert that a call is refused, and with what code (a page translates the code). */
export async function refused(
  call: Promise<unknown>,
  code: string,
): Promise<void> {
  await expect(call).rejects.toMatchObject({ problem: { code } });
}
