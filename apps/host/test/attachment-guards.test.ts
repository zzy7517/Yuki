/*
 * The ways a file a message carries could go wrong, taken one at a time: names that could climb out
 * of the directory or lose the extension a reader needs, upload ids that are not ids, chunks out of
 * order or sent twice, two finalises at once, and the port answering nothing it should not —
 * including never letting a file be read as a page on the host's own origin. Each case here is one
 * that would be a bug if it passed, so they are kept beside the happy paths (`attachments.test.ts`).
 */
import { expectPresent } from "../../../test/expect-present";
import {
  type AttachmentView,
  ATTACH_CHUNK_BYTES,
  MAX_ATTACHMENT_BYTES,
} from "@yuki/client-contracts";

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Attachments, storedName } from "../src/attachments";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "@yuki/host-core/store";
import { projectRows } from "./project-rows";
import { createSite } from "../src/http";

const NOW = 1_800_000_000_000;
const owner = { kind: "conversation" as const, id: "c-1" };

const opened: { close(): void; attachments: Attachments; root: string }[] = [];

function open(): { attachments: Attachments; root: string; store: Store } {
  const root = mkdtempSync(join(tmpdir(), "yuki-attack-"));
  const db = openDatabase(join(root, "host.db"));
  applyMigrations(
    db,
    loadMigrations(
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    ),
  );
  const store = new Store(db);
  // A file's row names the place it was uploaded for, so the place has to be there.
  store.run(
    "INSERT INTO machine (id, kind, name, created_at) VALUES ('m-1', 'primary', 'Here', 0)",
  );
  projectRows(db, { id: "p-1", machineId: "m-1", path: "/work", name: "Work" });
  store.run(
    "INSERT INTO conversation (id, project_id, kind, name, created_at, updated_at) VALUES ('c-1', 'p-1', 'group', 'A group', 0, 0)",
  );
  const attachments = new Attachments(store, {
    dir: join(root, "attachments"),
    now: () => NOW,
  });
  opened.push({
    root,
    attachments,
    close() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  });
  return { attachments, root, store };
}

afterEach(() => {
  for (const one of opened.splice(0)) {
    one.close();
  }
});

const chunk = (
  index: number,
  last: boolean,
  bytes: Uint8Array,
  over: {
    id?: string;
    name?: string;
  } = {},
) => ({
  uploadId: over.id ?? "up",
  name: over.name ?? "shot.png",
  contentType: "image/png",
  index,
  last,
  data: Buffer.from(bytes).toString("base64"),
});

describe("names", () => {
  it("keeps an extension a reader needs when the name is cut short", () => {
    const long = `${"a".repeat(300)}.png`;
    expect(storedName(long).endsWith(".png")).toBe(true);
    expect(storedName(long).length).toBeLessThanOrEqual(120);
    // Not every dot makes an extension.
    expect(storedName("a.diff.too long and not an extension")).toBe(
      "a.diff.too long and not an extension".replaceAll(" ", " "),
    );
    expect(storedName("..")).toBe("file");
    expect(storedName("...")).toBe("file");
    expect(storedName("-.-")).toBe("file");
    expect(storedName("a\u0000b")).toBe("a-b");
    expect(storedName(String.raw`a\b`)).toBe("a-b");
    expect(storedName("%2e%2e%2fetc")).toBe("%2e%2e%2fetc");
  });

  it("refuses an upload id that is not one", async () => {
    const { attachments } = open();
    for (const id of ["../x", "a/b", "", ".", "a".repeat(200), "a b"]) {
      await expect(
        attachments.put(owner, chunk(0, true, Buffer.from("x"), { id })),
      ).rejects.toMatchObject({ problem: { code: "bad_upload_id" } });
    }
  });
});

