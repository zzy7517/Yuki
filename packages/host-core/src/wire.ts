/*
 * What the host's modules share about the wire: publishing a target's state, and reading a
 * cordis: there is no plugin loader here, a module is a function that registers and returns.
 */
import type { CallFrame } from "@yuki/client-wire-proto";
import type {
  BrowserOperationActions,
  BrowserOperationTarget,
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

/**
 * Low-level state projection helper over `wire.stateOf` without product catalog bounds (used by
 * generic pipe transport tests, analogous to `wire.handle` vs `op`). Product modules use `publish`.
 */
export function publishRaw(
  wire: Wire,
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
        if (read === undefined) continue;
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
  wire: Wire,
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
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex")
    .slice(0, 16);
}

/**
 * A field of `A` that can be read as `V`. An operation whose args the catalog does not write down
 * (`unknown`, which is most of them) takes any field: the handler is the only check there is.
 */
type ArgKey<A, V> = [keyof A] extends [never]
  ? string
  : Extract<
      { [K in keyof A]-?: NonNullable<A[K]> extends V ? K : never }[keyof A],
      string
    >;

/**
 * A call's arguments, read with the complaints a client can act on. The wire carries untrusted
 * JSON, so nothing is assumed: a missing or mistyped field is an error naming the call and the
 * field.
 *
 * `A` is what the catalog (`@yuki/client-contracts`) says this call's args are: with one, a field
 * it does not name, or one read as the wrong type, does not compile. Without one, every field
 * name is allowed and each is checked at runtime, as it comes.
 */
export class Args<A = unknown> {
  readonly #values: Record<string, unknown>;
  readonly #call: string;

  constructor(call: CallFrame) {
    this.#call = `${call.target}.${call.action}`;
    const raw = call.args ?? {};
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
      throw new Error(`${this.#call} takes an object`);
    this.#values = raw as Record<string, unknown>;
  }

  /** A field as it came: the key checks are for the reader, the value is still the wire's. */
  #field(key: string): unknown {
    return this.#values[key];
  }

  /** A string field, or `undefined` when it is absent; anything else is refused. */
  #string(key: string): string | undefined {
    const value = this.#field(key);
    if (value === undefined) return undefined;
    if (typeof value !== "string")
      throw new TypeError(`${this.#call}: ${key} must be a string`);
    return value;
  }

  /** An integer field, or `undefined` when it is absent; anything else is refused. */
  #integer(key: string): number | undefined {
    const value = this.#field(key);
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value))
      throw new TypeError(`${this.#call}: ${key} must be an integer`);
    return value;
  }

  /** A string that is there and not blank. */
  string<K extends string & ArgKey<A, string>>(key: K): string {
    const value = this.#string(key);
    if (value === undefined || value.trim() === "")
      throw new Error(`${this.#call} needs ${key}`);
    return value;
  }

  /** A string if one was sent; `undefined` when the field is absent. */
  optionalString<K extends string & ArgKey<A, string | undefined>>(
    key: K,
  ): string | undefined {
    return this.#string(key);
  }

  /** Read a deprecated wire field removed from the contract so handlers can validate or refuse legacy callers. */
  legacyString(key: string): string | undefined {
    return this.#string(key);
  }

  /** A string, or `null` to clear it, or `undefined` for "leave it". */
  nullableString<K extends string & ArgKey<A, string | null | undefined>>(
    key: K,
  ): string | null | undefined {
    return this.#field(key) === null ? null : this.#string(key);
  }

  optionalBoolean<K extends string & ArgKey<A, boolean | undefined>>(
    key: K,
  ): boolean | undefined {
    const value = this.#field(key);
    if (value === undefined) return undefined;
    if (typeof value !== "boolean")
      throw new TypeError(`${this.#call}: ${key} must be true or false`);
    return value;
  }

  /** An integer that is there. */
  integer<K extends string & ArgKey<A, number>>(key: K): number {
    const value = this.#integer(key);
    if (value === undefined) throw new TypeError(`${this.#call} needs ${key}`);
    return value;
  }

  optionalInteger<K extends string & ArgKey<A, number | undefined>>(
    key: K,
  ): number | undefined {
    return this.#integer(key);
  }

  /** An integer, or `null` to clear it, or `undefined` for "leave it". */
  nullableInteger<K extends string & ArgKey<A, number | null | undefined>>(
    key: K,
  ): number | null | undefined {
    return this.#field(key) === null ? null : this.#integer(key);
  }

  /** A field as it came, for a handler that checks its shape itself. */
  raw<K extends string & ArgKey<A, unknown>>(key: K): unknown {
    return this.#field(key);
  }

  /** A list of strings; absent is empty. */
  strings<K extends string & ArgKey<A, string[] | undefined>>(
    key: K,
  ): string[] {
    const value = this.#field(key);
    if (value === undefined) return [];
    if (
      !Array.isArray(value) ||
      !value.every((item) => typeof item === "string")
    )
      throw new TypeError(`${this.#call}: ${key} must be a list of strings`);
    return value as string[];
  }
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
  wire: Wire,
  target: T,
  action: A,
  run: (
    args: Args<OperationArgsOf<T, A>>,
  ) => OperationResultOf<T, A> | Promise<OperationResultOf<T, A>>,
  meta: OpMeta = {},
): () => void {
  return wire.handle(
    target,
    action,
    async (call) => ({
      result: await run(new Args<OperationArgsOf<T, A>>(call)),
    }),
    meta,
  );
}

/**
 * Register an embedded-browser action (`taskWorkspace.browser*` or `browserHost.*`), typed
 * directly against `@yuki/client-contracts`'s Wave 1 browser operation catalog and receiving
 * `OpContext` (including `socketId` for reverse node ownership and disconnect cleanup).
 */
export function browserOp<
  T extends BrowserOperationTarget,
  A extends BrowserOperationActions[T][number],
>(
  wire: Wire,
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

/** An error with a stable code, for a client that translates it (see `ErrorProblem`). */
export class Refusal extends Error {
  readonly problem: { code: string; params?: Record<string, string | number> };
  constructor(
    code: string,
    message: string,
    params?: Record<string, string | number>,
  ) {
    super(message);
    this.problem = { code, ...(params === undefined ? {} : { params }) };
  }
}
