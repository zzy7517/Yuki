import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LibraryRequest, LibraryReply } from "@yuki/client-contracts";
import { loadLibraryMigrations } from "./migrations";
import { Store, sqlNumber, sqlText, rowOf } from "@yuki/host-core/store";
import {
  type WireTransport,
  createWire,
} from "@yuki/host-core/pipe/wire-service";
import { type McpService, startMcp } from "./mcp";
import { type SkillsService, startSkills } from "./skills";

const LEGACY_V1_MIGRATIONS = [
  "0025-mcp-catalog",
  "0026-skill-library",
  "0034-mcp-about",
];

interface OpenedLibrary {
  mcp: McpService;
  skills: SkillsService;
  wire: WireTransport;
  db: DatabaseSync;
}

export interface MachineLibrary {
  request(input: LibraryRequest): Promise<LibraryReply>;
  servers(runtime: string): Promise<ReturnType<McpService["serversFor"]>>;
  stop(): Promise<void>;
}

export function machineLibrary(
  root: string,
  warn: (message: string) => void,
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): MachineLibrary {
  let sequence = 0;
  const dataDir = join(root, "library");
  const file = join(dataDir, "catalog.sqlite");
  async function open(): Promise<OpenedLibrary> {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(file);
    const store = new Store(db);
    const wire = createWire({ warn });
    try {
      store.transaction(() => {
        const version = store.readValue(sqlNumber, "PRAGMA user_version") ?? 0;
        db.exec(
          "CREATE TABLE IF NOT EXISTS library_migrations (name TEXT PRIMARY KEY)",
        );
        if (version >= 1) {
          for (const legacy of LEGACY_V1_MIGRATIONS) {
            store.run(
              "INSERT OR IGNORE INTO library_migrations (name) VALUES (?)",
              legacy,
            );
          }
        }
        const applied = new Set(
          store
            .readAll(
              rowOf({ name: sqlText }),
              "SELECT name FROM library_migrations",
            )
            .map((row) => row.name),
        );
        for (const migration of loadLibraryMigrations()) {
          if (applied.has(migration.name)) {
            continue;
          }
          db.exec(migration.sql);
          store.run(
            "INSERT INTO library_migrations (name) VALUES (?)",
            migration.name,
          );
        }
        db.exec("PRAGMA user_version=2");
      });
      const mcp = await startMcp({ store, wire, warn, home, env });
      const skills = await startSkills({
        store,
        wire,
        warn,
        dataDir,
        primary: "local",
        home,
        env,
      }).catch(async (error) => {
        await mcp.stop();
        throw error;
      });
      try {
        await skills.reconcileAll();
      } catch (error) {
        skills.stop();
        await mcp.stop();
        throw error;
      }
      return { mcp, skills, wire, db };
    } catch (error) {
      wire.dispose();
      db.close();
      throw error;
    }
  }
  let pending: Promise<OpenedLibrary> | undefined = undefined;
  const ready = (): Promise<OpenedLibrary> =>
    (pending ??= open().catch((error) => {
      pending = undefined;
      throw error;
    }));
  async function request({
    target,
    action,
    input,
    machineId,
  }: LibraryRequest): Promise<LibraryReply> {
    if (!["skills", "mcp"].includes(target)) {
      throw new Error("Unknown library");
    }
    const { wire } = await ready();
    const outcome =
      action !== undefined && action !== ""
        ? await wire.dispatch(
            { op: "call", target, action, args: input },
            { reply: () => {} },
          )
        : {};
    const snapshot = wire.snapshot(target);
    if (!snapshot) {
      throw new Error("Library unavailable");
    }
    const { sections } = snapshot;
    if (target === "skills") {
      sections.roots = { ...Object(sections.roots), machineId };
    }
    return { sequence: ++sequence, sections, result: outcome.result };
  }
  async function servers(
    runtime: string,
  ): Promise<ReturnType<McpService["serversFor"]>> {
    if (!pending && !existsSync(file)) {
      return [];
    }
    const { mcp } = await ready();
    return mcp.serversFor(`runtime:${runtime}`, runtime);
  }

  // A daemon can still receive messages while its listener is being stopped.
  // Drain calls that were accepted before stop, reject later ones and close the store once.
  const active = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined = undefined;
  async function accept<T>(run: () => Promise<T>): Promise<T> {
    if (closing) {
      throw new Error("Machine library closed");
    }
    const call = run();
    active.add(call);
    try {
      return await call;
    } finally {
      active.delete(call);
    }
  }
  async function close(): Promise<void> {
    await Promise.allSettled(active);
    const opened = await pending;
    if (!opened) {
      return;
    }
    const { skills, mcp, wire, db } = opened;
    try {
      try {
        skills.stop();
      } finally {
        await mcp.stop();
      }
    } finally {
      wire.dispose();
      db.close();
    }
  }
  return {
    request: (input: LibraryRequest) => accept(() => request(input)),
    servers: (runtime: string) => accept(() => servers(runtime)),
    stop: () => (closing ??= close()),
  };
}
