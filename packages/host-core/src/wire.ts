/** Product wire registration and state projection. */
import { Args } from "./args";
import type {
  KnownStateTarget,
  OperationActions,
  OperationArgsOf,
  OperationResultOf,
  OperationTarget,
  StateSectionReaders,
} from "@yuki/client-contracts";
import type { OpContext, OpMeta } from "./pipe/types";
import type { Wire } from "./pipe/wire-service";
import { createHash } from "node:crypto";

export { Args } from "./args";
export { RefusalError as Refusal } from "./refusal";

const snapshotRevisions = new WeakMap<object, string>();

/** Copy and freeze a flat section so repeated projections can reuse its content revision.
 * Ordinary readers may return the same mutable object and must still hash on every projection. */
export function immutableSection<
  T extends Record<keyof T, string | number | boolean | null>,
>(value: T): Readonly<T> {
  const snapshot = Object.freeze({ ...value });
  snapshotRevisions.set(snapshot, revisionOf(snapshot));
  return snapshot;
}

/**
 * Low-level state projection helper over `wire.stateOf` without product catalog bounds (used by
 * generic pipe transport tests, analogous to `wire.handle` vs `op`). Product modules use `publish`.
 */
export function publishRaw(
  wire: Pick<Wire, "stateOf">,
  target: string,
  sections:
    | Record<string, (() => unknown) | undefined>
    | ((compact: boolean) => Record<string, (() => unknown) | undefined>),
  options: { eager?: boolean } = {},
): () => void {
  return wire.stateOf(target, {
    ...(options.eager === true ? { eager: true } : {}),
    project: (compact) => {
      const values: Record<string, unknown> = {};
      const revisions: Record<string, string> = {};
      // A factory can share a single database read across sections of this projection.
      const reads =
        typeof sections === "function" ? sections(compact) : sections;
      for (const [name, read] of Object.entries(reads)) {
        if (read === undefined) {
          continue;
        }
        const value = read();
        values[name] = value;
        revisions[name] = revisionOf(value);
      }
      return { sections: values, revisions };
    },
  });
}

/**
 * A catalogued product target whose sections are plain reads of the database.
 *
 * The target and every section key must be declared in `@yuki/client-contracts`
 * (`STATE_TARGET_SECTIONS` / `DYNAMIC_STATE_TARGET_SECTIONS`), matching `op()` on the action half.
 */
export function publish<T extends KnownStateTarget>(
  wire: Pick<Wire, "stateOf">,
  target: T,
  sections:
    | StateSectionReaders<T>
    | ((compact: boolean) => StateSectionReaders<T>),
  options: { eager?: boolean } = {},
): () => void {
  return publishRaw(
    wire,
    target,
    sections as
      | Record<string, (() => unknown) | undefined>
      | ((compact: boolean) => Record<string, (() => unknown) | undefined>),
    options,
  );
}

/** A cheap signature of a section's content: equal means the section did not change. */
function revisionOf(value: unknown): string {
  if (typeof value === "object" && value !== null) {
    const cached = snapshotRevisions.get(value);
    if (cached !== undefined) {
      return cached;
    }
  }
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Register an action whose whole answer is what `run` returns; what it throws is the call's
 * error (`Refusal` for one a client can act on).
 *
 * The action has to be one the catalog (`@yuki/client-contracts`) knows, and a target whose answer
 * the catalog writes down has to be answered with that shape: the names and the results the two
 * ends agree on are declared once, there.
 */
export function op<
  T extends OperationTarget,
  A extends OperationActions[T][number],
>(
  wire: Pick<Wire, "handle">,
  target: T,
  action: A,
  run: (
    args: Args<OperationArgsOf<T, A>>,
    context: OpContext,
  ) => OperationResultOf<T, A> | Promise<OperationResultOf<T, A>>,
  meta: OpMeta = {},
): () => void {
  return wire.handle(
    target,
    action,
    async (call, context) => ({
      result: await run(new Args<OperationArgsOf<T, A>>(call), context),
    }),
    meta,
  );
}
