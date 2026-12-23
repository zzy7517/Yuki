/**
 * Narrow runtime type guards for decoding CDP JSON payloads without `as` assertions.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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
  return Array.isArray(value) ? value : undefined;
}
