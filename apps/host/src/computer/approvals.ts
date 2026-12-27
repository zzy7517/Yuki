/**
 * The question the host asks a person before an agent operates an app it has not been allowed to
 * (`computerUse.approval` is `ask`). The agent's tool has returned by then: what it got was
 * `awaiting_approval` and the words "tell the user, end your turn". This file keeps the question
 * until the person answers, and carries the answer back into the agent's turn.
 *
 * A question here has the shape the inbox already draws (`InteractionView`), with `computerUse`
 * saying what it is about: the app, its bundle id and signer, and the tool that wanted it. There
 * are three answers, and they are the contract's codes (`COMPUTER_USE_DECISIONS`), in the order it
 * lists them: a client words them in its own language and sends the code back, so which is which
 * depends on neither end's wording. Words of the user's own are a refusal. Two of the three
 * loosen a rule, so they carry a proof: the four digits on the card (`ComputerUseAsk.proofCode`),
 * which only a person looking at the client can read. Each card's code is its own, made for it
 * and not the settings page's, so a client that is asked on one card never finds the code it is
 * looking at on another page retired. A proof that is missing or wrong is refused, with a code a
 * client words itself (`proof_required`, `proof_wrong`), and settles nothing; refusing needs
 * none, for tightening is anyone's. `answered: false` is for a question nobody waits for any more,
 * or one that was answered already.
 *
 * The answer goes back where the question came from, as `TaskQuestions.answer` carries one: a
 * task's question is a `task_question` row, and the answer is the user's words on the task's
 * timeline, steered into the run that asked while it still goes or waking a run of that session.
 * A chat's question lives here alone (a chat's own questions are bound to a runtime's request,
 * `conversations/questions.ts`), and its answer is sent into the chat, which does the same. What
 * goes on the timeline in the user's name is the host's sentence for the decision (`wordsFor`),
 * never the code.
 *
 * `allow_once` is a grant for one turn of the model: the turn that first uses it, which it is
 * bound to then; a later turn asks again. `allow_always` is the host's allow list
 * (`ComputerUse.allowApp`). Nothing here decides what is allowed: it asks, checks the proof, and
 * hands the decision where it belongs.
 *
 * A question ends without an answer when nobody waits any more: the user stopped the turn that
 * asked, or the run failed; the chat was archived; a task's own rules took its row (done,
 * archived, deleted, a comment). That is found by looking (`#reap`) whenever the list is read or
 * an answer comes, so nothing else has to remember to tell this file.
 */
import {
  COMPUTER_USE_DECISIONS,
  type ComputerUseAsk,
  type ComputerUseDecision,
  type InboxResponse,
  type InteractionView,
  type MessageStatus,
} from "@yuki/client-contracts";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { newId } from "@yuki/host-core/store";
import type { TaskQuestions } from "../tasks/questions";
import { Refusal } from "@yuki/host-core/wire";
import { parseJson } from "./protocol";

/** Whether an answer loosens a rule, which is why it carries the proof. */
function loosens(decision: ComputerUseDecision): boolean {
  return decision !== "refuse";
}

/** The session the asking tool ran in, and the task whose session it was. */
export interface AskSource {
  readonly sessionId: string;
  readonly agentId: string;
  readonly conversationId: string;
  readonly taskId: string | null;
}

/** What a tool says when it wants a person asked; the code on the card is made here, as it is asked. */
export interface ApprovalRequest {
  readonly source: AskSource;
  readonly ask: Omit<ComputerUseAsk, "proofCode">;
}
/** An app as the allow list knows it: a bundle id, and the signer an approval is bound to. */
export interface ApprovalTarget {
  readonly bundleId: string;
  /** A team id; null for an unsigned or ad-hoc app. */
  readonly signer: string | null;
}

