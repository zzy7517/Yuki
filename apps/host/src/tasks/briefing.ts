// Task instructions and attachments, adapted from eta (MIT, see VENDORED.md).
import type { InputImage } from "@botiverse/oar";
import { commentEntry, type MessageView } from "@eta/client-contracts";
import type { AgentSnapshot } from "../agents";
import { AgentFiles } from "../agent-files";
import { MAX_IMAGES, type Attachments } from "../attachments";
import type { Sessions } from "../sessions";
import { executorOf, type TaskRecord as Task } from "./store";

/** A message prepared for the runtime. */
export interface Said {
  text: string;

  /** Travel with the words whether steered or held for the next prompt. */
  images?: readonly InputImage[] | undefined;
}

/**
 * How an executor reports, told in its first brief: three tools, and which is for what. `ask_user`
 * is the one that ends the run without the work being done, so it is the one a model reaches for
 * last, and only when the answer changes the work.
 */
const REPORTING =
  "- comment_task posts a progress note on the task.\n" +
  "- To have the user decide something, call ask_user with the question: this run ends, the task " +
  "waits blocked until they answer, and their answer starts your next run in this session. Ask " +
  "only when the answer changes the work, and you cannot pick a reasonable default yourself.\n" +
  "- When the work is done, or you cannot go on for a reason other than a question, call " +
  "finish_task with a summary: what you did, the result, and what the user should check. It moves " +
  "the task to review and posts the summary in the conversation. A run that stops without calling " +
  "it is reminded once, then fails.";

/** The same, for a run that carries the task on: this round, in the session it already has. */
const ROUND_REPORTING =
  "- comment_task posts a progress note on the task.\n" +
  "- To have the user decide something, call ask_user with the question: this run ends, the task " +
  "waits blocked until they answer, and their answer starts your next run in this session.\n" +
  "- When this round is done, or you cannot go on for a reason other than a question, call " +
  "finish_task with a summary: what you did, the result, and what the user should check. It moves " +
  "the task to review and posts the summary in the conversation. A run that stops without calling " +
  "it is reminded once, then fails.";

/** One of the projects a task works in, as a run is told of it. */
export interface Where {
  projectId: string;
  /** The project's name, or the last of its path when it has none. */
  name: string;
  /** What the user wrote about the project for the agents that work there. */
  description?: string | undefined;
  /** The directory the work is in: the project's, or its worktree's once a run has made one. */
  cwd: string;
  /** The worktree's branch; null in `local`. */
  branch: string | null;
}

/**
 * Where a run works, in the words it is told.
 */
const workingIn = (cwd: string, branch: string | null): string =>
  branch === null
    ? `You work in the project's directory, ${cwd}, itself: your changes are made in place.`
    : `You work in ${cwd}, a git worktree of the project on the branch ${branch}. Commit your work there; the worktree stays after you finish, for the user to review. The worktree is a new checkout: files the project ignores (node_modules, .env) are not in it, so install whatever the task needs.`;

/**
 * Where a run works when its task works in several projects: a sentence, and then what
 * `workingIn` says of each, a line each. One project keeps the sentence it has always had.
 */
const workingInAll = (where: readonly Where[]): string => {
  const first = where[0];
  if (first === undefined) return "";
  if (where.length === 1) return workingIn(first.cwd, first.branch);
  const each =
    first.branch === null
      ? "each in a directory of its own"
      : "each in a git worktree of its own";
  const lines = where.map(
    (one) => `- ${one.name} — ${workingIn(one.cwd, one.branch)}`,
  );
  return `This task works in ${where.length} projects, ${each}. Your session starts in the first; go into the others by these paths.\n\n${lines.join("\n")}`;
};

/**
 * Where the work is, as a reviewer is told: the one directory and its branch, or the
 * projects a line each when the task works in several.
 */
const workIsAt = (where: readonly Where[]): string => {
  const first = where[0];
  if (first === undefined) return "";
  const line = (one: Where) =>
    `${one.cwd}${one.branch === null ? "" : ` (the branch ${one.branch})`}`;
  if (where.length === 1) return line(first);
  const paths = where.map((one) => `- ${one.name} — ${line(one)}`).join("\n");
  return `This task works in ${where.length} projects. Your session starts in the first; the others are reached by their paths.\n\n${paths}`;
};