describe("chunks", () => {
  it("does not make a file of a gap, and does not lose the ones that arrived", async () => {
    const { attachments } = open();
    await attachments.put(owner, chunk(0, false, Buffer.from("one")));
    await attachments.put(owner, chunk(2, false, Buffer.from("three")));
    await expect(
      attachments.put(owner, chunk(3, true, Buffer.from("four"))),
    ).rejects.toMatchObject({ problem: { code: "missing_chunks" } });
    // The gap is filled and the file is made: nothing staged was thrown away.
    await attachments.put(owner, chunk(1, false, Buffer.from("two")));
    const made = await attachments.put(
      owner,
      chunk(3, true, Buffer.from("four")),
    );
    expect(made?.size).toBe("onetwothreefour".length);
  });

  it("puts a file together twice at once without mixing the two", async () => {
    const { attachments } = open();
    const bytes = Buffer.alloc(ATTACH_CHUNK_BYTES * 2 + 7, 9);
    for (let index = 0; index < 2; index++) {
      await attachments.put(
        owner,
        chunk(
          index,
          false,
          bytes.subarray(
            index * ATTACH_CHUNK_BYTES,
            (index + 1) * ATTACH_CHUNK_BYTES,
          ),
        ),
      );
    }
    // Two last chunks for the same upload, both finalising the same staged bytes.
    const [one, two] = await Promise.all([
      attachments.put(
        owner,
        chunk(2, true, bytes.subarray(2 * ATTACH_CHUNK_BYTES)),
      ),
      attachments.put(
        owner,
        chunk(2, true, bytes.subarray(2 * ATTACH_CHUNK_BYTES)),
      ),
    ]);
    expect(one).toEqual(two);
    expect(one?.size).toBe(bytes.byteLength);
    const read = await attachments.read("up");
    expect(statSync(expectPresent(read).path).size).toBe(bytes.byteLength);
    // No half-written file is left beside it.
    const kept = readdirSync(join(expectPresent(read).path, ".."));
    expect(kept.filter((name) => name.endsWith(".part"))).toEqual([]);
  });

  it("refuses a chunk over the chunk size, and a file over the file size", async () => {
    const { attachments } = open();
    await expect(
      attachments.put(
        owner,
        chunk(0, true, Buffer.alloc(ATTACH_CHUNK_BYTES + 1)),
      ),
    ).rejects.toMatchObject({ problem: { code: "chunk_too_large" } });
    await expect(
      attachments.put(
        owner,
        chunk(0, true, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 1), {
          id: "huge-chunk",
        }),
      ),
    ).rejects.toMatchObject({ problem: { code: "chunk_too_large" } });
  });

  it("does not let one place's file become another place's, or change under a message", async () => {
    const { attachments } = open();
    await attachments.put(owner, chunk(0, true, Buffer.from("abc")));
    await expect(
      attachments.put(
        { kind: "task", id: "t-1" },
        chunk(0, true, Buffer.from("abc")),
      ),
    ).rejects.toMatchObject({ problem: { code: "not_yours" } });
    attachments.claim(owner, ["up"]);
    await expect(
      attachments.put(owner, chunk(0, true, Buffer.from("abcd"))),
    ).rejects.toMatchObject({ problem: { code: "already_sent" } });
  });
});

