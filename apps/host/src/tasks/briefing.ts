import type { InputImage } from "@botiverse/oar";
import type { AgentSnapshot } from "../agents";
import { AgentFiles } from "../agent-files";
import { MAX_IMAGES, type Attachments } from "../attachments";
import type { Sessions } from "../sessions";
import { SWARM_COORDINATOR_SKILL } from "../swarms";
import { executorOf, type TaskRecord as Task } from "./store";

/** A message prepared for the runtime. */
export interface Said {
  text: string;

  /** Travel with the words whether steered or held for the next prompt. */
  images?: readonly InputImage[] | undefined;
}

/** The tool schemas describe their arguments. Only the turn boundary
 * and the available way to ask a question belong in the initial brief. */
function reporting(native: boolean, swarm: boolean): string {
  const ask = native
    ? "Use the built-in question tool for decisions. The answer resumes this turn."
    : "For decisions, ask_user pauses the task until the user answers.";
  if (swarm) {
    return `Normal coordination turns keep this task in_progress while Swarm workers run. When all work is landed and verified, close the Swarm and move this task to in_review by calling swarm_post with "[done] <summary>" (no leading @mention) or calling finish_task once with your summary. ${ask}`;
  }
  return `When the work is ready for review, call finish_task once with your summary. ${ask}`;
}

/** One of the projects a task works in, as a run is told of it. */
export interface Where {
  directoryId: string;
  /** The directory's name: the last of its path. */
  name: string;
  /** What the user wrote about the project it is one of, for the agents that work there. */
  description?: string | undefined;
  /** The directory the work is in: the project's directory, or its worktree once a run made one. */
  cwd: string;
  /** The worktree's branch; null in `local`. */
  branch: string | null;
  independent?: boolean;
}

/**
 * Where a run works, in the words it is told.
 */
const workingIn = ({ cwd, branch, independent }: Where): string =>
  independent === true
    ? `You work in ${cwd}, an independent Git repository on branch ${branch}. Commit your work here. Local commits stay in this workspace. Push or open a pull request only when authorized.`
    : branch === null
      ? `You work in the project's directory, ${cwd}, itself: your changes are made in place.`
      : `You work in ${cwd}, a git worktree of the project on the branch ${branch}. Commit your work there; the worktree stays after you finish, for the user to review. The worktree is a new checkout: files the project ignores (node_modules, .env) are not in it, so install whatever the task needs.`;

/**
 * Where a run works when its task works in several directories: a sentence, and then what
 * `workingIn` says of each, a line each. One directory keeps the sentence it has always had.
 */
const workingInAll = (where: readonly Where[]): string => {
  const first = where[0];
  if (first === undefined) {
    return "";
  }
  if (where.length === 1) {
    return workingIn(first);
  }
  const each = where.some((one) => one.independent)
    ? "each in a separate workspace"
    : first.branch === null
      ? "each in a directory of its own"
      : "each in a git worktree of its own";
  const lines = where.map((one) => `- ${one.name} — ${workingIn(one)}`);
  return `This task works in ${where.length} directories, ${each}. Your session starts in the first; go into the others by these paths.\n\n${lines.join("\n")}`;
};
const line = (one: Where): string =>
  `${one.cwd}${one.branch === null ? "" : ` (the branch ${one.branch})`}`;

/**
 * Where the work is, as a reviewer is told: the one directory and its branch, or the
 * directories a line each when the task works in several.
 */
const workIsAt = (where: readonly Where[]): string => {
  const first = where[0];
  if (first === undefined) {
    return "";
  }
  if (where.length === 1) {
    return line(first);
  }
  const paths = where.map((one) => `- ${one.name} — ${line(one)}`).join("\n");
  return `This task works in ${where.length} directories. Your session starts in the first; the others are reached by their paths.\n\n${paths}`;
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
  if (told.length === 0) {
    return undefined;
  }
  const one = told[0]!;
  if (told.length === 1 && where.length === 1) {
    return `## The project\n\nThe user's own description of the project you are working in, written for the agents that take its tasks:\n\n${one.description!.trim()}`;
  }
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
      takesImages: (runtimeId, machineId, sessionId) =>
        deps.sessions.takesImages(runtimeId, machineId, sessionId),
    });
  }

  async initial(
    task: Task,
    agent: AgentSnapshot,
    where: readonly Where[],
    reviewing: boolean,
    carriesOn: boolean,
    words: readonly Said[],
    native: boolean,
    options?: {
      sessionId?: string | null | undefined;
      images?: boolean | undefined;
      swarmCoordinatorSkill?: boolean | undefined;
    },
  ): Promise<{ prompt: string; images: InputImage[] }> {
    // A continuing session already has its task and worktree instructions.
    // After a restart the queue can outlive the in-memory message list.
    let prompt = "";
    if (reviewing) {
      prompt = this.#reviewBrief(task, agent.name, where, carriesOn);
    } else if (!carriesOn) {
      prompt = this.#promptOf(task, where, native);
    } else if (words.length === 0) {
      prompt =
        "Open get_task and answer the latest request on the task timeline.";
    }

    const swarmSkill =
      !reviewing &&
      task.executionMode === "swarm" &&
      options?.swarmCoordinatorSkill === true
        ? `## Swarm Coordinator Mode\n\n${SWARM_COORDINATOR_SKILL}`
        : undefined;

    let images: InputImage[] = [];
    if (!carriesOn && task.descriptionAttachments.length > 0) {
      const files = await this.#descriptionFiles(task, agent, options);
      if (files.lines.length > 0) {
        prompt = `${prompt}\n\n${files.lines.join("\n")}`;
      }
      images = [...files.images];
    }
    // A later run can change the lockfile even if the initial checkout was current.
    const layers = where.filter((one) => one.independent).map((one) => one.cwd);
    const dependencyNotice =
      layers.length === 0
        ? undefined
        : `LayerFS workspaces: ${layers.join(", ")}. Do not run pnpm install or delete node_modules there. If dependencies change, test a copy of your changes in a temporary checkout on a regular filesystem.`;
    prompt = [
      prompt,
      swarmSkill,
      dependencyNotice,
      ...words.map((item) => item.text),
    ]
      .filter(Boolean)
      .join("\n\n");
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
    options?: {
      sessionId?: string | null | undefined;
      images?: boolean | undefined;
    },
  ): Promise<{ lines: string[]; images: readonly InputImage[] }> {
    const files = task.descriptionAttachments;
    if (files.length === 0) {
      return { lines: [], images: [] };
    }
    const handed = await this.#files.handedTo(agent, options);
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
  #promptOf(task: Task, where: readonly Where[], native: boolean): string {
    const conversation =
      task.originConversationId === null
        ? undefined
        : this.deps.conversations.get(task.originConversationId);
    return [
      `Task #${task.number} "${task.title}"`,
      `## The task\n\n${task.description.trim() === "" ? "(no description)" : task.description.trim()}`,
      conversation === undefined
        ? undefined
        : `Source chat: "${conversation.name}" (${conversation.id}).`,
      aboutProject(where),
      task.layerMachineId !== undefined && task.layerMachineId !== ""
        ? `## Where you work\n\n${workIsAt(where)} is a private task directory. Keep the build and permanent installation outside this directory and all project checkouts. Ask the user before choosing either location.`
        : `## Where you work\n\n${workingInAll(where)}`,
      `## Reporting\n\n${reporting(native, task.executionMode === "swarm")}\nDo not merge into main unless explicitly requested.`,
    ]
      .filter((part) => part !== undefined)
      .join("\n\n");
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
