/**
 * Narrow runtime type guards for decoding CDP JSON payloads without `as` assertions.
 */

import { isList, isRecord } from "@yuki/json";

export { isRecord } from "@yuki/json";

export function readString(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = obj[key];
  return typeof value === "string" ? value : undefined;
}

export function readNumber(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): number | undefined {
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function readBoolean(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): boolean | undefined {
  const value = obj[key];
  return typeof value === "boolean" ? value : undefined;
}

export function readRecord(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): Record<string, unknown> | undefined {
  const value = obj[key];
  return isRecord(value) ? value : undefined;
}

export function readArray(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): unknown[] | undefined {
  const value = obj[key];
  return isList(value) ? value : undefined;
}