describe("the port", () => {
  const site = (attachments: Attachments) =>
    createSite({
      version: "test",
      attachments: { read: (id) => attachments.read(id) },
    });

  it("answers a draft's file — the page shows a draft's picture from it — and nothing else", async () => {
    const { attachments } = open();
    await attachments.put(owner, chunk(0, true, Buffer.from("\u0089PNG")));
    const draft = await site(attachments)(
      new Request("http://h/attachments/up"),
    );
    expect(draft?.status).toBe(200);
    // Anything that is not one id: no path, no climbing, no host's own files.
    for (const path of [
      "/attachments/",
      "/attachments/../host.db",
      "/attachments/up/../../host.db",
      "/attachments/%2e%2e%2fhost.db",
      "/attachments/up/",
      "/attachments/nobody",
    ]) {
      const answered = await site(attachments)(new Request(`http://h${path}`));
      expect(answered === undefined || answered.status === 404, path).toBe(
        true,
      );
    }
  });

  it("answers a file that is there and cannot be read as that, and one gone or unknown as no such file", async () => {
    const { attachments } = open();
    await attachments.put(
      owner,
      chunk(0, true, Buffer.from("\u0089PNG"), { id: "loop" }),
    );
    const path = attachments.pathOf(owner, "loop", "shot.png");
    // Its place is taken by a link that leads only to itself: there, and not to be read.
    rmSync(path);
    symlinkSync(path, path);
    const unreadable = await site(attachments)(
      new Request("http://h/attachments/loop"),
    );
    // Not 404, which says there is no such file: a reader that shows why would say it was deleted.
    expect(unreadable?.status).toBe(500);
    expect(await unreadable?.text()).toBe("could not be read");
    // Gone since it was made, or an id that is nobody's: no such file.
    await attachments.put(
      owner,
      chunk(0, true, Buffer.from("x"), { id: "gone" }),
    );
    rmSync(attachments.pathOf(owner, "gone", "shot.png"));
    expect(
      (await site(attachments)(new Request("http://h/attachments/gone")))
        ?.status,
    ).toBe(404);
  });

  it("never lets a file be read as a page on the host's own origin", async () => {
    const { attachments } = open();
    for (const [id, name, type] of [
      ["svg", "x.svg", "image/svg+xml"],
      ["html", "x.html", "text/html"],
      ["png-named-html", "x.png", "text/html"],
    ] as const) {
      const bytes = Buffer.from("<script>alert(1)</script>");
      await attachments.put(owner, {
        ...chunk(0, true, bytes, { id, name }),
        contentType: type,
      });
    }
    for (const id of ["svg", "html", "png-named-html"]) {
      const answered = await site(attachments)(
        new Request(`http://h/attachments/${id}`),
      );
      expect(expectPresent(answered).headers.get("content-type")).toBe(
        "application/octet-stream",
      );
      expect(
        expectPresent(answered).headers.get("x-content-type-options"),
      ).toBe("nosniff");
      expect(
        expectPresent(answered).headers.get("content-disposition"),
      ).toContain("attachment;");
    }
  });

  it("answers HEAD with the headers and no body", async () => {
    const { attachments } = open();
    await attachments.put(owner, chunk(0, true, Buffer.from("\u0089PNG")));
    const answered = await site(attachments)(
      new Request("http://h/attachments/up", { method: "HEAD" }),
    );
    expect(expectPresent(answered).status).toBe(200);
    expect(expectPresent(answered).headers.get("content-length")).toBe(
      String(Buffer.from("\u0089PNG").byteLength),
    );
    expect(await expectPresent(answered).text()).toBe("");
  });

  it("asks nothing of a file when the host serves no attachments", async () => {
    const bare = createSite({ version: "test" });
    const answered = await bare(new Request("http://h/attachments/up"));
    // No site directory and no attachments: this is a route of the app, as any other path is.
    expect(answered === undefined || answered.status === 404).toBe(true);
  });
});

describe("what a claim leaves behind", () => {
  it("keeps a file that a message carries out of the sweep", async () => {
    const { attachments } = open();
    await attachments.put(owner, chunk(0, true, Buffer.from("abc")));
    attachments.claim(owner, ["up"]);
    expect(await attachments.sweep(0)).toBe(0);
    expect(await attachments.read("up")).toBeDefined();
  });
});

/** A file as a message's row keeps it. */
const file: AttachmentView = {
  id: "up",
  name: "shot.png",
  contentType: "image/png",
  size: 4,
};

describe("what the agent is told", () => {
  it("never calls a file openable on a machine that cannot open it", async () => {
    const { attachments } = open();
    const path = attachments.pathOf(owner, file.id, file.name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from("png!"));
    const here = (await attachments.tell(owner, [file], true)).lines.join("\n");
    const there = (await attachments.tell(owner, [file], false)).lines.join(
      "\n",
    );
    expect(here).toContain("open it at ");
    expect(there).not.toContain("open it at");
    expect(there).toContain("not available in this session");
  });
});
