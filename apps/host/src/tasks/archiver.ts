/*
 * The board settings live in `settings.ts`; the writes that keep the settings are one
 * transaction; and the timer can be left off for a test, which then hands in the time (`now`).
 */
/**
 * The host's own tidying of the board: done and cancelled tasks that have been quiet for a while
 * are archived (`TaskBoard.archiveStale` says which), once when the host starts, every hour after,
 * and as soon as the setting changes (a shorter wait may have made tasks due now; `index.ts` calls
 * `sweep()` for that). How long "a while" is, or never, is the
 * user's setting, kept with the host's others.
 *
 * The board's other settings are kept here too, as the page reads and writes them all together.
 * Only archiving acts on them here: `reactToResults`, `autoAnswerAsks`, `createTasksDirectly` and
 * `draftTimeout` are read where they act, by runs, agents' questions and proposals
 * (`runner.ts`, `questions.ts`, `proposals.ts`).
 */
import type {
  DefaultBugReviewer,
  TaskBoardSettings,
  TaskDraftTimeout,
  TaskDispatchTiersConfig,
} from "@yuki/client-contracts";
import type { Agents } from "../agents";
import type { Settings } from "../settings";
import type { DepsTidy } from "@yuki/reposcan";
import type { TaskBoard } from "./board";
import type { TaskQuestions } from "./questions";
import {
  DEFAULT_TASK_ARCHIVE_DAYS,
  isTaskDispatchTiers,
  TASK_DISPATCH_TIERS,
  TASK_ARCHIVE_DAYS,
  TASK_DRAFT_TIMEOUT_ACTIONS,
  TASK_DRAFT_TIMEOUT_MINUTES,
} from "@yuki/client-contracts";

/** The setting's key: a number of days from `TASK_ARCHIVE_DAYS`, or null for never. */
const ARCHIVE_AFTER_SETTING = "tasks.archiveAfterDays";

/** The setting's key: whether `finish_task` wakes the task's maker (a boolean; off when never set). */
const REACT_TO_RESULTS_SETTING = "tasks.reactToResults";
/** The setting's key: true lets a task's maker answer its executor's questions first; off by default. */
const AUTO_ANSWER_ASKS_SETTING = "tasks.autoAnswerAsks";
/**
 * The setting's key: whether an agent's proposal becomes a task at once, with no draft to confirm
 * (a boolean; off when never set, which is the draft the user still decides).
 */
const CREATE_TASKS_DIRECTLY_SETTING = "tasks.createTasksDirectly";
/** The setting's key: a `TaskDraftTimeout`; off, 10 minutes, discard when never set. */
const DRAFT_TIMEOUT_SETTING = "tasks.draftTimeout";

const DISPATCH_TIERS_SETTING = "tasks.dispatchTiers";

export function dispatchTiers(
  settings: Pick<Settings, "get">,
): TaskDispatchTiersConfig {
  const stored = settings.get(DISPATCH_TIERS_SETTING);
  return isTaskDispatchTiers(stored) ? stored : {};
}

const DEFAULT_REVIEWER_SETTING = "tasks.defaultBugReviewer";

function isReviewer(value: unknown): value is DefaultBugReviewer {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 1)
    return false;
  if ("agentId" in value)
    return typeof value.agentId === "string" && !!value.agentId.trim();
  return (
    "tier" in value && TASK_DISPATCH_TIERS.some((tier) => tier === value.tier)
  );
}

export function defaultBugReviewer(
  settings: Pick<Settings, "get">,
): DefaultBugReviewer | null {
  const value = settings.get(DEFAULT_REVIEWER_SETTING);
  return isReviewer(value) ? value : null;
}

const HOUR = 60 * 60 * 1000;

const DEFAULT_DRAFT_TIMEOUT: TaskDraftTimeout = {
  enabled: false,
  minutes: TASK_DRAFT_TIMEOUT_MINUTES.default,
  action: "discard",
};

const isMinutes = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= TASK_DRAFT_TIMEOUT_MINUTES.min &&
  value <= TASK_DRAFT_TIMEOUT_MINUTES.max;

const isAction = (value: unknown): value is TaskDraftTimeout["action"] =>
  (TASK_DRAFT_TIMEOUT_ACTIONS as readonly unknown[]).includes(value);

/** The draft timeout as stored; each field that is unreadable is its default. */
function draftTimeoutOf(stored: unknown): TaskDraftTimeout {
  const raw =
    typeof stored === "object" && stored !== null
      ? (stored as Record<string, unknown>)
      : {};
  return {
    enabled: raw.enabled === true,
    minutes: isMinutes(raw.minutes)
      ? raw.minutes
      : DEFAULT_DRAFT_TIMEOUT.minutes,
    action: isAction(raw.action) ? raw.action : DEFAULT_DRAFT_TIMEOUT.action,
  };
}

