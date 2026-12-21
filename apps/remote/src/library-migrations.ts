import libraryMigrations from "../library-migrations.json" with {
  type: "json",
};

/** Migration names bundled into the remote machine library (`apps/remote/library-migrations.json`). */
export const LIBRARY_MIGRATIONS: readonly string[] = libraryMigrations;
