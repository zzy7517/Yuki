/*
 * The kept dependencies, taken away by the board's own hourly look (`archiver.ts`): the tree
 * nothing has asked for goes with the questions that are over, on the same clock.
 *
 * What is read here is only that the archiver asks `DepsTidy` — the tidy's own rules are its
 * package's to test (`reposcan/test/deps.test.ts`).
 */
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
  existsSync,
} from "node:fs";

import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DepsTidy } from "@yuki/reposcan";
import { TaskArchiver } from "../src/tasks/archiver";

const dirs: string[] = [];

function somewhere(name: string): string {
  const base = mkdtempSync(join(tmpdir(), `yuki-deps-tidy-${name}-`));
  dirs.push(base);
  return base;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const warnings: string[] = [];

describe("the board's tidy", () => {
  it("takes a kept tree away when nothing has asked for it", async () => {
    const root = somewhere("cache");
    const old = join(root, "project", "old");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, ".yuki-deps.json"), "{}\n");
    // Past the month a kept tree waits for.
    const then = new Date(Date.now() - 80 * 24 * 60 * 60 * 1000);
    utimesSync(join(old, ".yuki-deps.json"), then, then);

    const archiver = new TaskArchiver({
      board: { archiveStale: () => [] },
      questions: { prune: () => 0 },
      keptDeps: new DepsTidy({
        root,
        warn: (message) => {
          warnings.push(message);
        },
      }),
      settings: { get: () => null },
      timer: false,
    });
    archiver.sweep();
    // The sweep does not wait on the tidy: it is about the board.
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    expect(existsSync(old)).toBe(false);
    archiver.stop();
  });

  it("leaves the board alone when there is no tidy to ask", () => {
    const archiver = new TaskArchiver({
      board: { archiveStale: () => [] },
      questions: { prune: () => 0 },
      settings: { get: () => null },
      timer: false,
    });
    expect(archiver.sweep()).toEqual([]);
    archiver.stop();
  });
});
