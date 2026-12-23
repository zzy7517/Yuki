/*
 * Host persistence and wire RPC for user-configured quick messages (canned prompts).
 *
 * Stored in SQLite (`quick_message`) and eagerly published on the `quickMessages` state target
 * so desktop, web and mobile clients stay in sync and preserve entries across host restarts.
 */
import {
  QUICK_MESSAGE_CONTENT_MAX,
  QUICK_MESSAGE_MAX_COUNT,
  QUICK_MESSAGE_TITLE_MAX,
  type QuickMessageView,
} from "@yuki/client-contracts";
import type { Wire } from "./pipe/wire-service";
import { newId, type Row, type Store } from "./store";
import { op, publish, Refusal } from "./wire";

const COLUMNS = "id, title, content, position, created_at, updated_at";

function codePointCount(value: string): number {
  return [...value].length;
}

function normalizeTitle(raw: string): string {
  const title = raw.replace(/\r?\n/gu, " ").trim();
  if (title === "") {
    throw new Refusal("bad_args", "Quick message title cannot be empty.");
  }
  if (codePointCount(title) > QUICK_MESSAGE_TITLE_MAX) {
    throw new Refusal(
      "bad_args",
      `Quick message title must be at most ${String(QUICK_MESSAGE_TITLE_MAX)} characters.`,
    );
  }
  return title;
}

function normalizeContent(raw: string): string {
  if (raw.trim() === "") {
    throw new Refusal("bad_args", "Quick message content cannot be empty.");
  }
  if (codePointCount(raw) > QUICK_MESSAGE_CONTENT_MAX) {
    throw new Refusal(
      "bad_args",
      `Quick message content must be at most ${String(QUICK_MESSAGE_CONTENT_MAX)} characters.`,
    );
  }
  return raw;
}

function rowToView(row: Row): QuickMessageView {
  return {
    id: String(row.id),
    title: String(row.title),
    content: String(row.content),
    position: Number(row.position),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class QuickMessagesStore {
  readonly #store: Store;
  readonly #now: () => number;

  constructor(store: Store, now: () => number = Date.now) {
    this.#store = store;
    this.#now = now;
  }

  list(): QuickMessageView[] {
    return this.#store
      .all<Row>(
        `SELECT ${COLUMNS} FROM quick_message ORDER BY position ASC, created_at ASC, rowid ASC`,
      )
      .map(rowToView);
  }

  get(id: string): QuickMessageView | undefined {
    const row = this.#store.get<Row>(
      `SELECT ${COLUMNS} FROM quick_message WHERE id = ?`,
      id,
    );
    return row === undefined ? undefined : rowToView(row);
  }

  create(input: { title: string; content: string }): QuickMessageView {
    const title = normalizeTitle(input.title);
    const content = normalizeContent(input.content);
    return this.#store.transaction(() => {
      const count =
        this.#store.value<number>("SELECT COUNT(*) FROM quick_message") ?? 0;
      if (count >= QUICK_MESSAGE_MAX_COUNT) {
        throw new Refusal(
          "limit_reached",
          `At most ${String(QUICK_MESSAGE_MAX_COUNT)} quick messages can be saved.`,
          { limit: QUICK_MESSAGE_MAX_COUNT },
        );
      }
      const maxPosition = this.#store.value<number | null>(
        "SELECT MAX(position) FROM quick_message",
      );
      const position =
        maxPosition === undefined || maxPosition === null ? 0 : maxPosition + 1;
      const now = this.#now();
      const id = newId();
      this.#store.run(
        "INSERT INTO quick_message (id, title, content, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        id,
        title,
        content,
        position,
        now,
        now,
      );
      return {
        id,
        title,
        content,
        position,
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  update(input: {
    id: string;
    title?: string | undefined;
    content?: string | undefined;
  }): QuickMessageView {
    if (input.title === undefined && input.content === undefined) {
      throw new Refusal(
        "bad_args",
        "Provide a title or content to update the quick message.",
      );
    }
    const nextTitle =
      input.title === undefined ? undefined : normalizeTitle(input.title);
    const nextContent =
      input.content === undefined ? undefined : normalizeContent(input.content);
    return this.#store.transaction(() => {
      const existing = this.get(input.id);
      if (existing === undefined) {
        throw new Refusal("not_found", "Quick message not found.", {
          id: input.id,
        });
      }
      const title = nextTitle ?? existing.title;
      const content = nextContent ?? existing.content;
      const updatedAt = this.#now();
      this.#store.run(
        "UPDATE quick_message SET title = ?, content = ?, updated_at = ? WHERE id = ?",
        title,
        content,
        updatedAt,
        input.id,
      );
      return {
        ...existing,
        title,
        content,
        updatedAt,
      };
    });
  }

  delete(id: string): boolean {
    return this.#store.transaction(() => {
      const result = this.#store.run(
        "DELETE FROM quick_message WHERE id = ?",
        id,
      );
      if (result.changes === 0) {
        throw new Refusal("not_found", "Quick message not found.", { id });
      }
      const remaining = this.#store.all<Row>(
        "SELECT id FROM quick_message ORDER BY position ASC, created_at ASC, rowid ASC",
      );
      remaining.forEach((row, index) => {
        this.#store.run(
          "UPDATE quick_message SET position = ? WHERE id = ?",
          index,
          String(row.id),
        );
      });
      return true;
    });
  }

  reorder(ids: readonly string[]): QuickMessageView[] {
    return this.#store.transaction(() => {
      const existing = this.list();
      const existingIds = new Set(existing.map((item) => item.id));
      const unique = new Set(ids);
      if (
        ids.length !== existing.length ||
        unique.size !== ids.length ||
        ids.some((id) => !existingIds.has(id))
      ) {
        throw new Refusal(
          "bad_args",
          "Reorder ids must list every saved quick message exactly once.",
        );
      }
      const now = this.#now();
      ids.forEach((id, index) => {
        this.#store.run(
          "UPDATE quick_message SET position = ?, updated_at = ? WHERE id = ?",
          index,
          now,
          id,
        );
      });
      return this.list();
    });
  }
}

export function registerQuickMessages(deps: {
  wire: Wire;
  store: Store;
  now?: (() => number) | undefined;
}): () => void {
  const quickMessages = new QuickMessagesStore(deps.store, deps.now);
  const { wire } = deps;
  const offs = [
    publish(
      wire,
      "quickMessages",
      {
        list: () => quickMessages.list(),
      },
      { eager: true },
    ),
    op(wire, "quickMessages", "list", () => ({
      items: quickMessages.list(),
    })),
    op(wire, "quickMessages", "create", (args) => {
      const item = quickMessages.create({
        title: args.string("title"),
        content: args.string("content"),
      });
      wire.pushNow("quickMessages");
      return { item };
    }),
    op(wire, "quickMessages", "update", (args) => {
      const id = args.string("id");
      const title = args.optionalString("title");
      const content = args.optionalString("content");
      const item = quickMessages.update({ id, title, content });
      wire.pushNow("quickMessages");
      return { item };
    }),
    op(wire, "quickMessages", "delete", (args) => {
      const deleted = quickMessages.delete(args.string("id"));
      wire.pushNow("quickMessages");
      return { deleted };
    }),
    op(wire, "quickMessages", "reorder", (args) => {
      if (args.raw("ids") === undefined) {
        throw new Refusal("bad_args", "quickMessages.reorder needs ids");
      }
      const items = quickMessages.reorder(args.strings("ids"));
      wire.pushNow("quickMessages");
      return { items };
    }),
  ];
  return () => {
    for (const off of offs) off();
  };
}