/** What a caller sent for the draft timeout, checked field by field over what is kept. */
function checkedDraftTimeout(
  current: TaskDraftTimeout,
  input: unknown,
): TaskDraftTimeout {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new Error("draftTimeout is an object of enabled, minutes and action");
  const raw = input as Record<string, unknown>;
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean")
    throw new Error(
      `draftTimeout.enabled is true or false, not ${JSON.stringify(raw.enabled)}`,
    );
  if (raw.minutes !== undefined && !isMinutes(raw.minutes))
    throw new Error(
      `draftTimeout.minutes is a whole number from ${TASK_DRAFT_TIMEOUT_MINUTES.min} to ${TASK_DRAFT_TIMEOUT_MINUTES.max}, not ${JSON.stringify(raw.minutes)}`,
    );
  if (raw.action !== undefined && !isAction(raw.action))
    throw new Error(
      `draftTimeout.action is one of ${TASK_DRAFT_TIMEOUT_ACTIONS.join(", ")}, not ${JSON.stringify(raw.action)}`,
    );
  return {
    enabled: raw.enabled ?? current.enabled,
    minutes: raw.minutes ?? current.minutes,
    action: raw.action ?? current.action,
  };
}

/** The board's settings as stored; anything unreadable is the default. */
export function boardSettings(
  settings: Pick<Settings, "get"> & Partial<Pick<Settings, "has">>,
): TaskBoardSettings {
  const stored = settings.get(ARCHIVE_AFTER_SETTING);
  const hasStoredKey =
    typeof settings.has === "function"
      ? settings.has(ARCHIVE_AFTER_SETTING)
      : stored !== undefined;
  const reactToResults = settings.get(REACT_TO_RESULTS_SETTING) === true;
  const autoAnswerAsks = settings.get(AUTO_ANSWER_ASKS_SETTING) === true;
  const createTasksDirectly =
    settings.get(CREATE_TASKS_DIRECTLY_SETTING) === true;
  const draftTimeout = draftTimeoutOf(settings.get(DRAFT_TIMEOUT_SETTING));
  // Never configured uses the default. Null or unreadable disables archiving.
  const archiveAfterDays =
    TASK_ARCHIVE_DAYS.find((days) => days === stored) ??
    (hasStoredKey || stored === null ? null : DEFAULT_TASK_ARCHIVE_DAYS);
  return {
    archiveAfterDays,
    reactToResults,
    autoAnswerAsks,
    createTasksDirectly,
    dispatchTiers: dispatchTiers(settings),
    defaultBugReviewer: defaultBugReviewer(settings),
    draftTimeout,
  };
}

/**
 * Whether an agent's proposal becomes the task at once, as the setting stands now: what a
 * `draft_task` call reads each time it is made, so a change in the settings is in effect for the
 * next call and no session has to be opened again.
 */
export function createTasksDirectly(settings: Pick<Settings, "get">): boolean {
  return settings.get(CREATE_TASKS_DIRECTLY_SETTING) === true;
}

/**
 * Check and keep what a caller asked for; a value the setting does not offer is refused. The
 * writes are one transaction, so a failure halfway leaves all settings as they were.
 */
