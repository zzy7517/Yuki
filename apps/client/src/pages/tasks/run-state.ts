import type { TaskRunStatus } from "@eta/client-contracts";
import { uiText } from "../../i18n";

/** A message key naming a state. */
type Word = Parameters<typeof uiText>[0];

/** A reading's own words for the states it says otherwise than `words` does. */
type StateWords = Partial<Record<TaskRunStatus, Word>>;

/**
 * Where a run's state is read, which decides the word: `phone` is the run row on a phone's task
 * page, one word beside its clock; `log` is a run's log, and a task's line on a card; `timeline`
 * is a run's row in the activity, where one that has not begun yet says so.
 */
export type RunStateReading = "phone" | "log" | "timeline";

/**
 * What a run's state is called, one row per state: as a run's log says it, and as every reading
 * that does not part with it below says it. A place that names a state asks here rather than
 * writing the words out again, so a run is not named two ways by accident.
 */
const words: Record<TaskRunStatus, Word> = {
  queued: "taskRunQueued",
  starting: "taskRunRunning",
  running: "taskRunRunning",
  completed: "taskRunDone",
  failed: "failed",
  interrupted: "taskRunStopped",
};

/**
 * The two readings that part with `words`: a phone's row says a run is "Completed" where its log
 * says "Done", and a timeline row says "Starting" until the run has something to show.
 */
const own: Partial<Record<RunStateReading, StateWords>> = {
  phone: { completed: "completed" },
  timeline: { starting: "runStarting" },
};

/** A run's state, as the reading that draws it says it. */
export function runStateText(
  state: TaskRunStatus,
  reading: RunStateReading,
): string {
  return uiText(own[reading]?.[state] ?? words[state]);
}
export function isActiveRunStatus(status: TaskRunStatus): boolean {
  return status === "queued" || status === "starting" || status === "running";
}
