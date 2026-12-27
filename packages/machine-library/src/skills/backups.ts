/*
 * The backups: where what the library takes away goes first.
 *
 * A copy of a skill is not deleted when it is taken away, an edited library folder is not
 * replaced by an update without keeping what was changed, and what stood in the way of a
 * placement is not moved for the library's skill without keeping it: an agent, or the user, may
 * have written in any of them. So each goes to `<data dir>/skill-backups/<time>-<label>/`, the
 * label saying where it came from (`library-<name>`, `claude-<name>`, `project-<name>`), and the
 * newest thirty stay. They are never read back by the host: they are the user's to look into.
 *
 * A folder becomes the backup itself, so that one of a skill is a skill's folder still, to be
 * copied back from. A file or a link is kept inside the backup, named as it was. What stood in
 * the way of a placement is kept that way whatever it was, with a note beside it saying where it
 * came from: the note is never written into what was the user's.
 */
import { lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { move } from "./files";
import { said } from "./place";

/** How many backups are kept, the newest. */
const KEPT = 30;

/** A backup's name: when (`<time>-`), then where it came from. */
const NAMED = /^\d{8}T\d{9}Z-/u;

/** The time as a folder's name can be sorted by: UTC, to the millisecond. */
export const stampOf = (now: number): string =>
  new Date(now).toISOString().replaceAll(/[-:.]/gu, "");

export class Backups {
  constructor(
    readonly dir: string,
    private readonly now: () => number,
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  /** A folder in the backups nothing is at yet: `<time>-<label>`, `-2` when that is taken. */
  async folder(label: string): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const base = `${stampOf(this.now())}-${label}`;
    for (let count = 1; ; count += 1) {
      const path =
        count === 1 ? join(this.dir, base) : join(this.dir, `${base}-${count}`);
      try {
        await lstat(path);
      } catch {
        return path;
      }
    }
  }

  /** The time of a note: as the host writes it elsewhere. */
  when(): string {
    return new Date(this.now()).toISOString();
  }

  /**
   * Move a folder, a file or a link into the backups. A folder becomes the backup itself; the
   * others are kept in one, named as they were. Gives the backup's path.
   */
  async move(path: string, label: string): Promise<string> {
    const to = await this.folder(label);
    const info = await lstat(path);
    if (info.isDirectory()) {
      await move(path, to);
    } else {
      // The backup is a folder of its own here, made first: there is nothing to rename into yet.
      await mkdir(to, { recursive: true });
      await move(path, join(to, basename(path)));
    }
    await this.#trim();
    return to;
  }

  /**
   * The same, with a note beside saying where it came from, for what stood in the way of a
   * placement until the user asked the library's skill to take it. A folder is kept inside the
   * backup under its own name then, like a file or a link, so that the note stands beside what
   * was the user's and not in it.
   */
  async setAside(
    path: string,
    label: string,
    cameFrom: string,
  ): Promise<string> {
    const to = await this.folder(label);
    await mkdir(to, { recursive: true });
    await move(path, join(to, basename(path)));
    await writeFile(join(to, "FROM.txt"), cameFrom, { flag: "wx" }).catch(
      () => undefined,
    );
    await this.#trim();
    return to;
  }

  /**
   * Leave the newest `KEPT`, taking away the rest; only what is named as this host names a
   * backup. That the old ones could not be taken away is said and gone on with: what was just
   * put beside them is safe, and nothing of the user's is lost by one backup too many.
   */
  async #trim(): Promise<void> {
    try {
      const names = (await readdir(this.dir)).filter((name) =>
        NAMED.test(name),
      );
      for (const name of names.toSorted().toReversed().slice(KEPT)) {
        await rm(join(this.dir, name), { recursive: true, force: true });
      }
    } catch (error) {
      this.warn(`[skills] could not take the old backups away: ${said(error)}`);
    }
  }
}
