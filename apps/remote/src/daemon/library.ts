import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LibraryRequest, LibraryReply } from "@yuki/client-contracts";
import { Store } from "../../../host/src/store";
import { createWire } from "../../../host/src/pipe/wire-service";
import { startMcp } from "../../../host/src/mcp";
import { startSkills } from "../../../host/src/skills";

declare const __LIBRARY_SQL__: string;

export function machineLibrary(
  root: string,
  warn: (message: string) => void,
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
) {
  let sequence = 0;
  const dataDir = join(root, "library");
  const file = join(dataDir, "catalog.sqlite");
  async function open() {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(file);
    const store = new Store(db);
    const wire = createWire({ warn });
    try {
      store.transaction(() => {
        if (!store.value<number>("PRAGMA user_version")) {
          const sql =
            typeof __LIBRARY_SQL__ === "string"
              ? __LIBRARY_SQL__
              : ["0025-mcp-catalog", "0026-skill-library", "0034-mcp-about"]
                  .map((name) =>
                    readFileSync(
                      new URL(
                        "../../../host/src/migrations/" + name + ".sql",
                        import.meta.url,
                      ),
                      "utf8",
                    ),
                  )
                  .join("\n");
          db.exec(sql);
          db.exec("PRAGMA user_version=1");
        }
      });
      const mcp = await startMcp({ store, wire, warn, home, env });
      const empty = { list: () => [], get: () => undefined };
      const skills = await startSkills({
        store,
        wire,
        warn,
        dataDir,
        primary: "local",
        home,
        env,
        agents: empty,
        projects: empty,
      }).catch(async (error) => {
        await mcp.stop();
        throw error;
      });
      await skills.reconcileAll();
      return { mcp, skills, wire, db };
    } catch (error) {
      db.close();
      throw error;
    }
  }
  let pending: ReturnType<typeof open> | undefined;
  const ready = () =>
    (pending ??= open().catch((error) => {
      pending = undefined;
      throw error;
    }));
  return {
    async request({
      target,
      action,
      input,
      machineId,
    }: LibraryRequest): Promise<LibraryReply> {
      if (target !== "skills" && target !== "mcp")
        throw new Error("Unknown library");
      const { wire } = await ready();
      const outcome = action
        ? await wire.registry.dispatch(
            { op: "call", target, action, args: input },
            { reply: () => {} },
          )
        : {};
      const snapshot = wire.registry.snapshot(target);
      if (!snapshot) throw new Error("Library unavailable");
      const { sections } = snapshot;
      if (target === "skills")
        sections.roots = { ...Object(sections.roots), machineId };
      return { sequence: ++sequence, sections, result: outcome.result };
    },
    async servers(runtime: string) {
      if (!pending && !existsSync(file)) return [];
      return (await ready()).mcp.serversFor("runtime:" + runtime, runtime);
    },
    async stop() {
      const active = await pending?.catch(() => undefined);
      if (active) {
        active.skills.stop();
        await active.mcp.stop();
        active.db.close();
      }
    },
  };
}
