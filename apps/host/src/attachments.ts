/*
 * The files a message, a task's comment, or a task's description carries: where their bytes live,
 * who they belong to, and what the agent that reads them is told.
 *
 * A file arrives a chunk at a time (`conversations.attach`, `tasks.attach`), because a phone sends
 * a screenshot over a link that drops: chunks are staged under
 * `<data dir>/attachments/.incoming/<upload id>/<index>`, and the last one makes the file — one
 * pass to count its bytes and hash them, one write under
 * `<data dir>/attachments/<owner>/<id>-<name>`, one row. So the catalogue is the database and the
 * bytes are a file on disk: a reader streams one from disk (`http.ts`) and nothing holds twenty
 * megabytes in a string.
 *
 * An upload belongs to the conversation or the task it was made for — one of `conversation_id` and
 * `task_id`, a foreign key either way, so a place that goes takes its rows with it — and `sent`
 * says whether a message, comment or description carries it yet: taking a file out of a draft
 * drops it, a draft nobody sends is swept, and a file never moves to another owner, which is what
 * makes its id safe to hand to an agent. A file's own row is what says it is still wanted
 * (`sweep`), so no delete path has to remember it. A description keeps its set with `keep`: new
 * ids are claimed, ones it already named stay.
 *
 * Two owners, one module: the client asks the same three questions of a message's file and a
 * comment's (`attach`, `unattach`, `attachment`), and a second copy of the chunking, the limits and
 * the staging would be a second place for them to drift apart.
 *
 * What an agent is told of a file is a path on the machine it runs on: this machine's own file, or
 * a copy pushed there. One that cannot be handed over is still named, with why, so it is not read
 * as a message that carried nothing.
 */
import type { InputImage } from "@botiverse/oar";
import {
  type AttachmentView,
  ATTACH_CHUNK_BYTES,
  isPictureType,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
} from "@yuki/client-contracts";

import { createHash } from "node:crypto";
import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { newId, type Row, type Store, sqlNumber } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";

/** Who a file was uploaded for: the conversation of a message, or the task of a comment. */
export interface AttachmentOwner {
  kind: "conversation" | "task";
  id: string;
}

/** Staged upload held by an unsaved conversation draft until first send or discard. */
export interface DraftUpload {
  register: () => void;
  cleanup: () => Promise<void>;
}

/** The directory of one place's files: a conversation's id, or `task-<task id>`. */
function ownerDir(owner: AttachmentOwner): string {
  return owner.kind === "task" ? `task-${owner.id}` : owner.id;
}

/** One chunk of a file on its way: the wire's `attach`, less the owner. */
interface AttachmentChunk {
  /** The client's own id for the upload, which becomes the attachment's id. */
  uploadId: string;
  name: string;
  contentType?: string | undefined;
  index: number;
  /** The last chunk: what makes the file. */
  last?: boolean | undefined;
  /** The chunk's bytes, in base64. */
  data: string;
}

/** How long a file uploaded into a draft that was never sent is kept before the sweep takes it. */
export const DRAFT_ATTACHMENT_TTL = 24 * 60 * 60 * 1000;

/**
 * How many images one turn is shown. The rest are named, with why they were not: a model that is
 * handed a pile of pictures attends to none of them, and the first few are the ones just sent.
 */
export const MAX_IMAGES = 4;

/** Why a file was not handed over, in the one line the agent reads. No other wording. */
const NO_IMAGES = "this runtime takes no images";
const ONLY_FIRST = `only the first ${MAX_IMAGES} images were sent`;
const NOT_IN_SESSION = "not available in this session";
const DELETED = "deleted";
const UNREADABLE = "on disk but could not be read";

/** Whether nothing is at a path: no file there, or no directory on the way to it. */
const noneThere = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

/**
 * Why a file's bytes could not be read, as a refusal: there is no such file, or the file is
 * there and could not be read. The second is not said as the first, for "no such file" has a
 * reader take the file for deleted and ask for it again.
 */
const whyNotRead = (error: unknown): Refusal =>
  noneThere(error)
    ? new Refusal("not_found", "there is no such file")
    : new Refusal("unreadable", "the file is there and could not be read");

/** A file's bytes from where they are kept (`read` said where). */
export async function attachmentBytes(path: string): Promise<Buffer> {
  try {
    return await readFile(path);
  } catch (error) {
    throw whyNotRead(error);
  }
}

/** The most of a name that is kept: enough to read, short enough for any file system. */
const NAME_MAX = 120;

