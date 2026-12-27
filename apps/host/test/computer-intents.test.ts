/**
 * The record of actions sent (`src/computer/intents.ts`): what makes a replayed tool call safe.
 * A call the host sent and did not see answered can come back after a restart as a new call;
 * with the record, it goes out under the first action's id and the helper's log says what became
 * of it. Without it the same button is pressed twice.
 */
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Intents,
  INTENT_REPLAY_WINDOW_MS,
  parseIntents,
} from "../src/computer/intents";
import { scratch, defined } from "./computer-fixture";

const KEY = "session-1\u0000computer_click\u0000abc";

function onScratch(): { dir: string; file: string } {
  const dir = scratch();
  mkdirSync(join(dir, "computer-use"), { recursive: true });
  return { dir, file: join(dir, "computer-use", "intents.json") };
}

describe("the record of actions sent", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives a new action a new id, and writes it down before it goes", () => {
    const { dir, file } = onScratch();
    dirs.push(dir);
    const intents = new Intents(file);
    const first = intents.begin(KEY);
    expect(first.replayed).toBe(false);
    // On disk before the request: an intent that is not there when the host dies might as well not be.
    expect(readFileSync(file, "utf8")).toContain(first.actionId);
    const second = intents.begin("another-key");
    expect(second.actionId).not.toBe(first.actionId);
    intents.complete(KEY, first.actionId);
    // What is completed can no longer be replayed, so it is not kept.
    const kept = defined(parseIntents(readFileSync(file, "utf8")));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({
      key: "another-key",
      actionId: second.actionId,
      completed: false,
    });
    expect(typeof kept[0]?.startedAt).toBe("number");
  });

  it("sends a replay with the same id: the action was begun and the host restarted before it was heard", () => {
    const { dir, file } = onScratch();
    dirs.push(dir);
    const before = new Intents(file);
    const sent = before.begin(KEY);
    // The host stops here: no answer came, nothing was completed.
    const after = new Intents(file);
    const replay = after.begin(KEY);
    expect(replay).toEqual({ actionId: sent.actionId, replayed: true });
  });

  it("makes the same button pressed twice, the first time heard back, two actions", () => {
    const { dir, file } = onScratch();
    dirs.push(dir);
    const intents = new Intents(file);
    const first = intents.begin(KEY);
    intents.complete(KEY, first.actionId);
    const second = intents.begin(KEY);
    expect(second.replayed).toBe(false);
    expect(second.actionId).not.toBe(first.actionId);
    // And a completed replay (one that went out twice and was answered) is over too.
    intents.complete(KEY, second.actionId);
    const third = new Intents(file).begin(KEY);
    expect(third.actionId).not.toBe(second.actionId);
  });

  it("stops treating a call as a replay once the window has passed", () => {
    const { dir, file } = onScratch();
    dirs.push(dir);
    let now = 1_000_000;
    const clock = (): number => now;
    const sent = new Intents(file, { now: clock }).begin(KEY);
    now += INTENT_REPLAY_WINDOW_MS;
    expect(new Intents(file, { now: clock }).begin(KEY)).toEqual({
      actionId: sent.actionId,
      replayed: true,
    });
    now += 1;
    const late = new Intents(file, { now: clock }).begin(KEY);
    expect(late.replayed).toBe(false);
    expect(late.actionId).not.toBe(sent.actionId);
  });

  it("forgets what can no longer be replayed, so the file stays small", () => {
    const { dir, file } = onScratch();
    dirs.push(dir);
    let now = 5_000_000;
    const intents = new Intents(file, { now: () => now });
    for (let index = 0; index < 50; index++) {
      intents.begin(`key-${String(index)}`);
    }
    now += INTENT_REPLAY_WINDOW_MS + 1;
    intents.begin("fresh");
    expect(parseIntents(readFileSync(file, "utf8"))).toHaveLength(1);
  });

  it("refuses every action for a minute when the record cannot be read, and keeps what it could not", () => {
    const { dir, file } = onScratch();
    dirs.push(dir);
    writeFileSync(file, "{not json");
    let now = 10_000_000;
    const warn = vi.fn((): void => undefined);
    const intents = new Intents(file, { now: () => now, warn });
    expect(() => intents.begin(KEY)).toThrow(
      expect.objectContaining({ problem: { code: "intents_unknown" } }),
    );
    expect(warn).toHaveBeenCalled();
    // Moved aside, not deleted: what was in it may still be read.
    expect(readFileSync(`${file}.unreadable`, "utf8")).toBe("{not json");
    now += INTENT_REPLAY_WINDOW_MS;
    // After the window nothing in it could be a replay any more, so the host goes on.
    expect(intents.begin(KEY).replayed).toBe(false);
  });

  it("reads a file of another shape as unknown too, and one that is not there as nothing", () => {
    const { dir, file } = onScratch();
    dirs.push(dir);
    writeFileSync(file, JSON.stringify({ version: 2, intents: [] }));
    expect(() => new Intents(file).begin(KEY)).toThrow(/could not be read/u);
    writeFileSync(
      file,
      JSON.stringify({ version: 1, intents: [{ key: "k", actionId: "a" }] }),
    );
    expect(() => new Intents(file).begin(KEY)).toThrow(/could not be read/u);
    expect(parseIntents("")).toBeUndefined();
    const fresh = join(dir, "elsewhere.json");
    expect(new Intents(fresh).begin(KEY).replayed).toBe(false);
  });

  it("does not send an action it could not record", () => {
    const { dir, file } = onScratch();
    dirs.push(dir);
    const intents = new Intents(file);
    chmodSync(join(dir, "computer-use"), 0o500);
    try {
      expect(() => intents.begin(KEY)).toThrow(
        expect.objectContaining({ problem: { code: "intents_unwritable" } }),
      );
      // Nothing is kept in memory either: a later call is not a replay of what never went.
      chmodSync(join(dir, "computer-use"), 0o700);
      expect(intents.begin(KEY).replayed).toBe(false);
    } finally {
      chmodSync(join(dir, "computer-use"), 0o700);
    }
  });
});