export function saveBoardSettings(
  settings: Pick<Settings, "get" | "set" | "transaction">,
  agents: Pick<Agents, "require">,
  input: {
    archiveAfterDays?: unknown;
    reactToResults?: unknown;
    autoAnswerAsks?: unknown;
    createTasksDirectly?: unknown;
    draftTimeout?: unknown;
    dispatchTiers?: unknown;
    defaultBugReviewer?: unknown;
  },
): TaskBoardSettings {
  // Everything is checked before anything is kept, so a refused call changes nothing.
  const draftTimeout =
    input.draftTimeout === undefined
      ? undefined
      : checkedDraftTimeout(
          draftTimeoutOf(settings.get(DRAFT_TIMEOUT_SETTING)),
          input.draftTimeout,
        );
  if (
    input.reactToResults !== undefined &&
    typeof input.reactToResults !== "boolean"
  )
    throw new Error(
      `reactToResults is true or false, not ${JSON.stringify(input.reactToResults)}`,
    );
  if (
    input.autoAnswerAsks !== undefined &&
    typeof input.autoAnswerAsks !== "boolean"
  )
    throw new Error(
      `autoAnswerAsks is true or false, not ${JSON.stringify(input.autoAnswerAsks)}`,
    );
  if (
    input.createTasksDirectly !== undefined &&
    typeof input.createTasksDirectly !== "boolean"
  )
    throw new Error(
      `createTasksDirectly is true or false, not ${JSON.stringify(input.createTasksDirectly)}`,
    );
  const tiers = input.dispatchTiers;
  if (tiers !== undefined && !isTaskDispatchTiers(tiers)) {
    throw new Error(
      "dispatchTiers must map task tiers to lists of valid runtime, model and thinkingLevel choices",
    );
  }
  const reviewer = input.defaultBugReviewer;
  if (reviewer != null) {
    if (!isReviewer(reviewer))
      throw new Error("Choose one default bug reviewer");
    if ("agentId" in reviewer && agents.require(reviewer.agentId).systemRole)
      throw new Error("Choose an ordinary reviewer");
    if (
      "tier" in reviewer &&
      !(tiers ?? dispatchTiers(settings))[reviewer.tier]?.length
    )
      throw new Error("Choose a configured review tier");
  }
  const days = input.archiveAfterDays;
  if (
    days !== undefined &&
    days !== null &&
    !(TASK_ARCHIVE_DAYS as readonly unknown[]).includes(days)
  )
    throw new Error(
      `archiveAfterDays is one of ${TASK_ARCHIVE_DAYS.join(", ")} or null, not ${JSON.stringify(days)}`,
    );
  return settings.transaction(() => {
    if (tiers !== undefined) {
      settings.set(DISPATCH_TIERS_SETTING, tiers);
      const previous = defaultBugReviewer(settings);
      if (previous && "tier" in previous && !tiers[previous.tier]?.length)
        settings.set(DEFAULT_REVIEWER_SETTING, null);
    }
    if (reviewer !== undefined)
      settings.set(DEFAULT_REVIEWER_SETTING, reviewer);
    if (days !== undefined) settings.set(ARCHIVE_AFTER_SETTING, days);
    if (input.reactToResults !== undefined)
      settings.set(REACT_TO_RESULTS_SETTING, input.reactToResults);
    if (input.autoAnswerAsks !== undefined)
      settings.set(AUTO_ANSWER_ASKS_SETTING, input.autoAnswerAsks);
    if (input.createTasksDirectly !== undefined)
      settings.set(CREATE_TASKS_DIRECTLY_SETTING, input.createTasksDirectly);
    if (draftTimeout !== undefined)
      settings.set(DRAFT_TIMEOUT_SETTING, draftTimeout);
    return boardSettings(settings);
  });
}

interface TaskArchiverDeps {
  board: Pick<TaskBoard, "archiveStale">;
  /** The questions that are over, which are taken away with the same tidy (`questions.ts`). */
  questions: Pick<TaskQuestions, "prune">;
  /**
   * The dependencies kept for the tasks after this one (`deps.ts`), taken away when nothing has
   * cloned them for long enough. Tidy's own kind of thing, and over the same clock: what it takes
   * away is a copy of an install, and the lockfile it was made from is what says it can be made
   * again.
   */
  keptDeps?: Pick<DepsTidy, "evict">;
  settings: Pick<Settings, "get">;
  /** False leaves the hourly look off, and the one at startup: a change of the settings is then what makes it look. */
  timer?: boolean;
  now?: () => number;
  warn?: (message: string) => void;
}

export class TaskArchiver {
  readonly #deps: TaskArchiverDeps;
  #interval: ReturnType<typeof setInterval> | undefined;

  constructor(deps: TaskArchiverDeps) {
    this.#deps = deps;
  }

  /** Look now, and every hour until `stop`; a clock left off (`timer: false`) looks never here. */
  start(): void {
    if (this.#deps.timer === false || this.#interval !== undefined) return;
    this.sweep();
    this.#interval = setInterval(() => this.sweep(), HOUR);
    // An hourly tidy is no reason for a process to stay up.
    (this.#interval as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.#interval !== undefined) clearInterval(this.#interval);
    this.#interval = undefined;
  }

  /**
   * Archive what is due now, as the setting says; the ids it archived. The questions that were
   * answered or cancelled a month ago go first: they are tidied whether or not tasks are archived
   * at all, so this is before the setting is read.
   */
  sweep(): string[] {
    const now = this.#deps.now?.() ?? Date.now();
    try {
      this.#deps.questions.prune(now);
    } catch (error) {
      this.#deps.warn?.(
        `[tasks] taking away questions that are over failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // The dependencies kept for the tasks after this one go the same way, and are asked of every
    // sweep: a tree nothing asks for is not a thing the setting about archiving says anything of.
    if (this.#deps.keptDeps !== undefined) {
      // A sweep that cannot ask about kept dependencies says so, as its own operations do.
      void this.#deps.keptDeps
        .evict(now)
        .catch((error: unknown) =>
          this.#deps.warn?.(
            `[tasks] evicting kept dependencies failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        );
    }
    const { archiveAfterDays } = boardSettings(this.#deps.settings);
    if (archiveAfterDays === null) return [];
    try {
      return this.#deps.board.archiveStale(archiveAfterDays, now);
    } catch (error) {
      this.#deps.warn?.(
        `[tasks] archiving quiet tasks failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }
}
