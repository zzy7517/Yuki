import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord, parseJson } from "@yuki/json";
import type { RemoteSchedulesOptions } from "./schedule-types";

/** Stable for the lifetime of this remote root, including daemon restarts and downgrades. */
async function scheduleEndpoint(dir: string): Promise<string> {
  const path = join(dir, "endpoint");
  await mkdir(dir, { recursive: true });
  const id = randomUUID();
  try {
    await writeFile(path, id, { flag: "wx", mode: 0o600 });
    return id;
  } catch (error) {
    if (!isRecord(error) || error.code !== "EEXIST") {
      throw error;
    }
  }
  const stored = await readFile(path, "utf8");
  if (!/^[a-f\d-]{36}$/u.test(stored)) {
    throw new Error("The remote schedule endpoint cannot be verified");
  }
  return stored;
}

/** Persist snapshots in submission order and quarantine malformed state on load. */
export class ScheduleFiles {
  readonly #dir: string;
  readonly #stateFile: string;
  #endpoint: Promise<string> | undefined;
  #saveChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: Pick<RemoteSchedulesOptions, "root" | "log">,
  ) {
    this.#dir = join(options.root, "schedules");
    this.#stateFile = join(this.#dir, "state.json");
  }

  async save(snapshot: unknown): Promise<void> {
    this.#saveChain = this.#write(snapshot, this.#saveChain);
    await this.#saveChain;
  }

  async #write(snapshot: unknown, previous: Promise<void>): Promise<void> {
    // Each caller observes its own write failure. Later saves can still succeed.
    await previous.catch(() => null);
    await mkdir(this.#dir, { recursive: true });
    const tmp = `${this.#stateFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(tmp, JSON.stringify(snapshot, null, 2), {
      mode: 0o600,
    });
    await rename(tmp, this.#stateFile);
  }

  async drain(): Promise<void> {
    await this.#saveChain.catch(() => null);
  }

  readonly endpoint = async (): Promise<string> => {
    this.#endpoint ??= scheduleEndpoint(this.#dir);
    const opening = this.#endpoint;
    try {
      return await opening;
    } catch (error) {
      if (this.#endpoint === opening) {
        this.#endpoint = undefined;
      }
      throw error;
    }
  };

  async read(currentNow: number): Promise<Record<string, unknown> | undefined> {
    let raw = "";
    try {
      raw = await readFile(this.#stateFile, "utf8");
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? error.code
          : undefined;
      if (code === "ENOENT") {
        return undefined;
      }
      this.options.log("schedules.load_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
    let parsed: unknown = null;
    try {
      parsed = parseJson(raw);
      if (!isRecord(parsed)) {
        throw new Error("Invalid schedule state");
      }
    } catch {
      const backup = `${this.#stateFile}.corrupt.${String(currentNow)}`;
      await rename(this.#stateFile, backup).catch(() => null);
      this.options.log("schedules.corrupt_state", {
        file: this.#stateFile,
        backup,
      });
      return undefined;
    }

    return parsed;
  }
}
