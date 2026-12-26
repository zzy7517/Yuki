import { isTaskBranchPrefix, isTaskBranchSlug } from "@yuki/client-contracts";
import { TurnQueue } from "../conversations/turn-queue";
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

// Git rejects parent/child refs. A generated suffix may also be part of a suggestion.
function stem(name: string): string {
  return name.replaceAll(/(?:-\d+)+(?=\/|$)/gu, "");
}

/** Keep other projects' unrelated names off the wire. */
export function conflictingBranches(
  name: string,
  reserved: readonly string[],
): string[] {
  const wanted = stem(name);
  return reserved.filter((ref) => {
    const other = stem(ref);
    return (
      other === wanted ||
      other.startsWith(`${wanted}/`) ||
      wanted.startsWith(`${other}/`)
    );
  });
}

/** Keep conflicting names serialized through the database write, even for separate clones. */
export class BranchAllocations {
  readonly #queue = new TurnQueue();

  async run<T>(
    repository: string,
    name: string,
    allocate: () => Promise<T>,
  ): Promise<T> {
    // A generated name always has at least two components.
    const key = stem(name.split("/", 2).join("/"));
    const result = await this.#queue.run(repository, key, allocate);
    return result;
  }
}
