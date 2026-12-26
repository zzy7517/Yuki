import { basename, dirname } from "node:path";
import { evictStale, said } from "./deps";
import { pruneLayerProjects } from "./layerfs/workspace";

/**
 * How long a kept tree waits for a task to ask for it. A month is longer than any branch that is
 * being worked on stays unasked for, and short enough that a repository's abandoned lockfiles do
 * not stay on the disk forever.
 */
const KEEP_FOR_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The kept trees, and the tidy that takes away the ones nothing has asked for. Made once beside the
 * board's own tidy (`archiver.ts`), which is what ticks: a kept tree is a copy of an install, and
 * the lockfile it was made from is what says it can be made again.
 */
export class DepsTidy {
  readonly #root: string;
  readonly #warn: (message: string) => void;

  constructor(input: { root: string; warn: (message: string) => void }) {
    this.#root = input.root;
    this.#warn = input.warn;
  }

  /** Take away what nothing has cloned for `KEEP_FOR_MS`. Never throws: the tidy is not a run. */
  async evict(now: number = Date.now()): Promise<void> {
    try {
      await evictStale(this.#root, KEEP_FOR_MS, now);
    } catch (error) {
      this.#warn(`[deps] taking away kept dependencies failed: ${said(error)}`);
    }
    if (basename(this.#root) === ".deps") {
      try {
        await pruneLayerProjects(dirname(this.#root), {
          maxAgeMs: KEEP_FOR_MS,
          now,
        });
      } catch (error) {
        this.#warn(
          `[layerfs] taking away stale base snapshots failed: ${said(error)}`,
        );
      }
    }
  }
}
