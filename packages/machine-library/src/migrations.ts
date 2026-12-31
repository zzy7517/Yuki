import { readFileSync } from "node:fs";
import libraryMigrations from "./library-migrations.json" with { type: "json" };

export const LIBRARY_MIGRATIONS: readonly string[] = libraryMigrations;
declare const __LIBRARY_MIGRATIONS__:
  | readonly { name: string; sql: string }[]
  | undefined;

export function loadLibraryMigrations(): readonly {
  name: string;
  sql: string;
}[] {
  if (typeof __LIBRARY_MIGRATIONS__ !== "undefined") {
    return __LIBRARY_MIGRATIONS__;
  }
  return LIBRARY_MIGRATIONS.map((name) => ({
    name,
    sql: readFileSync(
      new URL(`./migrations/${name}.sql`, import.meta.url),
      "utf8",
    ),
  }));
}

export { CatalogProjection } from "./catalog-store";
