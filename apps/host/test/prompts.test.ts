/*
 * Host Prompt Shortcuts: migration 0071, validation, CRUD, persistence, and live wire push.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROMPT_SHORTCUT_LIMITS,
  type PromptShortcutCreateInput,
  type PromptShortcutResults,
  type PromptShortcutView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { PromptShortcuts } from "../src/prompts";
import { Store } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import { section, until } from "./client";
import { CLAUDE, registryOf, World } from "./world";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function openMigratedDb(dir: string) {
  const db = openDatabase(join(dir, "yuki.sqlite"));
  applyMigrations(
    db,
    loadMigrations(
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    ),
  );
  return db;
}

function refusalCode(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error instanceof Refusal ? error.problem.code : undefined;
  }
}

describe("PromptShortcuts store and validation", () => {
  it("persists across database reopen, validates all bounds, and handles partial updates & delete", () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-prompts-"));
    dirs.push(dir);
    let now = 1_700_000_000_000;

    const db1 = openMigratedDb(dir);
    let firstId = "";
    try {
      const prompts = new PromptShortcuts({
        store: new Store(db1),
        wire: createWire({ warn: () => undefined }),
        now: () => (now += 10),
      });

      const invalidCases: [PromptShortcutCreateInput, string][] = [
        [{ name: "   ", slug: "ok", prompt: "hi" }, "prompt_name_invalid"],
        [
          {
            name: "a".repeat(PROMPT_SHORTCUT_LIMITS.name + 1),
            slug: "ok",
            prompt: "hi",
          },
          "prompt_name_invalid",
        ],
        [
          { name: "Bad", slug: "Bad-Slug", prompt: "hi" },
          "prompt_slug_invalid",
        ],
        [{ name: "Bad", slug: "-lead", prompt: "hi" }, "prompt_slug_invalid"],
        [
          {
            name: "Bad",
            slug: "a".repeat(PROMPT_SHORTCUT_LIMITS.slug + 1),
            prompt: "hi",
          },
          "prompt_slug_invalid",
        ],
        [
          {
            name: "Desc",
            slug: "desc",
            description: "x".repeat(PROMPT_SHORTCUT_LIMITS.description + 1),
            prompt: "hi",
          },
          "prompt_description_invalid",
        ],
        [
          { name: "Empty", slug: "empty", prompt: " \n " },
          "prompt_body_invalid",
        ],
        [
          {
            name: "Huge",
            slug: "huge",
            prompt: "x".repeat(PROMPT_SHORTCUT_LIMITS.promptBytes + 1),
          },
          "prompt_body_too_large",
        ],
      ];
      for (const [input, code] of invalidCases) {
        expect(refusalCode(() => prompts.create(input))).toBe(code);
      }

      const created = prompts.create({
        name: "  Code Review  ",
        slug: "code-review",
        description: "  Check edge cases  ",
        prompt: "Line 1\n  Line 2 with @Ada",
        projectId: "archived-proj",
        machineId: "offline-ssh",
        runtime: "claude",
      });
      firstId = created.id;
      expect(created).toMatchObject({
        name: "Code Review",
        slug: "code-review",
        description: "Check edge cases",
        prompt: "Line 1\n  Line 2 with @Ada",
        projectId: "archived-proj",
        machineId: "offline-ssh",
        runtime: "claude",
      });

      const second = prompts.create({
        name: "Second",
        slug: "triage",
        prompt: "Body",
      });
      // Duplicate slug refused without overwriting existing row.
      expect(
        refusalCode(() =>
          prompts.create({
            name: "Dup",
            slug: "code-review",
            prompt: "Overwrite",
          }),
        ),
      ).toBe("prompt_slug_conflict");
      expect(
        refusalCode(() =>
          prompts.update({ id: second.id, slug: "code-review" }),
        ),
      ).toBe("prompt_slug_conflict");
      expect(
        refusalCode(() => prompts.update({ id: "missing", name: "Nope" })),
      ).toBe("prompt_not_found");

      // Partial update preserves omitted fields; explicit null clears optional fields.
      const renamed = prompts.update({
        id: created.id,
        name: "Release Check",
        slug: "code-review",
      });
      expect(renamed.projectId).toBe("archived-proj");
      const cleared = prompts.update({
        id: created.id,
        description: null,
        projectId: null,
        machineId: null,
        runtime: null,
      });
      expect(cleared).toMatchObject({
        description: null,
        projectId: null,
        machineId: null,
        runtime: null,
      });

      expect(prompts.delete(second.id)).toBe(true);
      expect(prompts.delete(second.id)).toBe(false);
    } finally {
      db1.close();
    }

    // Reopen database from disk to verify persistence.
    const db2 = openMigratedDb(dir);
    try {
      const prompts2 = new PromptShortcuts({
        store: new Store(db2),
        wire: createWire({ warn: () => undefined }),
      });
      expect(prompts2.list().map((p) => p.id)).toEqual([firstId]);
    } finally {
      db2.close();
    }
  });
});

describe("PromptShortcuts over the host wire", () => {
  it("advertises prompts.* ops, publishes eagerly, and pushes live CRUD updates", async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    try {
      const client = world.client;
      client.wire.subscribe("prompts");
      expect(client.state().ops).toEqual(
        expect.arrayContaining([
          "prompts.create",
          "prompts.update",
          "prompts.delete",
        ]),
      );
      expect(section<PromptShortcutView[]>(client, "prompts", "list")).toEqual(
        [],
      );

      const created = await world.call<PromptShortcutResults["create"]>(
        "prompts",
        "create",
        {
          name: "代码审查",
          slug: "review",
          description: "检查回归与边界",
          prompt: "请检查边界条件和回归测试。",
          runtime: "claude",
        },
      );
      await until(
        () =>
          section<PromptShortcutView[]>(client, "prompts", "list")?.length ===
          1,
        "created prompt pushed",
      );

      let conflict: unknown;
      try {
        await world.call("prompts", "create", {
          name: "Dup",
          slug: "review",
          prompt: "conflict",
        });
      } catch (error) {
        conflict = error;
      }
      expect(conflict).toBeInstanceOf(WireError);
      expect((conflict as WireError).problem).toEqual({
        code: "prompt_slug_conflict",
        params: { slug: "review" },
      });

      await world.call<PromptShortcutResults["update"]>("prompts", "update", {
        id: created.prompt.id,
        name: "深度审查",
        runtime: null,
      });
      await until(
        () =>
          section<PromptShortcutView[]>(client, "prompts", "list")?.[0]
            ?.name === "深度审查",
        "updated prompt pushed",
      );

      expect(
        await world.call<PromptShortcutResults["delete"]>("prompts", "delete", {
          id: created.prompt.id,
        }),
      ).toEqual({ deleted: true });
      await until(
        () =>
          section<PromptShortcutView[]>(client, "prompts", "list")?.length ===
          0,
        "deleted prompt removed",
      );
    } finally {
      await world.stop();
    }
  });
});
