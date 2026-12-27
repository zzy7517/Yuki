import { isRecord, isStringArray } from "@yuki/json";
import type { CallFrame } from "@yuki/client-wire-proto";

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
    if (!isRecord(raw)) {
      throw new Error(`${this.#call} takes an object`);
    }
    this.#values = raw;
  }

  /** A field as it came: the key checks are for the reader, the value is still the wire's. */
  #field(key: string): unknown {
    return this.#values[key];
  }

  /** A string field, or `undefined` when it is absent; anything else is refused. */
  #string(key: string): string | undefined {
    const value = this.#field(key);
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== "string") {
      throw new TypeError(`${this.#call}: ${key} must be a string`);
    }
    return value;
  }

  /** An integer field, or `undefined` when it is absent; anything else is refused. */
  #integer(key: string): number | undefined {
    const value = this.#field(key);
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== "number" || !Number.isInteger(value)) {
      throw new TypeError(`${this.#call}: ${key} must be an integer`);
    }
    return value;
  }

  /** A string that is there and not blank. */
  string<K extends string & ArgKey<A, string>>(key: K): string {
    const value = this.#string(key);
    if (value === undefined || value.trim() === "") {
      throw new Error(`${this.#call} needs ${key}`);
    }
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
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== "boolean") {
      throw new TypeError(`${this.#call}: ${key} must be true or false`);
    }
    return value;
  }

  /** An integer that is there. */
  integer<K extends string & ArgKey<A, number>>(key: K): number {
    const value = this.#integer(key);
    if (value === undefined) {
      throw new TypeError(`${this.#call} needs ${key}`);
    }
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
    if (value === undefined) {
      return [];
    }
    if (!isStringArray(value)) {
      throw new TypeError(`${this.#call}: ${key} must be a list of strings`);
    }
    return value;
  }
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
