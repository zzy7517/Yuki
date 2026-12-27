import { isList, parseJson } from "@yuki/json";
import type { DatabaseSync } from "node:sqlite";

export function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = parseJson(raw);
    return isList(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function parseJsonNumberArray(raw: string): number[] {
  try {
    const parsed: unknown = parseJson(raw);
    return isList(parsed)
      ? parsed.filter(
          (item): item is number =>
            typeof item === "number" && Number.isSafeInteger(item),
        )
      : [];
  } catch {
    return [];
  }
}

export function formatIsoDate(ts: number): string {
  return new Date(Number.isFinite(ts) && ts >= 0 ? ts : 0)
    .toISOString()
    .slice(0, 10);
}

export function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value
         WHERE meta.value <> excluded.value`,
  ).run(key, value);
}
