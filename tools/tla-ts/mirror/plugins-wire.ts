/*
 * For the TLA-ts model of the plugin manager (models/plugins.tla.ts) only.
 *
 * packages/host-core/src/wire.ts imports `node:crypto`, and the checker cannot load a module that imports a
 * Node builtin. The plugin manager uses two things from it, `Args` and `Refusal`. They are copied here
 * verbatim, between the `tla-ts:verbatim` markers, and run.mjs refuses to run when a marked block no
 * longer appears in the original as it does here. When the original changes, copy it over again.
 *
 * The checker erases types, so the type-only import and `ArgKey` (a conditional type its TypeScript
 * front end cannot parse) are left out: this file is not type-checked anywhere.
 */
import type { CallFrame } from "../../../../packages/client-wire-proto/src/index.ts";

// tla-ts:verbatim Args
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
// tla-ts:verbatim-end Args

// tla-ts:verbatim Refusal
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
// tla-ts:verbatim-end Refusal