/**
 * What the user wrote about the projects, as the executor's first brief carries it: a section of
 * its own, and only when there is something to carry. A continuation and a reviewer read
 * the projects in the brief above them, or are not there to work on them.
 */
const aboutProject = (where: readonly Where[]): string | undefined => {
  const told = where.filter(
    (one) => one.description !== undefined && one.description.trim() !== "",
  );
  if (told.length === 0) return undefined;
  const one = told[0]!;
  if (told.length === 1 && where.length === 1)
    return `## The project\n\nThe user's own description of the project you are working in, written for the agents that take its tasks:\n\n${one.description!.trim()}`;
  const each = told.map(
    (project) => `### ${project.name}\n\n${project.description!.trim()}`,
  );
  return `## The project\n\nThe user's own description of each project this task works in, written for the agents that take their tasks:\n\n${each.join("\n\n")}`;
};

interface Sources {
  agents: { get(id: string): AgentSnapshot | undefined };
  attachments: Attachments;
  conversations: { get(id: string): { id: string; name: string } | undefined };
  sessions: Pick<Sessions, "takesImages">;
  machine(): { id: string };
}

export class TaskBriefing {
  readonly #files: AgentFiles;
  constructor(private readonly deps: Sources) {
    this.#files = new AgentFiles({
      primary: () => deps.machine().id,
      takesImages: (runtimeId, machineId) =>
        deps.sessions.takesImages(runtimeId, machineId),
    });
  }

  async message(task: Task, message: MessageView) {
    const { files, delivery } = commentEntry(message.data);
    const who =
      message.author === "user"
        ? "the user"
        : (this.deps.agents.get(message.agentId ?? "")?.name ??
          "another agent");
    const executor = executorOf(task);
    const agent = executor ? this.deps.agents.get(executor) : undefined;
    let lines: string[] = [];
    let images: readonly InputImage[] = [];
    if (files.length > 0) {
      // Unknown, it takes none: a prompt carrying an image the runtime refuses fails the turn.
      const handed = await this.#files.handedTo(agent);
      const told = await this.deps.attachments.tell(
        { kind: "task", id: task.id },
        files,
        handed.onThisMachine,
        { machineId: agent?.machineId ?? null, images: handed.images },
      );
      lines = [
        "",
        files.length === 1
          ? "It carries this file:"
          : "It carries these files:",
        ...told.lines,
      ];
      images = told.images;
    }
    const said: Said = {
      text: `A comment from ${who} on task #${task.number}:\n\n${message.text}${lines.length ? `\n${lines.join("\n")}` : ""}`,
      ...(images.length ? { images } : {}),
    };
    return { said, delivery };
  }

  async initial(
    task: Task,
    agent: AgentSnapshot,
    where: readonly Where[],
    reviewing: boolean,
    carriesOn: boolean,
    words: readonly Said[],
  ) {
    const told = reviewing
      ? // The work is in the projects, whichever directory this agent answers from.
        this.#reviewBrief(task, agent.name, where, carriesOn)
      : carriesOn
        ? this.#carryOnOf(task, where, words.length > 0)
        : this.#promptOf(task, where);
    let prompt = told;
    // The description's files go with the first brief (and a first mention), as a comment's do
    // with the comment: a path to open, and pictures as images when the runtime takes them.
    let images: InputImage[] = [];
    if (!carriesOn && task.descriptionAttachments.length > 0) {
      const files = await this.#descriptionFiles(task, agent);
      if (files.lines.length > 0)
        prompt = `${prompt}\n\n${files.lines.join("\n")}`;
      images = [...files.images];
    }
    if (words.length > 0)
      prompt = `${prompt}\n\n${words.map((item) => item.text).join("\n\n")}`;
    images = [...images, ...words.flatMap((item) => item.images ?? [])].slice(
      0,
      MAX_IMAGES,
    );

    return { prompt, images };
  }

  /** What the description's files say to one agent: paths it can open, and images for the model. */
  async #descriptionFiles(
    task: Task,
    agent: AgentSnapshot,
  ): Promise<{ lines: string[]; images: readonly InputImage[] }> {
    const files = task.descriptionAttachments;
    if (files.length === 0) return { lines: [], images: [] };
    const handed = await this.#files.handedTo(agent);
    const told = await this.deps.attachments.tell(
      { kind: "task", id: task.id },
      files,
      handed.onThisMachine,
      { machineId: agent.machineId, images: handed.images },
    );
    return {
      lines: [
        files.length === 1
          ? "The description carries this file:"
          : "The description carries these files:",
        ...told.lines,
      ],
      images: told.images,
    };
  }

  /** What the executor is told first: the task, its projects, where it works, and how it reports. */
  #promptOf(task: Task, where: readonly Where[]): string {
    const conversation =
      task.originConversationId === null
        ? undefined
        : this.deps.conversations.get(task.originConversationId);
    return [
      `You are the executor of task #${task.number}, "${task.title}". This is a session of its own: you have no memory of the conversation the task came from, and everything you need is here.`,
      `## The task\n\n${task.description.trim() === "" ? "(no description)" : task.description.trim()}`,
      conversation === undefined
        ? undefined
        : `It came from the conversation "${conversation.name}" (id ${conversation.id}); your result is posted there.`,
      aboutProject(where),
      `## Where you work\n\n${workingInAll(where)}`,
      `## Reporting\n\n${REPORTING}\n- The user may send you messages while you work. A follow-up after you finish starts another run in this session.\n- Merging (opening a pull request) is decided after review: do not merge into the main branch unless the task says to.\n- get_task shows the whole task with its timeline.`,
    ]
      .filter((part) => part !== undefined)
      .join("\n\n");
  }

  /**
   * What a run that continues the task's session is told instead of the brief: the task and the
   * project are already above it, so it is told where the task stands now, that what was said on it
   * follows below, and how to report again. Repeating the brief would only bury the comment it is
   * here for. Nothing below it happens when the host was restarted between the comment and this
   * run — what is left to read is on the task, and it is told to look.
   */
  #carryOnOf(task: Task, where: readonly Where[], hasWords: boolean): string {
    const standing: Record<string, string> = {
      in_review:
        "It is in review: you reported it, and what follows is the user's answer to that — a change " +
        "they want on top of what you did, or the thing you asked them for.",
      blocked:
        "You stopped because you needed the user. What follows is what they said, which may be the " +
        "answer you were waiting for.",
    };
    return [
      `You are the executor of task #${task.number}, "${task.title}", again. This is the session your earlier run worked in: what you read, changed and reported above is your own work, and the task came back to you because something was said on it.`,
      `## Where the task stands\n\n${
        standing[task.status] ??
        `It is [${task.status}] and being worked on: what follows is what people on the task want of it now.`
      }\n\nRead what is above before you read the project again, and do not redo what you already did. get_task shows the whole task with its timeline, including anything changed since you were first briefed.`,
      `## Where you work\n\n${workingInAll(where)}`,
      `## Reporting\n\n${ROUND_REPORTING}\n- Merging (opening a pull request) is decided after review: do not merge into the main branch unless the task says to.`,
      hasWords
        ? "What was said on the task is below."
        : "Nothing was left for you to read below it: open get_task, and answer what its timeline last asked of the task.",
    ].join("\n\n");
  }

  /** The task creator reviews a submitted result if the board's review option is enabled. */
  #reviewBrief(
    task: Task,
    name: string,
    where: readonly Where[],
    carriesOn: boolean,
  ): string {
    const executorId = executorOf(task);
    const executor =
      executorId === null ? undefined : this.deps.agents.get(executorId)?.name;
    return [
      carriesOn
        ? `Review the latest result of task #${task.number}, "${task.title}". Your previous review is above.`
        : `You are ${name}. Review the result of task #${task.number}, "${task.title}", which you created. ${executor ?? "Another agent"} executed the task. Read the work and give feedback.`,
      carriesOn
        ? undefined
        : `## The task\n\n${task.description.trim() === "" ? "(no description)" : task.description.trim()}`,
      `## Where the work is\n\n${workIsAt(where)}. The executor works there too. Leave the work unchanged during review.`,
      `## Answering\n\n- comment_task posts your answer in the task's thread, in your name; the user and the executor read it there. Stop once you have posted your review.\n- If you stop without comment_task, what you said last is posted as your answer.\n- get_task shows the whole task with its timeline.`,
      "What you were asked is below.",
    ]
      .filter((part) => part !== undefined)
      .join("\n\n");
  }
}