/** The task board as the approvals need it; attached by `Tasks`, which owns the questions. */
export interface ApprovalTasks {
  readonly questions: Pick<
    TaskQuestions,
    "ask" | "answer" | "waiting" | "cancelPendingOf" | "list"
  >;
  /** The run of a task going now: the model's turn that asks, and that goes on. */
  workingRun(taskId: string): string | undefined;
  /** How a run stands; undefined while there is no such run. */
  runStatus(runId: string): string | undefined;
}

/** The chats as the approvals need them; attached by the product, which owns the engine. */
export interface ApprovalChats {
  /** The reply an agent is writing in a chat: the model's turn that asks. */
  writingIn(conversationId: string, agentId: string): string | undefined;
  replyStatus(replyId: string): MessageStatus | undefined;
  /** The chat is there and not archived. */
  conversationLive(conversationId: string): boolean;
  /** The user's words into a chat for the agent that asked: steered into its turn, or a new one. */
  send(input: {
    readonly conversationId: string;
    readonly text: string;
    readonly mentions: readonly string[];
  }): Promise<unknown>;
}

export interface ApprovalsOptions {
  /** The file under the data directory that keeps what was asked, and what was allowed for a turn. */
  readonly file: string;
  readonly now?: (() => number) | undefined;
  readonly warn?: ((message: string) => void) | undefined;
  /** Told when a question was asked, answered or ended: the inbox and the chat are redrawn. */
  readonly changed: () => void;
  /** `allow_always`: the app goes on the host's allow list. */
  readonly allowAlways: (target: ApprovalTarget, appName: string) => void;
  /**
   * A code for a card that is being asked: a new one each time, made for that card alone and
   * never the settings page's, which keeps its own for the life of the host.
   */
  readonly newCode: () => string;
}

/** One question as the file keeps it. */
interface ApprovalRecord {
  readonly id: string;
  readonly kind: "task" | "chat";
  readonly sessionId: string;
  readonly agentId: string;
  readonly conversationId: string;
  readonly taskId: string | null;
  /** The run that asked, for a task's: whether it was stopped is what ends the question. */
  readonly runId: string | null;
  /** The reply that asked, for a chat's. */
  readonly replyId: string | null;
  readonly bundleId: string;
  readonly signer: string | null;
  readonly ask: ComputerUseAsk;
  readonly prompt: string;
  readonly context: string;
  readonly createdAt: number;
  /** A chat's own standing. A task's is its row's; this follows it. */
  status: "pending" | "answered" | "canceled";
  answer: InboxResponse | null;
  updatedAt: number;
  revision: number;
  /** `allow_once`: live until used in one turn. `turn` is null until bound. */
  grant: { turn: string | null } | null;
}

/** How long a question that is over stays, as a task's does: a month. */
const KEEP_SETTLED_MS = 30 * 24 * 60 * 60 * 1000;

/** A signer as the allow list keeps it: a team id, or nothing for unsigned and ad-hoc. */
export function signerOf(signer: string | null | undefined): string | null {
  return signer === null || signer === undefined || signer === "adhoc"
    ? null
    : signer;
}

const isNullableString = (one: unknown): one is string | null =>
  one === null || typeof one === "string";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseResponse(value: unknown): InboxResponse | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  if (value.kind === "none") {
    return { kind: "none" };
  }
  if (value.kind === "freeform") {
    return typeof value.text === "string"
      ? { kind: "freeform", text: value.text }
      : undefined;
  }
  if (
    value.kind !== "selection" ||
    !Array.isArray(value.selections) ||
    !value.selections.every((one) => typeof one === "string")
  ) {
    return undefined;
  }
  const selections = value.selections.filter(
    (one): one is string => typeof one === "string",
  );
  return typeof value.comment === "string"
    ? { kind: "selection", selections, comment: value.comment }
    : { kind: "selection", selections };
}

