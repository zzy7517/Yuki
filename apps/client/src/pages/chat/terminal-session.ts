/**
 * What the workspace's terminal tab needs from the wire, with nothing drawn and nothing asked:
 * joining a replay to the live events without drawing twice, telling an emulator's own answers
 * apart from the person's keys, and picking which terminal to show.
 *
 * Each is a function of what it is given, so each is tried on its own
 * (`terminal-session.test.ts`).
 */
import type { WorkspaceTerminalData } from "@eta/client-contracts";

/**
 * The terminal this app last showed for each binding, so leaving the tab and coming back
 * attaches to the same one. A new run of the app has none and takes the binding's newest open
 * terminal.
 */
export const shownTerminals = new Map<string, string>();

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
  /^(?:\x1B\[[?>=]?[\d;]*\$?[cnRty]|\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)|\x1BP[^\x1B]*\x1B\\)+$/;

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
 * Pick an open terminal from a list, preferring `preferredId` when it is still open. Ended
 * terminals are ignored so a fresh one can be opened instead.
 */
export function pickOpenTerminal(
  terminals: readonly { terminalId: string; open: boolean }[],
  preferredId?: string,
): string | undefined {
  const open = terminals.filter((each) => each.open);
  if (preferredId !== undefined) {
    const preferred = open.find((each) => each.terminalId === preferredId);
    if (preferred !== undefined) return preferred.terminalId;
  }
  return open[0]?.terminalId;
}

/**
 * Slice an output chunk to only the part after `shown` (characters drawn so far). Undefined
 * when the chunk ends where the screen already is — a replayed event, drawn once already.
 */
export function unseenSlice(
  data: WorkspaceTerminalData,
  shown: number,
): { text: string; nextShown: number } | undefined {
  if (data.end <= shown) return undefined;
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
  if (typeof data !== "object" || data === null) return false;
  const candidate = data as Partial<WorkspaceTerminalData>;
  return (
    typeof candidate.text === "string" && typeof candidate.end === "number"
  );
}
