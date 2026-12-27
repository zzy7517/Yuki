/*
 * The files messages and comments carry (`attachments.ts`), on their own: a file made of its
 * chunks, what a chunk that did not arrive does, the two limits, a name that cannot climb out of
 * the directory, who may claim a file and who may not, and what a reader is told of one.
 */
import { expectPresent } from "../../../test/expect-present";
import {
  type AttachmentView,
  ATTACH_CHUNK_BYTES,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
} from "@yuki/client-contracts";

import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  attachmentBytes,
  Attachments,
  DRAFT_ATTACHMENT_TTL,
  fileSize,
  MAX_IMAGES,
  storedName,
} from "../src/attachments";
import { putBytes, type LinkAccess } from "../src/ssh/transfer";
import { shellQuote, spawnSshStream } from "../src/ssh/run";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "@yuki/host-core/store";
import { projectRows } from "./project-rows";

const NOW = 1_800_000_000_000;
const sh = promisify(execFile);

interface Opened {
  attachments: Attachments;
  /** The directory the files are in, and the one everything is under. */
  files: string;
  store: Store;
  close(): void;
}

const opened: Opened[] = [];

function open(now: () => number = () => NOW): Opened {
  const root = mkdtempSync(join(tmpdir(), "yuki-attachments-"));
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
  const files = join(root, "attachments");
  const one: Opened = {
    attachments: new Attachments(store, { dir: files, now }),
    files,
    store,
    close() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  opened.push(one);
  return one;
}

afterEach(() => {
  for (const one of opened.splice(0)) {
    one.close();
  }
});

const owner = { kind: "conversation" as const, id: "c-1" };
const picture = "image/png";

/** One chunk of a file, as a client sends it. */
function chunk(
  uploadId: string,
  index: number,
  last: boolean,
  bytes: Uint8Array,
  over: { name?: string; contentType?: string } = {},
) {
  return {
    uploadId,
    name: over.name ?? "shot.png",
    contentType: over.contentType ?? picture,
    index,
    last,
    data: Buffer.from(bytes).toString("base64"),
  };
}

/** A file sent whole, in the chunks a client would make of it. */
async function whole(
  at: Attachments,
  uploadId: string,
  bytes: Uint8Array,
  over: { name?: string; contentType?: string } = {},
): Promise<AttachmentView> {
  let sent: AttachmentView | null = null;
  for (
    let offset = 0, index = 0;
    offset < bytes.length || index === 0;
    offset += ATTACH_CHUNK_BYTES, index++
  ) {
    const part = bytes.subarray(offset, offset + ATTACH_CHUNK_BYTES);
    sent = await at.put(
      owner,
      chunk(
        uploadId,
        index,
        offset + ATTACH_CHUNK_BYTES >= bytes.length,
        part,
        over,
      ),
    );
  }
  return expectPresent(sent);
}

describe("a file carried by a message", () => {
  it("is made of its chunks, and is read back whole under its own name", async () => {
    const at = open().attachments;
    const bytes = Buffer.from("\u0089PNG not really, but bytes all the same");
    const first = await at.put(
      owner,
      chunk("up-1", 0, false, bytes.subarray(0, 10)),
    );
    expect(first).toBeNull();
    const made = await at.put(
      owner,
      chunk("up-1", 1, true, bytes.subarray(10)),
    );
    expect(made).toEqual({
      id: "up-1",
      name: "shot.png",
      contentType: picture,
      size: bytes.byteLength,
    });
    const read = await at.read("up-1");
    expect(read?.attachment).toEqual(made);
    expect(readFileSync(expectPresent(read).path)).toEqual(bytes);
    // Its name is what the row says, and it is not where the chunks were staged.
    expect(expectPresent(read).path.endsWith("/c-1/up-1-shot.png")).toBe(true);
    expect(expectPresent(read).path).not.toContain(".incoming");
  });

  it("is not made while a chunk is missing, and is made once that one is sent", async () => {
    const at = open().attachments;
    await at.put(owner, chunk("up-2", 0, false, Buffer.from("one")));
    await expect(
      at.put(owner, chunk("up-2", 2, true, Buffer.from("three"))),
    ).rejects.toMatchObject({ problem: { code: "missing_chunks" } });
    expect(await at.read("up-2")).toBeUndefined();
    await at.put(owner, chunk("up-2", 1, false, Buffer.from("two")));
    const made = await at.put(
      owner,
      chunk("up-2", 2, true, Buffer.from("three")),
    );
    expect(made?.size).toBe("onetwothree".length);
    expect(
      readFileSync(expectPresent(await at.read("up-2")).path, "utf8"),
    ).toBe("onetwothree");
  });

  it("is not made twice as a message's, and a chunk sent again is the same chunk", async () => {
    const at = open().attachments;
    await whole(at, "up-3", Buffer.from("abc"));
    expect(at.claim(owner, ["up-3"]).map((file) => file.id)).toEqual(["up-3"]);
    await expect(
      at.put(owner, chunk("up-3", 0, true, Buffer.from("abc"))),
    ).rejects.toMatchObject({ problem: { code: "already_sent" } });
    expect(() => at.claim(owner, ["up-3"])).toThrow(/already carries/u);
  });

  it("keeps a description's files across an edit, and claims only the new ones", async () => {
    const opened = open();
    const task = { kind: "task" as const, id: "t-desc" };
    opened.store.run(
      `INSERT INTO task (id, title, description, status, created_at, updated_at)
       VALUES ('t-desc', 'Desc', '', 'todo', 0, 0)`,
    );
    const at = opened.attachments;
    const put = (id: string, bytes: Buffer) =>
      at.put(task, chunk(id, 0, true, bytes));
    await put("up-desc-a", Buffer.from("a"));
    await put("up-desc-b", Buffer.from("b"));
    expect(at.keep(task, ["up-desc-a"], []).map((file) => file.id)).toEqual([
      "up-desc-a",
    ]);
    // A second save that keeps a and adds b: a stays, b is claimed.
    expect(
      at
        .keep(task, ["up-desc-a", "up-desc-b"], ["up-desc-a"])
        .map((file) => file.id),
    ).toEqual(["up-desc-a", "up-desc-b"]);
    // A file already claimed for a comment cannot sneak onto the description.
    await put("up-desc-c", Buffer.from("c"));
    at.claim(task, ["up-desc-c"]);
    expect(() =>
      at.keep(task, ["up-desc-a", "up-desc-c"], ["up-desc-a"]),
    ).toThrow(/already carries/u);
  });

  it("takes back a file nothing carries, and not one that a message has", async () => {
    const at = open().attachments;
    await whole(at, "up-4", Buffer.from("abc"));
    expect(await at.drop(owner, "up-4")).toBe(true);
    expect(await at.read("up-4")).toBeUndefined();
    expect(await at.drop(owner, "up-4")).toBe(false);
    await whole(at, "up-5", Buffer.from("abc"));
    at.claim(owner, ["up-5"]);
    expect(await at.drop(owner, "up-5")).toBe(false);
    expect(await at.read("up-5")).toBeDefined();
  });

  it("belongs to the place it was uploaded for", async () => {
    const at = open().attachments;
    await whole(at, "up-6", Buffer.from("abc"));
    expect(() => at.claim({ kind: "task", id: "t-1" }, ["up-6"])).toThrow(
      /no such file/u,
    );
    expect(() => at.claim(owner, ["up-6", "nobody"])).toThrow(/no such file/u);
    // Nothing was claimed by the refusals above: the file is still a draft's.
    expect(at.claim(owner, ["up-6"])).toHaveLength(1);
  });

  it("is refused when one message names more files than it may carry", async () => {
    const at = open().attachments;
    const ids = Array.from(
      { length: MAX_ATTACHMENTS + 1 },
      (_, index) => `up-many-${index}`,
    );
    for (const id of ids) {
      await whole(at, id, Buffer.from("x"));
    }
    expect(() => at.claim(owner, ids)).toThrow(/at most/u);
  });

  it("is at most the size a message may carry", async () => {
    const at = open().attachments;
    const bytes = Buffer.alloc(MAX_ATTACHMENT_BYTES + ATTACH_CHUNK_BYTES, 7);
    await expect(whole(at, "up-big", bytes)).rejects.toMatchObject({
      problem: { code: "file_too_large" },
    });
    expect(await at.read("up-big")).toBeUndefined();
  });

  it("is not a path, whatever name it was uploaded with", async () => {
    expect(storedName("../../etc/passwd")).toBe("-..-etc-passwd");
    expect(storedName("../..")).toBe("file");
    expect(storedName("")).toBe("file");
    expect(storedName(String.raw`a/b\c:d.png`)).toBe("a-b-c-d.png");
    const one = open();
    const made = await whole(one.attachments, "up-7", Buffer.from("abc"), {
      name: "../../outside.png",
    });
    const read = await one.attachments.read(made.id);
    // It is inside the upload's own directory, whatever the name says: no segment climbs out.
    expect(expectPresent(read).path).toBe(
      `${one.files}/c-1/${made.id}-${made.name}`,
    );
    expect(dirname(expectPresent(read).path)).toBe(`${one.files}/c-1`);
    // The name a page shows is the one that was sent, less what could not be stored.
    expect(made.name).toBe("-..-outside.png");
  });
});

describe("what a reader is told of a file", () => {
  const file: AttachmentView = {
    id: "up-8",
    name: "shot.png",
    contentType: picture,
    size: 240 * 1024,
  };

  it("is where it is on this machine, or why it could not be handed over", async () => {
    const at = open().attachments;
    const path = at.pathOf(owner, file.id, file.name);
    // The bytes are there: a file that is not is "deleted", which is another reason.
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.alloc(8));
    expect((await at.tell(owner, [file], true)).lines).toEqual([
      `- shot.png (image/png, 240 KB): open it at ${path}`,
    ]);
    expect((await at.tell(owner, [file], false)).lines).toEqual([
      "- shot.png (image/png, 240 KB): not available in this session",
    ]);
  });

  // Its place is taken by a link that leads only to itself: there, and not to be read.
  const unreadable = (path: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    rmSync(path, { force: true });
    symlinkSync(path, path);
  };

  it("is said to be there and not readable when it is, which is neither gone nor elsewhere", async () => {
    const one = open();
    const path = one.attachments.pathOf(owner, file.id, file.name);
    unreadable(path);
    expect((await one.attachments.tell(owner, [file], true)).lines).toEqual([
      `- shot.png (image/png, 240 KB): on disk but could not be read`,
    ]);
    // And to a reader on another machine, which reads it here to push it there.
    const pushing = new Attachments(one.store, {
      dir: one.files,
      send: async () => "/elsewhere/shot.png",
    });
    expect(
      (await pushing.tell(owner, [file], false, { machineId: "m-2" })).lines,
    ).toEqual([
      "- shot.png (image/png, 240 KB): on disk but could not be read",
    ]);
  });

  it("is refused as unreadable when its bytes are there and cannot be read, and is nothing to an id that is nobody's", async () => {
    const one = open();
    const view = await whole(one.attachments, "up-9", Buffer.from("abc"));
    unreadable(one.attachments.pathOf(owner, view.id, view.name));
    await expect(one.attachments.read("up-9")).rejects.toMatchObject({
      problem: { code: "unreadable" },
    });
    expect(await one.attachments.read("nobody")).toBeUndefined();
  });

  it("has its bytes read where they are, with the two ways they cannot be told apart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-bytes-"));
    try {
      writeFileSync(join(dir, "a"), "abc");
      expect((await attachmentBytes(join(dir, "a"))).toString()).toBe("abc");
      await expect(attachmentBytes(join(dir, "none"))).rejects.toMatchObject({
        problem: { code: "not_found" },
      });
      unreadable(join(dir, "loop"));
      await expect(attachmentBytes(join(dir, "loop"))).rejects.toMatchObject({
        problem: { code: "unreadable" },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("puts at most 4 images on the turn and names every file that was not", async () => {
    const at = open().attachments;
    const pictures = Array.from({ length: MAX_IMAGES + 1 }, (_, index) => ({
      id: `up-img-${index}`,
      name: `shot-${index}.png`,
      contentType: picture,
      size: 100,
    }));
    const note = {
      id: "up-note",
      name: "notes.txt",
      contentType: "text/plain",
      size: 12,
    };
    for (const one of [...pictures, note]) {
      const path = at.pathOf(owner, one.id, one.name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.alloc(8));
    }
    const told = await at.tell(owner, [...pictures, note], true);
    expect(told.images).toEqual(
      pictures.slice(0, MAX_IMAGES).map((one) => ({
        path: at.pathOf(owner, one.id, one.name),
        mediaType: picture,
      })),
    );
    expect(told.lines[MAX_IMAGES]).toBe(
      `- shot-${MAX_IMAGES}.png (image/png, 100 B): only the first ${MAX_IMAGES} images were sent`,
    );
    expect(told.lines[MAX_IMAGES + 1]).toBe(
      `- notes.txt (text/plain, 12 B): open it at ${at.pathOf(owner, note.id, note.name)}`,
    );
    const dropped = await at.tell(owner, pictures.slice(0, 2), true, {
      images: false,
    });
    expect(dropped.images).toEqual([]);
    expect(dropped.lines).toEqual([
      "- shot-0.png (image/png, 100 B): this runtime takes no images",
      "- shot-1.png (image/png, 100 B): this runtime takes no images",
    ]);
  });

  it("does not write a remote file that is already the same size", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-put-"));
    try {
      const file = join(dir, "shot.png");
      const bytes = Buffer.from("already-there");
      writeFileSync(file, bytes);
      let writes = 0;
      const link: LinkAccess = {
        async command(script) {
          const run = await sh("sh", ["-c", script]);
          return { code: 0, stdout: run.stdout, stderr: run.stderr };
        },
        stream() {
          writes += 1;
          return Promise.reject(new Error("the file was written again"));
        },
        deploying() {},
        note() {},
      };
      expect(await putBytes(link, shellQuote(file), bytes)).toBe(file);
      expect(writes).toBe(0);
      expect(readFileSync(file)).toEqual(bytes);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits no longer than a transfer's time for a machine that stops taking the file: the file is not handed over", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-put-"));
    // An ssh whose machine stopped taking the file: its stream never ends until it is stopped.
    const standing = spawnSshStream(process.execPath, [
      "-e",
      "setInterval(() => undefined, 1000)",
    ]);
    try {
      const file = join(dir, "shot.png");
      const link: LinkAccess = {
        async command(script) {
          const run = await sh("sh", ["-c", script]);
          return { code: 0, stdout: run.stdout, stderr: run.stderr };
        },
        stream: () => Promise.resolve(standing),
        deploying() {},
        note() {},
        // The fifteen minutes a transfer has, short for the test.
        transferMs: 50,
      };
      const put = await Promise.race([
        putBytes(link, shellQuote(file), Buffer.from("going nowhere")),
        new Promise((resolve) => {
          setTimeout(() => {
            resolve("still waiting");
          }, 2000);
        }),
      ]);
      expect(put).toBeUndefined();
      expect(standing.ended()).toBe(true);
    } finally {
      if (!standing.ended()) {
        standing.kill();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says a size the way a sentence does", () => {
    expect(fileSize(512)).toBe("512 B");
    expect(fileSize(2048)).toBe("2 KB");
    expect(fileSize(1_500_000)).toBe("1.4 MB");
    expect(fileSize(20 * 1024 * 1024)).toBe("20 MB");
  });
});

describe("a draft's uploads", () => {
  it("are swept once a day has passed, and not before", async () => {
    let now = NOW;
    const one = open(() => now);
    await whole(one.attachments, "up-9", Buffer.from("abc"));
    // A file a message carries is not a draft's, whenever it was uploaded.
    await whole(one.attachments, "up-10", Buffer.from("abc"));
    one.attachments.claim(owner, ["up-10"]);
    now = NOW + DRAFT_ATTACHMENT_TTL - 1;
    expect(await one.attachments.sweep()).toBe(0);
    expect(await one.attachments.read("up-9")).toBeDefined();
    now = NOW + DRAFT_ATTACHMENT_TTL + 1;
    expect(await one.attachments.sweep()).toBe(1);
    expect(await one.attachments.read("up-9")).toBeUndefined();
    expect(await one.attachments.read("up-10")).toBeDefined();
  });
});
