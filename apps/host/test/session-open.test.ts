import { expectPresent } from "../../../test/expect-present";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { offered } from "@yuki/runtimes";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { Sessions, type TaskToolServer } from "../src/sessions";
import { Store } from "@yuki/host-core/store";
import { puppet, registryOf } from "./world";

function opening(
  browserTools?: () => Promise<TaskToolServer>,
  computerTools?: () => Promise<TaskToolServer>,
) {
  const db = openDatabase(":memory:");
  applyMigrations(
    db,
    loadMigrations(
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    ),
  );
  db.exec(`
 INSERT INTO project(id,project_mode,name,created_at,updated_at) VALUES ('p','git','project',1,1);
 INSERT INTO task(id,project_id,title,created_at,updated_at) VALUES ('t','p','task',1,1);
 INSERT INTO agent(id,name,runtime,created_at,updated_at) VALUES ('a','agent','codex',1,1);
 INSERT INTO conversation(id,project_id,scope,task_id,kind,name,created_at,updated_at)
 VALUES ('c','p','task','t','group','chat',1,1);
 `);
  const wire = createWire();
  const { runtime, session } = puppet("codex");
  const started = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const dispose = vi.spyOn(session, "dispose");
  const tools = vi.fn(async () => {});
  const agent = {
    id: "a",
    name: "agent",
    runtime: "codex",
    model: null,
    instructions: "",
    persona: "",
    thinkingLevel: null,
    machineId: null,
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const sessions = new Sessions(new Store(db), {
    wire,
    primary: { id: "here" },
    agentOf: () => agent,
    remote: () => {
      throw new Error("Unexpected remote");
    },
    warn: vi.fn(),
    runtimes: offered({
      registry: registryOf({
        ...runtime,
        session: async () => {
          started.resolve();
          await ready.promise;
          return session;
        },
      } as typeof runtime),
    }),
    ...(browserTools ? { browserTools } : {}),
    ...(computerTools ? { computerTools } : {}),
    conversationTools: async () => ({
      server: { name: "yuki", type: "http", url: "http://localhost" },
      close: tools,
    }),
  });
  const record = sessions.ensure(agent, "c", ".");
  const result = sessions.open(record, agent, "test").then(
    () => "opened",
    (error) => String(error),
  );
  return {
    db,
    sessions,
    session,
    record,
    result,
    tools,
    dispose,
    started: started.promise,
    ready: ready.resolve,
    async close() {
      ready.resolve();
      await result;
      await sessions.closeAll();
      wire.dispose();
      if (db.isOpen) {
        db.close();
      }
    },
  };
}

it("records a late steer receipt without reopening the finished turn's transcript", async () => {
  const f = opening();
  const accepted = Promise.withResolvers<void>();
  const sending = Promise.withResolvers<void>();
  const receipt = vi.fn<() => void>();
  try {
    Object.assign(f.session, {
      steer: async () => {
        sending.resolve();
        await accepted.promise;
        return { kind: "accepted", requestId: "receipt" };
      },
    });
    f.ready();
    expect(await f.result).toBe("opened");
    const live = expectPresent(f.sessions.live(f.record.id));
    const started = Promise.withResolvers<void>();
    const turn = live.prompt("begin", () => {
      started.resolve();
    });
    await started.promise;
    const steer = live.steer("arrived late", [], undefined, {
      inputId: "input",
      receipt,
    });
    await sending.promise;
    await live.abort();
    const outcome = await turn;
    const finalSeq = live.record.lastSeq;
    const finalRows = [...outcome.rows];
    accepted.resolve();
    expect(await steer).toBe(true);
    expect(receipt).toHaveBeenCalledExactlyOnceWith("receipt", "accepted");
    expect(live.record.lastSeq).toBe(finalSeq);
    expect(outcome.rows).toEqual(finalRows);
  } finally {
    accepted.resolve();
    await f.close();
  }
});

it.each(["session", "task", "agent", "host"])(
  "prevents a late open from reviving a closed %s",
  async (owner) => {
    const f = opening();
    try {
      await f.started;
      const close =
        owner === "host"
          ? f.sessions.closeAll()
          : owner === "agent"
            ? f.sessions.releaseAgent("a")
            : owner === "task"
              ? Promise.resolve(f.sessions.forgetTask("t"))
              : f.sessions.letGo(f.record.id);
      const reason = await Promise.race([
        Promise.all([close, f.result]).then(([, result]) => result),
        new Promise<string>((resolve) => {
          setTimeout(() => {
            resolve("blocked");
          }, 100);
        }),
      ]);
      expect(reason).toMatch(/closed|stopping/u);
      expect(f.tools).toHaveBeenCalledOnce();
      if (owner === "host") {
        f.db.close();
      }
      f.ready();
      await vi.waitFor(() => {
        expect(f.dispose).toHaveBeenCalledOnce();
      });
      expect(f.tools).toHaveBeenCalledOnce();
      expect(f.sessions.live(f.record.id)).toBeUndefined();
      if (f.db.isOpen) {
        expect(f.sessions.get(f.record.id)?.nativeId).toBeNull();
      }
    } finally {
      await f.close();
    }
  },
);

it.each(["native_id", "context_sources_json"])(
  "disposes the process and tools when persisting %s fails before registration",
  async (column) => {
    const f = opening();
    try {
      await f.started;
      f.db.exec(
        `CREATE TRIGGER fail_launch BEFORE UPDATE OF ${column} ON session BEGIN SELECT RAISE(ABORT,'checkpoint failed'); END;`,
      );
      f.ready();
      expect(await f.result).toContain("checkpoint failed");
      expect(f.record.nativeId).toBeNull();
      expect(f.sessions.get(f.record.id)?.nativeId).toBeNull();
      expect(f.sessions.live(f.record.id)).toBeUndefined();
      expect(f.dispose).toHaveBeenCalledOnce();
      expect(f.tools).toHaveBeenCalledOnce();
    } finally {
      await f.close();
    }
  },
);

it("releases both servers once if cancellation races browser startup", async () => {
  const requested = Promise.withResolvers<void>();
  const browser = Promise.withResolvers<TaskToolServer>();
  const close = vi.fn(async () => {});
  const f = opening(() => {
    requested.resolve();
    return browser.promise;
  });
  try {
    await requested.promise;
    await f.sessions.letGo(f.record.id);
    expect(f.tools).toHaveBeenCalledOnce();
    browser.resolve({
      server: { name: "yuki-browser", type: "http", url: "http://localhost" },
      close,
    });
    await vi.waitFor(() => {
      expect(close).toHaveBeenCalledOnce();
    });
    expect(f.tools).toHaveBeenCalledOnce();
    expect(f.sessions.live(f.record.id)).toBeUndefined();
  } finally {
    await f.close();
  }
});

it("releases the computer server too, once, when cancellation races its startup", async () => {
  const requested = Promise.withResolvers<void>();
  const computer = Promise.withResolvers<TaskToolServer>();
  const close = vi.fn(async (): Promise<void> => {});
  const f = opening(undefined, async () => {
    requested.resolve();
    const served = await computer.promise;
    return served;
  });
  try {
    await requested.promise;
    await f.sessions.letGo(f.record.id);
    expect(f.tools).toHaveBeenCalledOnce();
    computer.resolve({
      server: { name: "yuki-computer", type: "http", url: "http://localhost" },
      close,
    });
    await vi.waitFor(() => {
      expect(close).toHaveBeenCalledOnce();
    });
    expect(f.tools).toHaveBeenCalledOnce();
    expect(f.sessions.live(f.record.id)).toBeUndefined();
  } finally {
    await f.close();
  }
});

it("keeps host, browser and computer tools until Live releases the registered session", async () => {
  const browserClose = vi.fn(async (): Promise<void> => {});
  const computerClose = vi.fn(async (): Promise<void> => {});
  const f = opening(
    async () => ({
      server: { name: "yuki-browser", type: "http", url: "http://localhost" },
      close: browserClose,
    }),
    async () => ({
      server: { name: "yuki-computer", type: "http", url: "http://localhost" },
      close: computerClose,
    }),
  );
  try {
    f.ready();
    expect(await f.result).toBe("opened");
    expect(browserClose).not.toHaveBeenCalled();
    expect(computerClose).not.toHaveBeenCalled();
    expect(f.tools).not.toHaveBeenCalled();
    await f.sessions.letGo(f.record.id);
    expect(browserClose).toHaveBeenCalledOnce();
    expect(computerClose).toHaveBeenCalledOnce();
    expect(f.tools).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it("keeps host and browser tools until Live releases the registered session", async () => {
  const close = vi.fn(async () => {});
  const f = opening(async () => ({
    server: { name: "yuki-browser", type: "http", url: "http://localhost" },
    close,
  }));
  try {
    f.ready();
    expect(await f.result).toBe("opened");
    expect(close).not.toHaveBeenCalled();
    expect(f.tools).not.toHaveBeenCalled();
    await f.sessions.letGo(f.record.id);
    expect(close).toHaveBeenCalledOnce();
    expect(f.tools).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});
