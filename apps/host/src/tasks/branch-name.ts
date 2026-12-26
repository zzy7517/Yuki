import { isTaskBranchPrefix, isTaskBranchSlug } from "@yuki/client-contracts";
import type { Settings } from "../settings";

export const BRANCH_PREFIX_SETTING = "tasks.branchPrefix";

/** Suggestions are optional. Never turn a title, a prompt or arbitrary model output into a ref. */
export function branchSlug(value: unknown): string | undefined {
  return isTaskBranchSlug(value) ? value : undefined;
}

export function branchPrefix(settings: Pick<Settings, "get">): string {
  const stored = settings.get(BRANCH_PREFIX_SETTING);
  return isTaskBranchPrefix(stored) ? stored : "yuki";
}

/** Keep conflicting names serialized through the database write, even for separate clones. */
export class BranchAllocations {
  readonly #pending = new Map<string, Promise<void>>();

  async run<T>(
    repository: string,
    name: string,
    allocate: () => Promise<T>,
  ): Promise<T> {
    // A suggestion ending in -2 can also be the next candidate for another task.
    const stem = name.replace(/(?:-\d+)+(?=\/|$)/g, "");
    const key = repository + ":" + stem;
    const previous = this.#pending.get(key);
    const next = (previous ?? Promise.resolve()).then(allocate);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.#pending.set(key, settled);
    try {
      return await next;
    } finally {
      if (this.#pending.get(key) === settled) this.#pending.delete(key);
    }
  }
}
