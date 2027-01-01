import { WireError } from "@yuki/client-transport";
import { uiText } from "../i18n";
import {
  machineRefusal,
  machineRefusalText,
  type RefusalNames,
} from "./machine-refusal";

import { leaderRefusal, leaderRefusalText } from "./leader-refusal";
import { promptRefusalCode, promptRefusalText } from "./prompt-refusal";
import { skillRefusal, skillRefusalText } from "./skill-refusal";

// What the user reads when something fails (#378): never the raw message ("connection closed",
// "not connected", ECONNRESET, a status code, a stack). The raw text goes to the console and is
// kept as the problem's detail (Details in an empty state, the global error bar's Details).

/** The raw text of a failure, as it came: for the console and Details only. */
export function problemDetail(problem: unknown): string {
  if (problem === undefined || problem === null || problem === "") {
    return "";
  }
  if (problem instanceof Error) {
    return problem.message || problem.name;
  }
  return String(problem);
}

/** Text a host or a runtime wrote for people: a sentence, not a code, a stack or a dump. */
function readable(text: string): boolean {
  if (
    text.length > 240 ||
    text.includes("\n") ||
    /^(?:not connected|connection (?:closed|lost|refused|reset)|socket hang up|fetch failed|failed to fetch)$/iu.test(
      text.trim(),
    )
  ) {
    return false;
  }
  if (/\b(?:E[A-Z]{3,}|[A-Za-z]*Error|undefined|null|NaN)\b/u.test(text)) {
    return false;
  }
  if (
    /(?:^|\s)at\s.+:\d+|[{}[\]<>]|\bHTTP\s?\d{3}\b|\b[45]\d\d\b/u.test(text)
  ) {
    return false;
  }
  if (/[\u3400-\u9FFF]/u.test(text)) {
    return true;
  }
  // A host's own words ("disk full", "the plugin name is taken"): starting with a letter and more
  // than one word. A lone token ("boom", "EACCES") reads as a code.
  return /^\p{L}/u.test(text.trim()) && text.trim().split(/\s+/u).length >= 2;
}

/**
 * The host's own sentence in a failure, where what it wrote reads as one (git's words under a
 * refusal); nothing for a code, a stack or a dump.
 */
export function hostSentence(problem: unknown): string | undefined {
  const raw = problemDetail(problem);
  return raw !== "" && readable(raw) ? raw : undefined;
}

/** Whether the failure is the connection's: no host to ask, or it went away mid-call. */
function offlineProblem(problem: unknown): boolean {
  if (problem instanceof WireError) {
    return problem.code === "disconnected";
  }
  const text = problemDetail(problem);
  return /not connected|connection (?:closed|lost|refused|reset)|socket|ECONN|ENOTCONN|EPIPE|network|fetch failed|failed to fetch|connect to a yuki host first/iu.test(
    text,
  );
}

/** Whether the failure is a wait that ran out. */
function timeoutProblem(problem: unknown): boolean {
  if (problem instanceof WireError && problem.code === "timeout") {
    return true;
  }
  return /timed? ?out|ETIMEDOUT|deadline/iu.test(problemDetail(problem));
}

/**
 * A failure in the user's words: the connection, a wait that ran out, a host's own sentence as it
 * wrote it, or a plain "it did not go through" for a code, a stack or anything else raw. The
 * third phase's refusals of another machine, and the skill library's, are said by their code,
 * with the names `names` has. Where a failure is caught, `logProblem` keeps the raw text in the
 * console.
 */
export function problemText(
  problem: unknown,
  names: RefusalNames = {},
): string {
  if (problem instanceof WireError && problem.problem !== undefined) {
    switch (problem.problem.code) {
      case "no_lan_network":
        return uiText("relayNoLan");
      case "local_relay_failed":
        return uiText("relayStartFailed");
      case "relay_not_connected":
        return uiText("relayPairRequiresConnection");
      case "task_subtasks_changed":
        return uiText("taskSubtasksChanged");
      case "runtime_id_taken":
        return uiText("runtimeIdTaken");
      case "runtime_create_unsupported":
        return uiText("runtimeDaemonUpdate");
    }
  }
  const raw = problemDetail(problem);
  if (raw === "") {
    return "";
  }
  const refused = machineRefusalText(problem, names);
  if (refused !== undefined) {
    return refused;
  }
  const ofLeader = leaderRefusalText(problem, names);
  if (ofLeader !== undefined) {
    return ofLeader;
  }
  const ofPrompts = promptRefusalText(problem);
  if (ofPrompts !== undefined) {
    return ofPrompts;
  }
  const ofSkills = skillRefusalText(problem);
  if (ofSkills !== undefined) {
    return ofSkills;
  }
  if (offlineProblem(problem)) {
    return uiText("problemOffline");
  }
  if (timeoutProblem(problem)) {
    return uiText("problemTimeout");
  }
  return readable(raw) ? raw : uiText("problemOther");
}

/** Whether `problemText` says something other than the raw text: Details then has the original. */
export function problemHasDetail(problem: unknown): boolean {
  const raw = problemDetail(problem);
  return (
    raw !== "" &&
    (machineRefusal(problem) !== undefined ||
      leaderRefusal(problem) !== undefined ||
      promptRefusalCode(problem) !== undefined ||
      skillRefusal(problem) !== undefined ||
      offlineProblem(problem) ||
      timeoutProblem(problem) ||
      !readable(raw))
  );
}

/** Keep a failure's raw text where a developer looks for it (the console and dev log). */
export function logProblem(problem: unknown): void {
  const raw = problemDetail(problem);
  if (raw) {
    console.warn("[yuki]", raw);
  }
}

/**
 * Only what adds to a reason already shown ("The run failed."): the host's own words, or the
 * connection or a timeout; nothing for a raw code, which goes to the console instead.
 */
export function problemReason(
  problem: unknown,
  names: RefusalNames = {},
): string {
  if (!problemHasDetail(problem)) {
    return problemText(problem, names);
  }
  const refused = machineRefusalText(problem, names);
  if (refused !== undefined) {
    logProblem(problem);
    return refused;
  }
  const ofSkills = skillRefusalText(problem);
  if (ofSkills !== undefined) {
    logProblem(problem);
    return ofSkills;
  }
  const ofLeader = leaderRefusalText(problem, names);
  if (ofLeader !== undefined) {
    logProblem(problem);
    return ofLeader;
  }
  const ofPrompts = promptRefusalText(problem);
  if (ofPrompts !== undefined) {
    logProblem(problem);
    return ofPrompts;
  }
  logProblem(problem);
  const raw = problemDetail(problem);
  return readable(raw) || offlineProblem(problem) || timeoutProblem(problem)
    ? problemText(problem)
    : "";
}
