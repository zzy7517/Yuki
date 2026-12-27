/**
 * What the host asked the helper to do and has not heard the end of, kept in a small file under
 * the data directory. The bridge de-duplicates a replayed tool call by a key that has a counter
 * in it which changes with the CLI's MCP process, and its receipt is written only after a call
 * returns; neither reaches a tool handler. So a call the host sent and did not see answered
 * (the host restarted between the two) can come back as a new call, and the same button is
 * pressed twice. The rule is the repo's (`postmortem/026`): what was sent and not confirmed is
 * unknown, and is not sent again.
 *
 * The host remembers each action by (session, tool, arguments). A call with the same key whose
 * action never completed, begun within the last minute, is such a replay: it is sent with the
 * first action's `actionId`, and the helper's own action log says whether to answer with the
 * earlier result or `duplicate_action` (the earlier one may have landed; it was not repeated).
 * Anything else is a new action with a new id: the same button pressed twice in a minute, the
 * first time heard back, is two presses.
 *
 * The file is written synchronously before the request goes out: an intent that is not on disk
 * when the host dies might as well not exist. One that cannot be written stops the action.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { messageOf } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import { parseJson } from "./protocol";

/** How long after it began a call with the same key counts as a replay of it. */
export const INTENT_REPLAY_WINDOW_MS = 60_000;

interface IntentRow {
  key: string;
  actionId: string;
  startedAt: number;
  completed: boolean;
}

/** The file's shape. Anything else on disk is unknown, not empty. */
interface IntentFile {
  version: 1;
  intents: IntentRow[];
}

/** What `begin` decided: the id to send, and whether it is one sent before. */
export interface Intent {
  readonly actionId: string;
  readonly replayed: boolean;
}

const quiet = (): void => {};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function rowOf(value: unknown): IntentRow | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const { key, actionId, startedAt, completed } = value;
  if (
    typeof key !== "string" ||
    typeof actionId !== "string" ||
    typeof startedAt !== "number" ||
    typeof completed !== "boolean"
  ) {
    return undefined;
  }
  return { key, actionId, startedAt, completed };
}

/** The file as it was written, or undefined for anything that is not it. */
export function parseIntents(text: string): IntentRow[] | undefined {
  const parsed = parseJson(text);
  if (
    !isObject(parsed) ||
    parsed.version !== 1 ||
    !Array.isArray(parsed.intents)
  ) {
    return undefined;
  }
  const rows: IntentRow[] = [];
  for (const one of parsed.intents) {
    const row = rowOf(one);
    if (row === undefined) {
      return undefined;
    }
    rows.push(row);
  }
  return rows;
}

export class Intents {
  readonly #file: string;
  readonly #now: () => number;
  readonly #warn: (message: string) => void;
  readonly #newId: () => string;
  readonly #rows = new Map<string, IntentRow>();
  /**
   * While the file could not be read, no action goes out: an intent may be in flight that this
   * process cannot see. That is true only for as long as a replay could be one, so the block
   * ends with the window; the unreadable file is moved aside, kept.
   */
  #blockedUntil: number | null = null;

  constructor(
    file: string,
    options: {
      readonly now?: (() => number) | undefined;
      readonly warn?: ((message: string) => void) | undefined;
      /** How a new action's id is made; a UUID otherwise. */
      readonly newId?: (() => string) | undefined;
    } = {},
  ) {
    this.#file = file;
    this.#now = options.now ?? Date.now;
    this.#warn = options.warn ?? quiet;
    this.#newId = options.newId ?? ((): string => crypto.randomUUID());
    this.#load();
  }

  #load(): void {
    const text = this.#read();
    if (text === undefined) {
      return;
    }
    const rows = parseIntents(text);
    if (rows === undefined) {
      this.#unknown("the file is not what this host writes");
      return;
    }
    for (const row of rows) {
      this.#rows.set(row.key, row);
    }
    this.#sweep();
  }

  /**
   * The file's text; nothing when there is no file (nothing begun), or when it could not be
   * read, which is said and stops actions for a while.
   */
  #read(): string | undefined {
    try {
      return readFileSync(this.#file, "utf8");
    } catch (error) {
      // Anything but its absence (no permission, a directory) is unknown.
      if (codeOf(error) !== "ENOENT") {
        this.#unknown(messageOf(error));
      }
      return undefined;
    }
  }

  #unknown(why: string): void {
    this.#rows.clear();
    this.#blockedUntil = this.#now() + INTENT_REPLAY_WINDOW_MS;
    try {
      renameSync(this.#file, `${this.#file}.unreadable`);
    } catch {
      // Left where it is: the next write fails and says so, which also stops the action.
    }
    this.#warn(
      `[computer-use] the action intents could not be read (${why}); no action for a minute`,
    );
  }

  /** Forget what can no longer be replayed, so the file stays small. */
  #sweep(): void {
    const before = this.#now() - INTENT_REPLAY_WINDOW_MS;
    for (const [key, row] of this.#rows) {
      if (row.completed || row.startedAt < before) {
        this.#rows.delete(key);
      }
    }
  }

  /** The file as it stands, whole. Throws when it cannot be written. */
  #write(): void {
    this.#sweep();
    const file: IntentFile = { version: 1, intents: [...this.#rows.values()] };
    const text = `${JSON.stringify(file)}\n`;
    const temporary = `${this.#file}.tmp`;
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, this.#file);
  }

  /**
   * The id to send an action under. The same key, not completed, begun within the window, is a
   * replay and takes the first id; otherwise this is a new action. Refuses while the file is
   * unknown, and when the new intent cannot be kept.
   */
  begin(key: string): Intent {
    const now = this.#now();
    if (this.#blockedUntil !== null) {
      if (now < this.#blockedUntil) {
        throw new Refusal(
          "intents_unknown",
          "The record of actions sent could not be read, so nothing more is sent for a minute. Tell the user; do not retry.",
        );
      }
      this.#blockedUntil = null;
    }
    const existing = this.#rows.get(key);
    if (
      existing !== undefined &&
      !existing.completed &&
      now - existing.startedAt <= INTENT_REPLAY_WINDOW_MS
    ) {
      return { actionId: existing.actionId, replayed: true };
    }
    const actionId = this.#newId();
    this.#rows.set(key, { key, actionId, startedAt: now, completed: false });
    try {
      this.#write();
    } catch (error) {
      this.#rows.delete(key);
      throw new Refusal(
        "intents_unwritable",
        `The action could not be recorded before being sent, so it was not sent (${messageOf(error)}). Tell the user.`,
      );
    }
    return { actionId, replayed: false };
  }

  /**
   * The helper answered: written at once, since the host may stop any time after this and the
   * answer is what makes a later call a new action. One that cannot be written is said and left:
   * the intent then ages out of the window, and a replay inside it is the helper's to catch.
   */
  complete(key: string, actionId: string): void {
    const row = this.#rows.get(key);
    if (row === undefined || row.actionId !== actionId) {
      return;
    }
    row.completed = true;
    try {
      this.#write();
    } catch (error) {
      this.#warn(
        `[computer-use] a finished action could not be recorded: ${messageOf(error)}`,
      );
    }
  }
}

function codeOf(error: unknown): unknown {
  return isObject(error) ? error.code : undefined;
}