function parseAsk(value: unknown): ComputerUseAsk | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const { appName, bundleId, signer, tool, proofCode } = value;
  if (
    typeof appName !== "string" ||
    typeof bundleId !== "string" ||
    typeof tool !== "string" ||
    typeof proofCode !== "string" ||
    (signer !== undefined && typeof signer !== "string")
  ) {
    return undefined;
  }
  const ask: ComputerUseAsk = { appName, bundleId, tool, proofCode };
  return typeof signer === "string" ? { ...ask, signer } : ask;
}

function recordOf(value: unknown): ApprovalRecord | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const {
    id,
    kind,
    sessionId,
    agentId,
    conversationId,
    taskId,
    runId,
    replyId,
  } = value;
  const {
    bundleId,
    signer,
    ask,
    prompt,
    context,
    createdAt,
    status,
    updatedAt,
    revision,
    grant,
  } = value;
  const answer = value.answer === null ? null : parseResponse(value.answer);
  const parsedAsk = parseAsk(ask);
  if (
    typeof id !== "string" ||
    (kind !== "task" && kind !== "chat") ||
    typeof sessionId !== "string" ||
    typeof agentId !== "string" ||
    typeof conversationId !== "string" ||
    !isNullableString(taskId) ||
    !isNullableString(runId) ||
    !isNullableString(replyId) ||
    typeof bundleId !== "string" ||
    !isNullableString(signer) ||
    parsedAsk === undefined ||
    typeof prompt !== "string" ||
    typeof context !== "string" ||
    typeof createdAt !== "number" ||
    (status !== "pending" && status !== "answered" && status !== "canceled") ||
    answer === undefined ||
    typeof updatedAt !== "number" ||
    typeof revision !== "number" ||
    (grant !== null && (!isObject(grant) || !isNullableString(grant.turn)))
  ) {
    return undefined;
  }
  return {
    id,
    kind,
    sessionId,
    agentId,
    conversationId,
    taskId: taskId ?? null,
    runId: runId ?? null,
    replyId: replyId ?? null,
    bundleId,
    signer: signer ?? null,
    ask: parsedAsk,
    prompt,
    context,
    createdAt,
    status,
    answer,
    updatedAt,
    revision,
    grant:
      grant !== null && isObject(grant) && typeof grant.turn === "string"
        ? { turn: grant.turn }
        : null,
  };
}

/** The file's shape; anything else is unknown, not empty. */
export function parseApprovals(text: string): ApprovalRecord[] | undefined {
  const parsed = parseJson(text);
  if (
    !isObject(parsed) ||
    parsed.version !== 1 ||
    !Array.isArray(parsed.approvals)
  ) {
    return undefined;
  }
  const records: ApprovalRecord[] = [];
  for (const one of parsed.approvals) {
    const record = recordOf(one);
    if (record === undefined) {
      return undefined;
    }
    records.push(record);
  }
  return records;
}

/** What the agent is told in the user's name, for each answer. */
function wordsFor(
  record: ApprovalRecord,
  decision: ComputerUseDecision,
  own: string | undefined,
): string {
  const app = `"${record.ask.appName}" (${record.bundleId}${
    record.signer === null ? "" : `, signed by ${record.signer}`
  })`;
  if (decision === "allow_once") {
    return `The user allowed operating ${app} for this turn. Go on with what you needed it for.`;
  }
  if (decision === "allow_always") {
    return `The user will always allow operating ${app}. Go on with what you needed it for.`;
  }
  const said = own === undefined ? "" : ` Their words: "${own}".`;
  return `The user did not allow operating ${app}.${said} Do not operate it again unless the user asks; tell them what you needed it for.`;
}

/**
 * What an answer says: one of the three codes the card offered, or the user's own words, which
 * are a refusal with them. Undefined for a pick that was not offered.
 */
function decisionOf(response: InboxResponse): ComputerUseDecision | undefined {
  if (response.kind === "freeform") {
    return "refuse";
  }
  if (response.kind !== "selection" || response.selections.length !== 1) {
    return undefined;
  }
  const picked = response.selections[0];
  return picked !== undefined && isDecision(picked) ? picked : undefined;
}

