import { offered } from "@yuki/runtimes";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { Sessions } from "../src/sessions";
import { projectRows } from "./project-rows";
import { puppet } from "./world";
import type { PriceCatalog } from "../src/usage/pricing";
import { hostDatabase } from "./host-database";

/** A stable runtime, agent and on-disk record across process restarts. */
export function restartingSessions(now: number, pricing: PriceCatalog) {
  const database = hostDatabase("yuki-session-baseline-");
  const { dir } = database;
  const p = puppet("claude");
  const warnings: string[] = [];
  const makeSessions = () => {
    const { db, store } = database.open();
    const wire = createWire();
    const registry = {
      get: (id: string) => (id === "claude" ? p.runtime : undefined),
      list: () => [p.runtime],
    };
    const runtimes = offered({ registry });
    const agent = {
      id: "agent-1",
      name: "Ada",
      instructions: "",
      persona: "",
      runtime: "claude",
      model: "claude:claude-opus-5",
      thinkingLevel: null,
      machineId: null,
      systemRole: null,
      avatarSeed: null,
      avatarSeeds: [],
      createdAt: now,
      updatedAt: now,
    };
    const primary = {
      id: "m1",
      kind: "primary" as const,
      name: "here",
      status: "online" as const,
      fingerprint: null,
      home: dir,
      os: "linux",
      createdAt: now,
      lastSeenAt: now,
    };
    store.run(
      "INSERT OR IGNORE INTO machine (id, kind, name, created_at) VALUES ('m1', 'primary', 'here', ?)",
      now,
    );
    store.run(
      "INSERT OR IGNORE INTO agent (id, name, runtime, model, created_at, updated_at) VALUES ('agent-1', 'Ada', 'claude', 'claude:claude-opus-5', ?, ?)",
      now,
      now,
    );
    projectRows(db, {
      id: "proj-1",
      machineId: "m1",
      path: dir,
      name: "p1",
      at: now,
    });
    store.run(
      "INSERT OR IGNORE INTO conversation (id, project_id, kind, name, created_at, updated_at) VALUES ('conv-1', 'proj-1', 'group', 'Chat', ?, ?)",
      now,
      now,
    );
    const sessions = new Sessions(store, {
      wire,
      runtimes,
      agentOf: (id) => (id === "agent-1" ? agent : undefined),
      primary,
      remote: () => {
        throw new Error("no remote");
      },
      warn: (line: string) => {
        warnings.push(line);
      },
      pricing,
      now: () => now,
    });
    return { db, store, wire, sessions, agent };
  };

  return { dir, p, warnings, makeSessions, database };
}
