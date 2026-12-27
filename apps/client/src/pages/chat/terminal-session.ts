import type { WorkspaceTerminalData } from "@yuki/client-contracts";

export type TerminalEnded =
  | { reason: "exit"; code: number | null }
  | { reason: "gone" };

/**
 * What an emulator sends back on its own when the output asks it something: device attributes
 * (`ESC [ ? 62 ; 22 c`), a cursor or status report (`ESC [ 24 ; 80 R`, `ESC [ 0 n`), a mode or
 * window report, an OSC or DCS answer. Drawing kept output again asks the same questions again
 * (tmux, htop and vim ask at start), and the program must not get the answers a second time as
 * keys.
 */
const EMULATOR_ANSWER =
  // eslint-disable-next-line no-control-regex -- escape sequences are what it matches
  /^(?:\u001B\[[?>=]?[\d;]*\$?[cnRty]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001BP[^\u001B]*\u001B\\)+$/u;

/** How long after drawing kept output an answer is taken for one to that output. */
export const REPLAY_ANSWERS_MS = 500;

/** Whether `data` is an emulator auto-answer triggered by replaying kept output. */
export function isReplayAnswer(
  data: string,
  replayedAt: number,
  now = Date.now(),
): boolean {
  return now - replayedAt < REPLAY_ANSWERS_MS && EMULATOR_ANSWER.test(data);
}

/**
 * Slice an output chunk to only the part after `shown` (characters drawn so far). Undefined
 * when the chunk ends where the screen already is — a replayed event, drawn once already.
 */
export function unseenSlice(
  data: WorkspaceTerminalData,
  shown: number,
): { text: string; nextShown: number } | undefined {
  if (data.end <= shown) {
    return undefined;
  }
  const start = data.end - data.text.length;
  return {
    text: data.text.slice(Math.max(0, shown - start)),
    nextShown: data.end,
  };
}

/** Size params for a call, only when both dimensions are positive. */
export function sizeParams(
  cols: number,
  rows: number,
): { cols: number; rows: number } | Record<string, never> {
  return cols >= 1 && rows >= 1 ? { cols, rows } : {};
}

/** Type guard for the `data` event payload of `taskWorkspace.terminals.<id>`. */
export function isTerminalData(data: unknown): data is WorkspaceTerminalData {
  if (typeof data !== "object" || data === null) {
    return false;
  }
  const candidate = data as Partial<WorkspaceTerminalData>;
  return (
    typeof candidate.text === "string" && typeof candidate.end === "number"
  );
}