function isDecision(value: string): value is ComputerUseDecision {
  return COMPUTER_USE_DECISIONS.some((one) => one === value);
}

export class Approvals {
  readonly #options: ApprovalsOptions;
  readonly #now: () => number;
  readonly #records = new Map<string, ApprovalRecord>();
  #tasks: ApprovalTasks | undefined;
  #chats: ApprovalChats | undefined;

  constructor(options: ApprovalsOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#load();
  }

  /**
   * The file's text; nothing when there is no file (nothing asked), or when it could not be
   * read, which is said: nothing is allowed on what cannot be read.
   */
  #read(): string | undefined {
    try {
      return readFileSync(this.#options.file, "utf8");
    } catch (error) {
      if (!(isObject(error) && error.code === "ENOENT")) {
        this.#warn(error);
      }
      return undefined;
    }
  }

  #warn(error: unknown): void {
    this.#options.warn?.(
      `[computer-use] approvals: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  #load(): void {
    const text = this.#read();
    if (text === undefined) {
      return;
    }
    const records = parseApprovals(text);
    if (records === undefined) {
      this.#warn(
        new Error("the file is not what this host writes; moved aside"),
      );
      try {
        renameSync(this.#options.file, `${this.#options.file}.unreadable`);
      } catch (moveError) {
        this.#warn(moveError);
      }
      return;
    }
    for (const record of records) {
      this.#records.set(record.id, record);
    }
  }

  /** The task board's questions: a task's approval is one of them. */
  attachTasks(tasks: ApprovalTasks): void {
    this.#tasks = tasks;
  }

  /** The chats: a chat's approval is sent back as the user's words. */
  attachChats(chats: ApprovalChats): void {
    this.#chats = chats;
  }

  /** The file as it stands, whole. Throws when it cannot be written. */
  #write(): void {
    const before = this.#now() - KEEP_SETTLED_MS;
    const kept = [...this.#records.values()].filter(
      (one) =>
        one.status === "pending" ||
        one.grant !== null ||
        one.updatedAt >= before,
    );
    const text = `${JSON.stringify({ version: 1, approvals: kept })}\n`;
    const temporary = `${this.#options.file}.tmp`;
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, this.#options.file);
  }

  /** Move a record and say so; a write that fails here is said, for the list can still be read. */
  #settle(
    record: ApprovalRecord,
    status: ApprovalRecord["status"],
    answer: InboxResponse | null,
  ): void {
    record.status = status;
    record.answer = answer;
    record.updatedAt = this.#now();
    record.revision += 1;
    try {
      this.#write();
    } catch (error) {
      this.#warn(error);
    }
    this.#options.changed();
  }

  /**
   * Ask a person. A task's session asks through its task's question (one question waits per
   * task, and the task is blocked until it is answered); a chat's is kept here. What comes back
   * is the card the client draws.
   */
  async request(input: ApprovalRequest): Promise<InteractionView> {
    const { source } = input;
    const signer = input.ask.signer ?? null;
    // Asked already, and nobody has answered: the same question is the tool's answer again, not
    // a second card beside it (nor a second code, which would leave the first card's useless).
    const board = this.#tasks;
    const asking =
      source.taskId === null || board === undefined
        ? { kind: "chat" as const }
        : {
            kind: "task" as const,
            taskId: source.taskId,
            runId: board.workingRun(source.taskId),
            waitingId: board.questions.waiting(source.taskId)?.id,
          };
    const waiting = [...this.#records.values()].find(
      (one) =>
        one.status === "pending" &&
        one.sessionId === source.sessionId &&
        one.bundleId === input.ask.bundleId &&
        one.signer === signer &&
        (asking.kind === "chat"
          ? one.kind === "chat"
          : one.kind === "task" &&
            one.taskId === asking.taskId &&
            one.runId === asking.runId &&
            asking.waitingId === one.id),
    );
    if (waiting !== undefined) {
      return this.#viewOf(waiting);
    }
    const ask: ComputerUseAsk = {
      ...input.ask,
      proofCode: this.#options.newCode(),
    };
    const prompt = `Allow the agent to operate "${ask.appName}" (${ask.bundleId}) with ${ask.tool}?`;
    const context =
      signer === null
        ? "The app is not signed or is ad-hoc signed."
        : `Signed by ${signer}.`;
    const common = {
      sessionId: source.sessionId,
      agentId: source.agentId,
      conversationId: source.conversationId,
      bundleId: ask.bundleId,
      signer,
      ask,
      prompt,
      context,
      createdAt: this.#now(),
      answer: null,
      updatedAt: this.#now(),
      revision: 1,
      grant: null,
    };
    if (source.taskId !== null) {
      const tasks = this.#tasks;
      const runId = tasks?.workingRun(source.taskId);
      if (tasks === undefined || runId === undefined) {
        throw new Error(
          "a task's approval needs the run that asks, and none is going now",
        );
      }
      const asked = await tasks.questions.ask({
        taskId: source.taskId,
        runId,
        agentId: source.agentId,
        sessionId: source.sessionId,
        conversationId: source.conversationId,
        prompt,
        context,
        options: [...COMPUTER_USE_DECISIONS],
        multi: false,
      });
      const record: ApprovalRecord = {
        ...common,
        id: asked.id,
        kind: "task",
        taskId: source.taskId,
        runId,
        replyId: null,
        status: "pending",
      };
      this.#records.set(record.id, record);
      // The row is the task's already; a file that cannot be written is said, and costs the
      // question nothing while this host lives.
      try {
        this.#write();
      } catch (error) {
        this.#warn(error);
      }
      this.#options.changed();
      return { ...asked, computerUse: ask };
    }
    const chats = this.#chats;
    if (chats === undefined) {
      throw new Error("the chats are not there to ask in");
    }
    const record: ApprovalRecord = {
      ...common,
      id: newId(),
      kind: "chat",
      taskId: null,
      runId: null,
      replyId: chats.writingIn(source.conversationId, source.agentId) ?? null,
      status: "pending",
    };
    this.#records.set(record.id, record);
    this.#write();
    this.#options.changed();
    return this.#viewOf(record);
  }

  /**
   * Answer one, when `id` is one of ours: undefined when it is another kind of question. An
   * answer that loosens carries the card's code; one that is missing or wrong is refused, with
   * the code a client words itself, and nothing settles. `answered: false` is for a question
   * nobody waits for any more, or one that was answered already.
   */
  async answer(
    id: string,
    response: InboxResponse,
  ): Promise<{ interaction: InteractionView; answered: boolean } | undefined> {
    const record = this.#records.get(id);
    if (record === undefined) {
      return undefined;
    }
    const decision = decisionOf(response);
    if (decision === undefined) {
      throw new Error(
        `an answer is one of the options offered, or some words: ${response.kind === "selection" ? response.selections.join(", ") : response.kind} was not offered`,
      );
    }
    const over =
      record.status === "pending"
        ? this.#endedBecause(record)
        : "it was answered";
    if (over !== undefined) {
      if (record.status === "pending") {
        this.#end(record, over);
      }
      return { interaction: this.#viewOf(record), answered: false };
    }
    if (loosens(decision)) {
      this.#requireCardProof(record, response);
    }
    const settled: InboxResponse =
      response.kind === "selection"
        ? { kind: "selection", selections: [...response.selections] }
        : response;
    if (decision === "allow_always") {
      this.#options.allowAlways(
        { bundleId: record.bundleId, signer: record.signer },
        record.ask.appName,
      );
    }
    record.grant = decision === "allow_once" ? { turn: null } : null;
    const words = wordsFor(
      record,
      decision,
      response.kind === "freeform" ? response.text : undefined,
    );
    if (record.kind === "chat") {
      this.#settle(record, "answered", settled);
      await this.#chats?.send({
        conversationId: record.conversationId,
        text: words,
        mentions: [record.agentId],
      });
      return { interaction: this.#viewOf(record), answered: true };
    }
    const tasks = this.#tasks;
    if (tasks === undefined) {
      throw new Error("the task board is not there to answer in");
    }
    // Settled here before the task is told: telling it wakes its run, and the run's first call
    // must find the grant, not a question still open that a look at the inbox ends as unanswered.
    record.status = "answered";
    record.answer = settled;
    const outcome = await tasks.questions.answer(id, settled, {
      words: () => words,
    });
    if (!outcome.answered) {
      // Somebody answered or ended it first: nothing is allowed on this.
      record.status = "canceled";
      record.answer = null;
      record.grant = null;
    }
    record.updatedAt = this.#now();
    this.#write();
    this.#options.changed();
    return {
      interaction: { ...outcome.interaction, computerUse: record.ask },
      answered: outcome.answered,
    };
  }

  /**
   * The code on the card, for an answer that loosens: one missing or wrong is refused with a
   * code of the contract's (`proof_required`, `proof_wrong`), which a client words itself, and
   * what was refused is said in the log.
   */
  #requireCardProof(record: ApprovalRecord, response: InboxResponse): void {
    const proof =
      response.kind === "selection" ? response.proof?.trim() : undefined;
    if (proof === undefined || proof === "") {
      this.#warn(
        new Error(
          `an answer to allow "${record.bundleId}" came without the code on its card`,
        ),
      );
      throw new Refusal(
        "proof_required",
        "Type the four-digit code shown on the card.",
      );
    }
    if (proof !== record.ask.proofCode) {
      this.#warn(
        new Error(
          `an answer to allow "${record.bundleId}" came with a code that is not its card's`,
        ),
      );
      throw new Refusal(
        "proof_wrong",
        "That is not the code shown on the card. Read it again and retry.",
      );
    }
  }

  /**
   * Whether `allow_once` was given for this app for this session and is this turn's. The grant
   * is bound to the first turn that uses it; a call from another turn finds it spent. A task's
   * question is its task's: the answer wakes a run, which may be opened as another session.
   */
  granted(
    source: AskSource,
    target: ApprovalTarget,
    turnId: string | undefined,
  ): boolean {
    if (turnId === undefined) {
      return false;
    }
    const sameAsking =
      source.taskId === null
        ? (record: ApprovalRecord): boolean =>
            record.kind === "chat" && record.sessionId === source.sessionId
        : (record: ApprovalRecord): boolean =>
            record.kind === "task" && record.taskId === source.taskId;
    let moved = false;
    let allowed = false;
    for (const record of this.#records.values()) {
      const grant = record.grant;
      if (grant === null || !sameAsking(record)) {
        continue;
      }
      if (
        record.bundleId !== target.bundleId ||
        record.signer !== target.signer
      ) {
        continue;
      }
      if (grant.turn === null) {
        grant.turn = turnId;
        moved = true;
      }
      if (grant.turn === turnId) {
        allowed = true;
      } else {
        // Its turn is over; nothing later may use it.
        record.grant = null;
        moved = true;
      }
    }
    if (moved) {
      this.#write();
    }
    return allowed;
  }

  /** Take back the grants of an app: its allowance was revoked. */
  forgetGrants(bundleId: string): void {
    let moved = false;
    for (const record of this.#records.values()) {
      if (record.bundleId === bundleId && record.grant !== null) {
        record.grant = null;
        moved = true;
      }
    }
    if (moved) {
      this.#write();
    }
  }

  /** The chat questions still waiting, as the inbox lists them. */
  pending(): InteractionView[] {
    this.#reap();
    return [...this.#records.values()]
      .filter((one) => one.kind === "chat" && one.status === "pending")
      .map((one) => this.#viewOf(one));
  }

  /** The task questions that are approvals, carrying what their cards need. */
  decorate(views: readonly InteractionView[]): InteractionView[] {
    if (this.#records.size === 0) {
      return [...views];
    }
    this.#reap(views);
    return views.map((view) => {
      const record = this.#records.get(view.id);
      if (record === undefined) {
        return view;
      }
      // One that ended just now is shown ended, not as the row read before it was.
      return record.status === "canceled" && view.status === "pending"
        ? {
            ...view,
            computerUse: record.ask,
            status: "canceled",
            revision: view.revision + 1,
            updatedAt: record.updatedAt,
          }
        : { ...view, computerUse: record.ask };
    });
  }

  /**
   * End what nobody waits for any more. `views` are the task questions as just read, when the
   * caller has them; otherwise the board is asked for the one.
   */
  #reap(views?: readonly InteractionView[]): void {
    let moved = false;
    for (const record of this.#records.values()) {
      if (record.status !== "pending") {
        continue;
      }
      const why = this.#endedBecause(record, views);
      if (why === undefined) {
        continue;
      }
      this.#end(record, why);
      moved = true;
    }
    if (!moved) {
      return;
    }
    try {
      this.#write();
    } catch (error) {
      this.#warn(error);
    }
    this.#options.changed();
  }

  #end(record: ApprovalRecord, why: string): void {
    record.status = "canceled";
    record.grant = null;
    record.updatedAt = this.#now();
    record.revision += 1;
    // The row is the task's; its own rules end one waiting, and tell the run and the inbox.
    const tasks = this.#tasks;
    if (
      record.kind === "task" &&
      record.taskId !== null &&
      tasks !== undefined &&
      tasks.questions.waiting(record.taskId)?.id === record.id
    ) {
      tasks.questions.cancelPendingOf(record.taskId, why);
    }
  }

  /** Why a waiting question is over; undefined while someone still waits. */
  #endedBecause(
    record: ApprovalRecord,
    views?: readonly InteractionView[],
  ): string | undefined {
    if (record.kind === "chat") {
      const chats = this.#chats;
      if (chats === undefined) {
        return "the chats are gone";
      }
      if (!chats.conversationLive(record.conversationId)) {
        return "the chat is gone";
      }
      if (record.replyId !== null) {
        const status = chats.replyStatus(record.replyId);
        if (status === "stopped" || status === "failed") {
          return "the turn that asked was stopped";
        }
      }
      return undefined;
    }
    const tasks = this.#tasks;
    if (tasks === undefined || record.runId === null) {
      return "the task board is gone";
    }
    const run = tasks.runStatus(record.runId);
    if (run === "interrupted" || run === "failed") {
      return "the run that asked was stopped";
    }
    const waiting =
      views !== undefined
        ? views.some(
            (view) => view.id === record.id && view.status === "pending",
          )
        : record.taskId !== null &&
          tasks.questions.waiting(record.taskId)?.id === record.id;
    return waiting ? undefined : "the task no longer waits for it";
  }

  /** The card as it stands: a task's from its row, a chat's from here. */
  #viewOf(record: ApprovalRecord): InteractionView {
    if (record.kind === "task") {
      const row = this.#tasks?.questions
        .list()
        .find((one) => one.id === record.id);
      if (row !== undefined) {
        return { ...row, computerUse: record.ask };
      }
    }
    return {
      id: record.id,
      sessionId: record.sessionId,
      questionId: record.id,
      ...(record.taskId === null ? {} : { taskId: record.taskId }),
      computerUse: record.ask,
      agentId: record.agentId,
      conversationId: record.conversationId,
      replyId: record.replyId,
      prompt: record.prompt,
      context: record.context,
      options: [...COMPUTER_USE_DECISIONS],
      multi: false,
      status: record.status,
      answer: record.answer,
      revision: record.revision,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }
}