/** The name a file is stored under: never a path, never something that hides. */
export function storedName(name: string): string {
  const cleaned = name.replaceAll(/[\\/:*?"<>|\p{Cc}]/gu, "-").trim();
  const visible = cleaned.replace(/^\.+/u, "");
  if (visible === "") {
    return "file";
  }
  // A long name is cut from the middle of its stem, never at its extension: what a file is read
  // by is often its extension (a screenshot the agent is told to open, a `.diff`, a `.log`).
  const dot = visible.lastIndexOf(".");
  const tail = dot > 0 ? visible.slice(dot) : "";
  const extension = /^\.[A-Za-z0-9]{1,11}$/u.test(tail) ? tail : "";
  const stem = extension === "" ? visible : visible.slice(0, dot);
  const kept = `${stem.slice(0, NAME_MAX - extension.length)}${extension}`;
  // Dots and dashes say nothing of a file, and one that is only them would hide.
  return /^[.-]+$/u.test(kept) ? "file" : kept;
}

/** A size as a sentence says it: `12 KB`, `1.4 MB`. */
export function fileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1).replace(/\.0$/u, "") : Math.round(value)} ${units[unit]}`;
}

const COLUMNS =
  "id, conversation_id, task_id, name, content_type, size, sha256, sent, created_at";

function viewOf(row: Row): AttachmentView {
  return {
    id: row.id as string,
    name: row.name as string,
    contentType: row.content_type as string,
    size: Number(row.size),
  };
}

/** The most chunks one file can have, from the two limits the client also reads. */
const MAX_CHUNKS = Math.ceil(MAX_ATTACHMENT_BYTES / ATTACH_CHUNK_BYTES) + 1;

/** An upload id as a directory name: the client's uuid, and nothing that could climb out. */
const ID = /^[A-Za-z0-9_-]{1,128}$/u;

/**
 * Put one file's bytes on the machine an agent runs on. `path` is the file on this host.
 * Returns the path on that machine, or undefined when the bytes could not be put there: a failure
 * is swallowed, because a turn is never failed for a file that could not be handed over.
 */
type SendFile = (
  machineId: string,
  path: string,
  bytes: Buffer,
) => Promise<string | undefined>;

export class Attachments {
  readonly #store: Store;
  /** Where the files are: `<data dir>/attachments`, with the chunks staging beside them. */
  readonly #dir: string;
  readonly #now: () => number;
  /**
   * Push a file onto an SSH machine. Absent, a file for an agent there cannot be handed over, and
   * the line says so.
   */
  readonly #send: SendFile | undefined;

  constructor(
    store: Store,
    options: {
      dir: string;
      now?: (() => number) | undefined;
      send?: SendFile | undefined;
    },
  ) {
    this.#store = store;
    this.#dir = options.dir;
    this.#now = options.now ?? Date.now;
    this.#send = options.send;
  }

  /** Where a file's bytes are, once it has arrived: `<owner>/<id>-<name>`. */
  pathOf(owner: AttachmentOwner, id: string, name: string): string {
    return join(this.#dir, ownerDir(owner), `${id}-${storedName(name)}`);
  }

  /**
   * Where a row's file is, from the place it says it belongs to: a row names its owner in the
   * column a delete follows, so that is the column a path is built from.
   */
  #pathOf(row: Row): string {
    return this.pathOf(
      this.#ownerOf(row),
      row.id as string,
      row.name as string,
    );
  }

  /** The place a row says it belongs to, from the column a delete follows. */
  #ownerOf(row: Row): AttachmentOwner {
    return row.task_id === null || row.task_id === undefined
      ? { kind: "conversation", id: row.conversation_id as string }
      : { kind: "task", id: row.task_id as string };
  }

  /** Whether this row is one of that place's files, and not another's. */
  #mine(row: Row, owner: AttachmentOwner): boolean {
    return owner.kind === "conversation"
      ? row.conversation_id === owner.id
      : row.task_id === owner.id;
  }

  /**
   * One chunk of a file: `null` while it is still coming, its row when this was the last chunk.
   *
   * A chunk may be sent again (a reply lost on the way back does not lose the upload): the same
   * index overwrites its staged bytes and the same file is made again, as long as no message
   * carries it yet.
   */
  async put(
    owner: AttachmentOwner,
    chunk: AttachmentChunk,
    draft?: Map<string, DraftUpload>,
  ): Promise<AttachmentView | null> {
    if (!ID.test(chunk.uploadId)) {
      throw new Refusal(
        "bad_upload_id",
        "an upload id is letters, digits, dashes and underscores",
      );
    }
    if (
      !Number.isInteger(chunk.index) ||
      chunk.index < 0 ||
      chunk.index >= MAX_CHUNKS
    ) {
      throw new Refusal("bad_chunk", "a chunk's index is a number from 0");
    }
    const bytes = Buffer.from(chunk.data, "base64");
    if (bytes.byteLength > ATTACH_CHUNK_BYTES) {
      throw new Refusal(
        "chunk_too_large",
        `a chunk carries at most ${fileSize(ATTACH_CHUNK_BYTES)}`,
      );
    }
    const name = storedName(chunk.name);
    const contentType = chunk.contentType ?? "application/octet-stream";
    const earlier = this.#row(chunk.uploadId);
    if (earlier !== undefined) {
      if (Number(earlier.sent) === 1) {
        throw new Refusal(
          "already_sent",
          "a message already carries this file",
        );
      }
      if (!this.#mine(earlier, owner)) {
        throw new Refusal("not_yours", "this file belongs to another place");
      }
    }
    const staging = join(this.#dir, ".incoming", chunk.uploadId);
    await mkdir(staging, { recursive: true });
    await writeFile(join(staging, String(chunk.index)), bytes);
    if (chunk.last !== true) {
      return null;
    }
    // The file is whole: its chunks in order, counted and hashed as they are put together under
    // the name it will keep. A chunk that is not there is a file that is not whole: the ones that
    // arrived stay staged, and the upload goes on when the missing one is sent again.
    const id = chunk.uploadId;
    const path = this.pathOf(owner, id, name);
    // A chunk sent again makes the file again; a name of its own for the making means two of them
    // in flight at once put their own bytes together instead of into one another's file.
    const part = `${path}.${newId()}.part`;
    await mkdir(join(this.#dir, ownerDir(owner)), { recursive: true });
    const hash = createHash("sha256");
    let size = 0;
    try {
      for (let index = 0; ; index++) {
        let bytes: Buffer;
        try {
          bytes = await readFile(join(staging, String(index)));
        } catch {
          if (index === 0) {
            throw new Refusal(
              "missing_chunks",
              "no chunk of this file arrived",
            );
          }
          if (index <= chunk.index) {
            throw new Refusal(
              "missing_chunks",
              `chunk ${index} of this file did not arrive; send it again`,
              { index },
            );
          }
          break;
        }
        size += bytes.byteLength;
        if (size > MAX_ATTACHMENT_BYTES) {
          throw new Refusal(
            "file_too_large",
            `a file carried by a message is at most ${fileSize(MAX_ATTACHMENT_BYTES)}`,
          );
        }
        hash.update(bytes);
        await appendFile(part, bytes);
      }
      await rename(part, path);
    } catch (error) {
      // What was being put together is not a file: the chunks stay staged, and the next attempt
      // starts from them.
      await rm(part, { force: true });
      // The chunks of a file that is already made are gone, because a last chunk that arrived
      // once is sent again (its reply was lost on the way back, or two of them raced): the answer
      // is the file, not a complaint about bytes that are already in it.
      const made = this.#row(id);
      if (
        error instanceof Refusal &&
        error.problem.code === "missing_chunks" &&
        made !== undefined &&
        Number(made.sent) === 0
      ) {
        return viewOf(made);
      }
      throw error;
    }
    await rm(staging, { recursive: true, force: true });
    const view: AttachmentView = { id, name, contentType, size };
    const digest = hash.digest("hex");
    const register = (): void => {
      // A staged id may have been claimed elsewhere while its draft was open.
      if (draft && this.#row(id)) {
        throw new Refusal("already_sent", "This upload id is already in use");
      }

      this.#store.run(
        "INSERT INTO attachment (id, conversation_id, task_id, name, content_type, size, sha256, sent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, content_type = excluded.content_type, size = excluded.size, sha256 = excluded.sha256",
        id,
        owner.kind === "conversation" ? owner.id : null,
        owner.kind === "task" ? owner.id : null,
        name,
        contentType,
        size,
        digest,
        this.#now(),
      );
    };
    if (
      draft &&
      !this.#store.value("SELECT 1 FROM conversation WHERE id = ?", owner.id)
    ) {
      draft.set(id, {
        register,
        cleanup: () => this.#discard(owner, id, name),
      });
    } else {
      this.#store.transaction(register);
    }
    return view;
  }

  /**
   * A file that arrived whole, from a chat platform rather than a client's chunks.
   * It is unsent until a message claims it, the same as the last chunk of an upload.
   */
  async save(
    owner: AttachmentOwner,
    file: { name: string; contentType?: string | undefined; bytes: Buffer },
  ): Promise<AttachmentView> {
    if (file.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Refusal(
        "file_too_large",
        `a file carried by a message is at most ${fileSize(MAX_ATTACHMENT_BYTES)}`,
      );
    }
    const id = newId();
    const name = storedName(file.name);
    const contentType = file.contentType ?? "application/octet-stream";
    const path = this.pathOf(owner, id, name);
    await mkdir(join(this.#dir, ownerDir(owner)), { recursive: true });
    await writeFile(path, file.bytes);
    const view: AttachmentView = {
      id,
      name,
      contentType,
      size: file.bytes.byteLength,
    };
    this.#store.transaction(() => {
      this.#store.run(
        "INSERT INTO attachment (id, conversation_id, task_id, name, content_type, size, sha256, sent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)",
        id,
        owner.kind === "conversation" ? owner.id : null,
        owner.kind === "task" ? owner.id : null,
        name,
        contentType,
        file.bytes.byteLength,
        createHash("sha256").update(file.bytes).digest("hex"),
        this.#now(),
      );
    });
    return view;
  }

  /** Takes back a file no message carries yet. False when there is none to take back. */
  async drop(owner: AttachmentOwner, id: string): Promise<boolean> {
    const row = this.#row(id);
    if (
      row === undefined ||
      Number(row.sent) === 1 ||
      !this.#mine(row, owner)
    ) {
      return false;
    }
    this.#store.run("DELETE FROM attachment WHERE id = ?", id);
    await this.#discard(owner, id, row.name as string);
    return true;
  }

  /**
   * The files one message or comment carries, in the order they were named: refused when one is
   * unknown, another place's, or a message's already.
   *
   * Call it inside the write that records them: a send that fails leaves its files unsent, and the
   * same ids can be sent again.
   */
  claim(owner: AttachmentOwner, ids: readonly string[]): AttachmentView[] {
    return this.#store.transaction(() => this.#claimed(owner, ids));
  }

  /**
   * Put a retracted message's files back into draft state (`sent = 0`) so the sender can edit and
   * re-send them without uploading again. Call inside the write that removes the message.
   */
  unclaim(owner: AttachmentOwner, ids: readonly string[]): void {
    const wanted = [...new Set(ids)];
    if (wanted.length === 0) {
      return;
    }
    this.#store.transaction(() => {
      for (const id of wanted) {
        const row = this.#row(id);
        if (row === undefined || !this.#mine(row, owner)) {
          continue;
        }
        this.#store.run("UPDATE attachment SET sent = 0 WHERE id = ?", id);
      }
    });
  }

  /**
   * The files a task's description keeps: new ones are claimed, ones it already named stay.
   * Ids it no longer names stay claimed on the task until the task goes (a description edit does
   * not delete bytes). Call inside the write that records the description.
   */
  keep(
    owner: AttachmentOwner,
    ids: readonly string[],
    previous: readonly string[],
  ): AttachmentView[] {
    return this.#store.transaction(() =>
      this.#kept(owner, ids, new Set(previous)),
    );
  }

  #claimed(owner: AttachmentOwner, ids: readonly string[]): AttachmentView[] {
    const wanted = [...new Set(ids)];
    if (wanted.length > MAX_ATTACHMENTS) {
      throw new Refusal(
        "too_many_files",
        `a message carries at most ${MAX_ATTACHMENTS} files`,
      );
    }
    const views = wanted.map((id) => {
      const row = this.#row(id);
      if (row === undefined || !this.#mine(row, owner)) {
        throw new Refusal(
          "unknown_attachment",
          "there is no such file to send",
          {
            id,
          },
        );
      }
      if (Number(row.sent) === 1) {
        throw new Refusal(
          "already_sent",
          "a message already carries this file",
          {
            id,
          },
        );
      }
      return viewOf(row);
    });
    for (const view of views) {
      this.#store.run("UPDATE attachment SET sent = 1 WHERE id = ?", view.id);
    }
    return views;
  }

  #kept(
    owner: AttachmentOwner,
    ids: readonly string[],
    previous: ReadonlySet<string>,
  ): AttachmentView[] {
    const wanted = [...new Set(ids)];
    if (wanted.length > MAX_ATTACHMENTS) {
      throw new Refusal(
        "too_many_files",
        `a message carries at most ${MAX_ATTACHMENTS} files`,
      );
    }
    const views = wanted.map((id) => {
      const row = this.#row(id);
      if (row === undefined || !this.#mine(row, owner)) {
        throw new Refusal(
          "unknown_attachment",
          "there is no such file to send",
          {
            id,
          },
        );
      }
      if (Number(row.sent) === 1) {
        if (!previous.has(id)) {
          throw new Refusal(
            "already_sent",
            "a message already carries this file",
            {
              id,
            },
          );
        }
        return viewOf(row);
      }
      return viewOf(row);
    });
    for (const view of views) {
      this.#store.run("UPDATE attachment SET sent = 1 WHERE id = ?", view.id);
    }
    return views;
  }

  /**
   * One file, by id — a draft's as well as a message's, because a draft's picture is shown from the
   * host's copy after the app is opened again. The gate is the port's alone: this host has one
   * reader (its token already means "run commands as this user"), so a file is not scoped to a
   * conversation or a task here, and the id is the whole of what is asked.
   */
  async read(
    id: string,
  ): Promise<{ attachment: AttachmentView; path: string } | undefined> {
    const row = this.#row(id);
    if (row === undefined) {
      return undefined;
    }
    const path = this.#pathOf(row);
    try {
      await stat(path);
    } catch (error) {
      // No file there is no such file. Anything else is not known to be that: the file may be
      // there, and refused as one that could not be read.
      if (noneThere(error)) {
        return undefined;
      }
      throw whyNotRead(error);
    }
    return { attachment: viewOf(row), path };
  }

  /**
   * What an agent is told of the files a row carries, and the images among them to hand the model.
   *
   * A file on this machine is its own path. A file for an agent on another machine is pushed there
   * first (`#send`), and the line names the path on that machine. One that cannot be handed over
   * is still named, with why — never dropped: a message that names a file and says nothing of it
   * reads as one that carried nothing. An image the runtime does not take, or past `MAX_IMAGES`,
   * is named the same way and left out of `images`, so the turn is not failed for it.
   *
   * `images` is whether that runtime takes them (`capabilities.images`). It defaults to taking
   * them; a caller that knows it does not says so, and each image is named with why.
   */
  async tell(
    owner: AttachmentOwner,
    files: readonly AttachmentView[],
    onThisMachine: boolean,
    options?: {
      /** The machine the agent runs on, when it is not this one: where the bytes are pushed. */
      machineId?: string | null;
      /** Whether that runtime takes images. False names each image with why and hands none over. */
      images?: boolean;
    },
  ): Promise<{ lines: string[]; images: InputImage[] }> {
    const takesImages = options?.images !== false;
    const lines: string[] = [];
    const images: InputImage[] = [];
    for (const file of files) {
      const what = `${file.name} (${file.contentType || "a file"}, ${fileSize(file.size)})`;
      const said = (rest: string): string => `- ${what}: ${rest}`;
      const local = this.pathOf(owner, file.id, file.name);
      // Gone on this machine too: a path to nothing is not a file the agent can open.
      if (onThisMachine) {
        const why = await this.#missing(local);
        if (why !== undefined) {
          lines.push(said(why));
          continue;
        }
      }
      const placed = onThisMachine
        ? { path: local }
        : await this.#placed(local, options?.machineId);
      if (placed === undefined) {
        lines.push(said(await this.#whyNot(local)));
        continue;
      }
      // Read here to be pushed there, and could not be: said as that.
      if ("why" in placed) {
        lines.push(said(placed.why));
        continue;
      }
      const image = isPictureType(file.contentType);
      // Not an image the model is shown: the path stays, so the agent can open the file itself.
      if (!image) {
        lines.push(said(`open it at ${placed.path}`));
        continue;
      }
      // Dropped as an image, and said why. The turn goes on with the text.
      if (!takesImages) {
        lines.push(said(NO_IMAGES));
        continue;
      }
      if (images.length >= MAX_IMAGES) {
        lines.push(said(ONLY_FIRST));
        continue;
      }
      lines.push(said(`open it at ${placed.path}`));
      images.push({ path: placed.path, mediaType: file.contentType });
    }
    return { lines, images };
  }

  /**
   * The path on the agent's machine, once the bytes are there. `why` when they could not be read
   * here (gone, or there and not readable). Undefined when they could not be put there: the
   * caller names the file with why, and nothing is thrown.
   */
  async #placed(
    local: string,
    machineId: string | null | undefined,
  ): Promise<{ path: string } | { why: string } | undefined> {
    const send = this.#send;
    if (
      send === undefined ||
      machineId === undefined ||
      machineId === null ||
      machineId === ""
    ) {
      return undefined;
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(local);
    } catch (error) {
      return { why: noneThere(error) ? DELETED : UNREADABLE };
    }
    try {
      const path = await send(machineId, local, bytes);
      // Not put there: the caller names the file with why.
      return path === undefined ? undefined : { path };
    } catch {
      // A push that throws is the same as one that could not: the file is named, the turn is not.
      return undefined;
    }
  }

  /** `deleted` when the bytes are gone; unreadable when their place is there and cannot be looked into; undefined when the file is there. */
  async #missing(local: string): Promise<string | undefined> {
    try {
      await stat(local);
      return undefined;
    } catch (error) {
      return noneThere(error) ? DELETED : UNREADABLE;
    }
  }

  /** Why a file that was not placed could not be: gone, or not put where this session can read it. */
  async #whyNot(local: string): Promise<string> {
    return (await this.#missing(local)) ?? NOT_IN_SESSION;
  }

  /** Takes one file out of disk, and its owner's directory when that was the last of it. */
  async #discard(
    owner: AttachmentOwner,
    id: string,
    name: string,
  ): Promise<void> {
    const dir = join(this.#dir, ownerDir(owner));
    await rm(this.pathOf(owner, id, name), { force: true });
    try {
      const entries = await readdir(dir);
      if (entries.length > 0) {
        return;
      }
    } catch {
      // The directory is gone already: nothing to tidy.
      return;
    }
    await rm(dir, { recursive: true, force: true });
  }

  /**
   * Drops uploads no draft ever sent, files whose row is gone, and any staging left behind.
   * `now - older` is the cut.
   *
   * A row is what says a file is wanted: the unsent ones older than the cut go first, with their
   * bytes. Then each place's directory is read against the catalogue — a `<id>-<name>` no row
   * spells is a file whose owner was deleted (a conversation, a task, and its row with it), and a
   * `.part` is a making that stopped — and either is taken once it is older than the cut. A file
   * a row still names stays, carried by a message or waiting in a draft.
   */
  async sweep(older: number = DRAFT_ATTACHMENT_TTL): Promise<number> {
    const cut = this.#now() - older;
    const rows = this.#store.all(
      "SELECT id, conversation_id, task_id, name FROM attachment WHERE sent = 0 AND created_at < ?",
      cut,
    );
    for (const row of rows) {
      this.#store.run("DELETE FROM attachment WHERE id = ?", row.id as string);
      await this.#discard(
        this.#ownerOf(row),
        row.id as string,
        row.name as string,
      );
    }
    // A file nothing names has no delete path to ride on: the rows went with the place, and the
    // bytes stayed. The catalogue is the whole of what says a file is wanted, so the sweep is
    // what takes the rest.
    let places: string[] = [];
    try {
      places = await readdir(this.#dir);
    } catch {
      places = [];
    }
    for (const place of places) {
      if (place === ".incoming") {
        continue;
      }
      const dir = join(this.#dir, place);
      let names: string[] = [];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        const wanted =
          !name.endsWith(".part") &&
          this.#store.readValue(
            sqlNumber,
            "SELECT 1 FROM attachment WHERE id || '-' || name = ?",
            name,
          ) !== undefined;
        if (wanted) {
          continue;
        }
        try {
          const info = await stat(join(dir, name));
          if (info.mtimeMs < cut) {
            await rm(join(dir, name), { force: true });
          }
        } catch {
          // Gone already: nothing to sweep.
        }
      }
      try {
        const entries = await readdir(dir);
        if (entries.length === 0) {
          await rm(dir, { recursive: true, force: true });
        }
      } catch {
        // Gone already: nothing to tidy.
      }
    }
    // Chunks that never became a file: a host stopped mid-upload leaves these.
    let staged: string[] = [];
    try {
      staged = await readdir(join(this.#dir, ".incoming"));
    } catch {
      staged = [];
    }
    for (const upload of staged) {
      const dir = join(this.#dir, ".incoming", upload);
      try {
        const info = await stat(dir);
        if (info.mtimeMs < cut) {
          await rm(dir, { recursive: true, force: true });
        }
      } catch {
        // Gone already: nothing to sweep.
      }
    }
    return rows.length;
  }

  #row(id: string): Row | undefined {
    return this.#store.get(
      `SELECT ${COLUMNS} FROM attachment WHERE id = ?`,
      id,
    );
  }
}
