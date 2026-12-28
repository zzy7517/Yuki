/*
 * What the computer use tests share: a scratch directory, the stand-in helper, a settings store
 * of their own, and short waits. Nothing here touches `~/.yuki`, a real app, or the network: the
 * helper is `fixtures/fake-computer-helper.mjs`, on a socket under the scratch directory.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import { ComputerUse, type ComputerUseOptions } from "../src/computer";
import {
  HelperLink,
  machineSystem,
  type ChildLike,
  type HelperLinkOptions,
  type HelperSystem,
} from "../src/computer/helper-link";
import {
  applyMigrations,
  loadMigrations,
  openDatabase,
  type DB,
} from "../src/db";
import { Settings } from "../src/settings";
import { Store } from "@yuki/host-core/store";

export const FAKE_HELPER = fileURLToPath(
  new URL("fixtures/fake-computer-helper.mjs", import.meta.url),
);

/** A directory of the test's own, under the temp directory, for a helper and its files. */
export function scratch(): string {
  return mkdtempSync(join(tmpdir(), "yuki-computer-"));
}

/** The stand-in helper, told by `config` what to answer; its path is what a development host is given. */
export function fakeHelper(config: Record<string, unknown> = {}): string {
  vi.stubEnv("YUKI_TEST_HELPER", JSON.stringify(config));
  return FAKE_HELPER;
}

/** Short waits: a helper that answers is asked at once, one that does not is given up on quickly. */
export const QUICK = {
  connectMs: 10_000,
  shutdownMs: 300,
  graceMs: 150,
  retryMs: 20,
  requestMs: 600,
  stateMs: 600,
} as const;

/** The helper's apps in the README's shape: one regular app, and one on the forbidden list. */
export const NOTES: Record<string, unknown> = {
  pid: 501,
  bundleId: "com.example.notes",
  name: "Notes",
  path: "/Applications/Notes.app",
  signer: "EXAMPLETEAM12",
  hidden: false,
  windows: [
    {
      windowId: 9001,
      title: "Todo",
      minimized: false,
      otherSpace: false,
      bounds: { x: 10, y: 20, width: 640, height: 480 },
    },
  ],
};

export const SETTINGS_APP: Record<string, unknown> = {
  pid: 502,
  bundleId: "com.apple.systempreferences",
  name: "System Settings",
  path: "/System/Applications/System Settings.app",
  signer: "softwareupdate",
  hidden: false,
  windows: [],
};

/**
 * Start processes with the machine's own `spawn`, but the helper under Node by its path: no
 * executable bit on a fixture is relied on, and what was started and signalled is kept. A test
 * that wants a program that is no process hands in `instead`, for the programs it names.
 */
export function recordingSystem(
  instead?: (
    program: string,
    args: readonly string[],
    options: {
      readonly detached: boolean;
      readonly logTo: string | undefined;
    },
  ) => ChildLike | undefined,
): HelperSystem & {
  spawned: { program: string; args: readonly string[] }[];
  killed: { pid: number; signal: string }[];
} {
  const spawned: { program: string; args: readonly string[] }[] = [];
  const killed: { pid: number; signal: string }[] = [];
  const spawn: HelperSystem["spawn"] = (program, args, options) => {
    spawned.push({ program, args });
    const replacement = instead?.(program, args, options);
    if (replacement !== undefined) {
      return replacement;
    }
    if (program === FAKE_HELPER) {
      return machineSystem.spawn(
        process.execPath,
        [FAKE_HELPER, ...args],
        options,
      );
    }
    return machineSystem.spawn(program, args, options);
  };
  return {
    spawned,
    killed,
    spawn,
    kill(pid, signal): boolean {
      killed.push({ pid, signal });
      return machineSystem.kill(pid, signal);
    },
    pidOf: (socketPath) => machineSystem.pidOf(socketPath),
    sleep: async (ms) => machineSystem.sleep(ms),
  };
}

/** An `exit` listener, as a paper child hands it to one. */
type ExitListener = (code: number | null, signal: string | null) => void;

function isExitListener(listener: unknown): listener is ExitListener {
  return typeof listener === "function";
}

/**
 * A process that is no process: its `exit` is heard right away with the code the test wants, for
 * a helper that dies as it starts, or an `open` that will not start one. It has no pid of its
 * own, so there is nothing to signal and no guard is kept for it.
 */
export class PaperChild implements ChildLike {
  constructor(private readonly code: number | null) {}

  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: ExitListener): unknown;
  on(event: "error" | "exit", listener: unknown): unknown {
    if (event === "exit" && isExitListener(listener)) {
      setTimeout(() => {
        listener(this.code, null);
      }, 0);
    }
    return undefined;
  }
}

export function paperChild(code: number | null): ChildLike {
  return new PaperChild(code);
}

/** A link on a scratch directory, starting the stand-in helper and waiting briefly. */
export function link(
  dataDir: string,
  config: Record<string, unknown> = {},
  overrides: Partial<HelperLinkOptions> = {},
): HelperLink {
  return new HelperLink({
    dataDir,
    packaged: false,
    helper: fakeHelper(config),
    moduleDir: join(dataDir, "nowhere"),
    warn: () => undefined,
    timings: QUICK,
    system: recordingSystem(),
    ...overrides,
  });
}

/** A settings store of its own, in memory, with the host's tables. */
export function settingsStore(): { settings: Settings; db: DB } {
  const db = openDatabase(":memory:");
  const migrations = fileURLToPath(
    new URL("../src/migrations/", import.meta.url),
  );
  applyMigrations(db, loadMigrations(migrations));
  return { settings: new Settings(new Store(db)), db };
}

/** The service on a scratch directory, as on a Mac, with the stand-in helper. */
export function computer(
  settings: Settings,
  config: Record<string, unknown> = {},
  overrides: Partial<ComputerUseOptions> = {},
): { computer: ComputerUse; dataDir: string; changes: () => number } {
  const dataDir = scratch();
  let changes = 0;
  const service = new ComputerUse({
    dataDir,
    settings,
    warn: () => undefined,
    changed: () => {
      changes += 1;
    },
    inbox: () => undefined,
    options: {
      platform: "darwin",
      helper: fakeHelper(config),
      timings: QUICK,
      system: recordingSystem(),
      ...overrides,
    },
  });
  return { computer: service, dataDir, changes: () => changes };
}

/** A value that must be there, or the test is wrong about what it set up. */
export function defined<T>(value: T | undefined, what = "a value"): T {
  if (value === undefined) {
    throw new Error(`${what} is missing`);
  }
  return value;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The JSON lines of a file of the stand-in's logs, each read as what it is: unknown fields. */
export function jsonLines(file: string): Record<string, unknown>[] {
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((one) => one.trim() !== "")
    .map((one) => {
      const parsed: unknown = JSON.parse(one);
      return isObject(parsed) ? parsed : {};
    });
}

/** An object field of one of those lines; empty when it is not an object. */
export function field(
  of: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  return fieldOf(of[key]);
}

/** A field's value as an object to look into; empty when it is none. */
export function fieldOf(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

/** What a test leaves behind: its directories, and the environment it set. */
export async function cleaned(
  dirs: readonly string[],
  ...stops: (Promise<void> | undefined)[]
): Promise<void> {
  await Promise.all(stops.filter((one) => one !== undefined));
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
}
