import { isList, isRecord, parseJson } from "@yuki/json";
import type { App } from "nsh/test";
import { expectPresent } from "../../../test/expect-present";

/** A missing storage key and a malformed document should fail where the fixture reads them. */
export function storedJson(app: App, key: string): unknown {
  return parseJson(expectPresent(app.storage()[key], `stored ${key}`));
}

export function fixtureRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new TypeError("Expected a fixture object");
  }
  return value;
}

export function fixtureList(value: unknown): unknown[] {
  if (!isList(value)) {
    throw new TypeError("Expected a fixture list");
  }
  return value;
}
