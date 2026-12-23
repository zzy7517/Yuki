import {
  QUICK_MESSAGE_CONTENT_MAX,
  QUICK_MESSAGE_MAX_COUNT,
  QUICK_MESSAGE_TITLE_MAX,
  type QuickMessageResults,
  type QuickMessageView,
} from "@yuki/client-contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { QuickMessagesStore } from "../src/quick-messages";
import { Store } from "../src/store";
import { connect, section, until } from "./client";
import { CLAUDE, refused, registryOf, World } from "./world";

const migrationsDir = fileURLToPath(
  new URL("../src/migrations/", import.meta.url),
);

function pushedList(world: World): QuickMessageView[] | undefined {
  return section<QuickMessageView[]>(world.client, "quickMessages", "list");
}

describe("quickMessages host persistence & RPC", () => {
  it("supports create, list, update, reorder, delete and eager wire sync across clients", async () => {
    let clock = 1_700_000_000_000;
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      now: () => {
        clock += 100;
        return clock;
      },
      timer: false,
    });
    const peer = connect(
      `${world.host.url.replace(/^http/, "ws")}/ws`,
      world.host.token
        ? { authorization: `Bearer ${world.host.token}` }
        : undefined,
    );
    await peer.greeted;
    const unsubPeer = peer.wire.subscribe("quickMessages");
    const unsubMain = world.client.wire.subscribe("quickMessages");
    try {
      // Eagerly published on hello as an empty list.
      expect(pushedList(world)).toEqual([]);
      expect(
        section<QuickMessageView[]>(peer, "quickMessages", "list"),
      ).toEqual([]);
      expect(await world.call("quickMessages", "list", {})).toEqual({
        items: [],
      });

      const first = await world.call<QuickMessageResults["create"]>(
        "quickMessages",
        "create",
        {
          title: "  Code review\nprompt  ",
          content: "Please review this diff.\n\nFocus on edge cases.",
        },
      );
      expect(first.item.title).toBe("Code review prompt");
      expect(first.item.content).toBe(
        "Please review this diff.\n\nFocus on edge cases.",
      );
      expect(first.item.position).toBe(0);

      const second = await world.call<QuickMessageResults["create"]>(
        "quickMessages",
        "create",
        {
          title: "运行测试",
          content: "请串行运行定向测试并汇报结果。",
        },
      );
      expect(second.item.position).toBe(1);

      const third = await world.call<QuickMessageResults["create"]>(
        "quickMessages",
        "create",
        {
          title: "总结进度",
          content: "简明总结当前已完成项、风险和下一步。",
        },
      );
      expect(third.item.position).toBe(2);

      // Both connected clients receive the pushed list immediately.
      await until(
        () =>
          (section<QuickMessageView[]>(peer, "quickMessages", "list")?.length ??
            0) === 3,
        "peer quickMessages sync after create",
      );
      expect(
        section<QuickMessageView[]>(peer, "quickMessages", "list")?.map(
          (item) => item.id,
        ),
      ).toEqual([first.item.id, second.item.id, third.item.id]);

      // Update title only, preserving multiline content and position.
      const updated = await world.call<QuickMessageResults["update"]>(
        "quickMessages",
        "update",
        {
          id: first.item.id,
          title: "Diff review",
        },
      );
      expect(updated.item.title).toBe("Diff review");
      expect(updated.item.content).toBe(first.item.content);
      expect(updated.item.position).toBe(0);
      expect(updated.item.updatedAt).toBeGreaterThan(first.item.updatedAt);

      // Reorder persists explicit order across list RPC and wire push, and preserves updatedAt on
      // untouched rows.
      const beforeSwapSecond = second.item.updatedAt;
      const swapTopTwo = await world.call<QuickMessageResults["reorder"]>(
        "quickMessages",
        "reorder",
        {
          ids: [second.item.id, first.item.id, third.item.id],
        },
      );
      expect(
        swapTopTwo.items.find((item) => item.id === third.item.id)?.updatedAt,
      ).toBe(third.item.updatedAt);
      expect(
        swapTopTwo.items.find((item) => item.id === second.item.id)?.updatedAt,
      ).toBeGreaterThan(beforeSwapSecond);

      const reordered = await world.call<QuickMessageResults["reorder"]>(
        "quickMessages",
        "reorder",
        {
          ids: [third.item.id, first.item.id, second.item.id],
        },
      );
      expect(reordered.items.map((item) => [item.id, item.position])).toEqual([
        [third.item.id, 0],
        [first.item.id, 1],
        [second.item.id, 2],
      ]);
      expect(pushedList(world)?.map((item) => item.id)).toEqual([
        third.item.id,
        first.item.id,
        second.item.id,
      ]);

      // Delete compacts remaining positions cleanly.
      const deleted = await world.call<QuickMessageResults["delete"]>(
        "quickMessages",
        "delete",
        {
          id: first.item.id,
        },
      );
      expect(deleted).toEqual({ deleted: true });
      const afterDelete = await world.call<QuickMessageResults["list"]>(
        "quickMessages",
        "list",
        {},
      );
      expect(afterDelete.items.map((item) => [item.id, item.position])).toEqual(
        [
          [third.item.id, 0],
          [second.item.id, 1],
        ],
      );
      await until(
        () =>
          (section<QuickMessageView[]>(peer, "quickMessages", "list")?.length ??
            0) === 2,
        "peer quickMessages sync after delete",
      );
      expect(
        section<QuickMessageView[]>(peer, "quickMessages", "list")?.map(
          (item) => item.id,
        ),
      ).toEqual([third.item.id, second.item.id]);
    } finally {
      unsubMain();
      unsubPeer();
      peer.close();
      await world.stop();
    }
  });

  it("validates arguments, missing ids, reorder permutations, and max count", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      timer: false,
    });
    try {
      await refused(
        world.call("quickMessages", "create", { title: "   ", content: "hi" }),
        "bad_args",
      );
      await refused(
        world.call("quickMessages", "create", {
          title: "Hi",
          content: "  \n ",
        }),
        "bad_args",
      );
      await refused(
        world.call("quickMessages", "create", { title: 123, content: "hi" }),
        "bad_args",
      );
      await refused(
        world.call("quickMessages", "create", {
          title: "a".repeat(QUICK_MESSAGE_TITLE_MAX + 1),
          content: "ok",
        }),
        "bad_args",
      );
      // Emoji surrogate pairs count as 1 Unicode code point each (80 allowed, 81 refused).
      const eightyEmoji = "😀".repeat(QUICK_MESSAGE_TITLE_MAX);
      const createdEmoji = await world.call<QuickMessageResults["create"]>(
        "quickMessages",
        "create",
        { title: eightyEmoji, content: "emoji ok" },
      );
      expect(createdEmoji.item.title).toBe(eightyEmoji);
      await world.call("quickMessages", "delete", { id: createdEmoji.item.id });
      await refused(
        world.call("quickMessages", "create", {
          title: "😀".repeat(QUICK_MESSAGE_TITLE_MAX + 1),
          content: "too long",
        }),
        "bad_args",
      );
      await refused(
        world.call("quickMessages", "create", {
          title: "ok",
          content: "x".repeat(QUICK_MESSAGE_CONTENT_MAX + 1),
        }),
        "bad_args",
      );

      const created = await world.call<QuickMessageResults["create"]>(
        "quickMessages",
        "create",
        {
          title: "One",
          content: "Body",
        },
      );
      await refused(
        world.call("quickMessages", "update", { id: created.item.id }),
        "bad_args",
      );
      await refused(
        world.call("quickMessages", "update", {
          id: "missing-id",
          title: "Renamed",
        }),
        "not_found",
      );
      await refused(
        world.call("quickMessages", "delete", { id: "missing-id" }),
        "not_found",
      );
      await refused(world.call("quickMessages", "reorder", {}), "bad_args");
      await refused(
        world.call("quickMessages", "reorder", { ids: [123] }),
        "bad_args",
      );
      await refused(
        world.call("quickMessages", "reorder", { ids: [] }),
        "bad_args",
      );
      await refused(
        world.call("quickMessages", "reorder", {
          ids: [created.item.id, created.item.id],
        }),
        "bad_args",
      );
      await refused(
        world.call("quickMessages", "reorder", { ids: ["other-id"] }),
        "bad_args",
      );

      // Verify RPC-level `limit_reached` refusal code.
      const store = new QuickMessagesStore(world.host.store);
      for (let index = 1; index < QUICK_MESSAGE_MAX_COUNT; index += 1) {
        store.create({ title: `Item ${String(index)}`, content: "hello" });
      }
      await refused(
        world.call("quickMessages", "create", {
          title: "Overflow",
          content: "nope",
        }),
        "limit_reached",
      );
    } finally {
      await world.stop();
    }

    // Limit check directly on QuickMessagesStore using an isolated temp SQLite file.
    const dir = mkdtempSync(join(tmpdir(), "yuki-qm-limit-"));
    try {
      const db = openDatabase(join(dir, "yuki.sqlite"));
      try {
        applyMigrations(db, loadMigrations(migrationsDir));
        const store = new QuickMessagesStore(new Store(db));
        for (let index = 0; index < QUICK_MESSAGE_MAX_COUNT; index += 1) {
          store.create({ title: `Item ${String(index)}`, content: "hello" });
        }
        expect(store.list()).toHaveLength(QUICK_MESSAGE_MAX_COUNT);
        expect(() =>
          store.create({ title: "Overflow", content: "nope" }),
        ).toThrow(/At most/);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists quick messages and order across database reopen (host restart)", () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-qm-restart-"));
    const dbPath = join(dir, "yuki.sqlite");
    try {
      const db1 = openDatabase(dbPath);
      let firstId = "";
      let secondId = "";
      try {
        applyMigrations(db1, loadMigrations(migrationsDir));
        const store1 = new QuickMessagesStore(new Store(db1));
        firstId = store1.create({ title: "Alpha", content: "First body" }).id;
        secondId = store1.create({ title: "Beta", content: "Second body" }).id;
        store1.reorder([secondId, firstId]);
      } finally {
        db1.close();
      }

      const db2 = openDatabase(dbPath);
      try {
        applyMigrations(db2, loadMigrations(migrationsDir));
        const store2 = new QuickMessagesStore(new Store(db2));
        expect(
          store2.list().map((item) => ({
            id: item.id,
            title: item.title,
            content: item.content,
            position: item.position,
          })),
        ).toEqual([
          { id: secondId, title: "Beta", content: "Second body", position: 0 },
          { id: firstId, title: "Alpha", content: "First body", position: 1 },
        ]);
      } finally {
        db2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
