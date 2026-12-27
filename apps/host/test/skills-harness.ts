import { expectPresent } from "../../../test/expect-present";
import {
  clientHello,
  type ServerFrame,
  type StateSnapshot,
} from "@yuki/client-wire-proto";
/*
 * A library of skills on a host with no port, for its tests. Everything is the real thing on real
 * folders under a temporary directory: the library, the runtimes' skills folders in a home of
 * the test's own (never the user's), a git repository made with git, a project that is a
 * repository. What is not the product's is the agents and the projects, which are a list of
 * records the test writes itself: the library asks of them only which there are, and of what
 * runtime, on which machine, and where a project's folder is.
 *
 * The calls go through a connection, as a client's do, and what a test reads is the frame the
 * client would read: a refusal is the `problem` on the reply, not the error thrown inside.
 */

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { AgentRecord } from "../src/agents";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { createConnection } from "../src/pipe/connection";
import {
  createWire,
  type WireTransport,
} from "@yuki/host-core/pipe/wire-service";
import type { ProjectRecord } from "../src/projects";
import {
  type SkillsDeps,
  type SkillsService,
  startSkills,
} from "@yuki/machine-library/skills";
import type { Env, Symlink } from "@yuki/machine-library/skills/place";
import { Store } from "@yuki/host-core/store";

const migrations = fileURLToPath(
  new URL("../src/migrations/", import.meta.url),
);

type Reply = Extract<ServerFrame, { type: "reply" }>;
type State = Extract<ServerFrame, { type: "state" }>;

/** The machine the library is on. */
export const PRIMARY = "primary";

export function agent(
  id: string,
  runtime: string,
  machineId: string | null = null,
): AgentRecord {
  return {
    id,
    name: id,
    instructions: "",
    persona: "",
    runtime,
    model: null,
    thinkingLevel: null,
    machineId,
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    createdAt: 0,
    updatedAt: 0,
  };
}

export function project(
  id: string,
  path: string,
  machineId: string = PRIMARY,
): ProjectRecord {
  const directory = {
    id,
    machineId,
    path,
    git: null,
    position: 0,
    createdAt: 0,
    updatedAt: 0,
  };
  return {
    id,
    mode: "local",
    machineId,
    name: id,
    kind: "project",
    ownerAgentId: null,
    shareReports: false,
    rustAcceleration: "inherit",
    archived: false,
    description: "",
    directories: [directory],
    primary: directory,
    repos: [],
    checkouts: [],
    machineConfigs: [],
    createdAt: 0,
    updatedAt: 0,
  };
}

/** A refusal as a client gets it: the code and its names from the reply, and the message. */
export class Refused extends Error {
  constructor(
    readonly problem: {
      code: string;
      params?: Record<string, string | number>;
    },
    message: string,
  ) {
    super(message);
  }
}

/** What a call was refused with, as it was on the reply. */
export interface Refusal {
  code: string;
  message: string;
  params: Record<string, string | number> | undefined;
  /** The host's own words under the sentence, when it sent them. */
  detail: string | undefined;
}

/** What a call was refused with; the test fails when it was not refused. */
export async function refused(call: Promise<unknown>): Promise<Refusal> {
  try {
    await call;
  } catch (error) {
    if (error instanceof Refused) {
      const { detail } = error.problem.params ?? {};
      return {
        code: error.problem.code,
        message: error.message,
        params: error.problem.params,
        detail: typeof detail === "string" ? detail : undefined,
      };
    }
    throw error;
  }
  throw new Error("the call was answered, not refused");
}

/** One connected client. */
export interface Client {
  /** `hello`, which came first: the eager state is in it. */
  hello: Extract<ServerFrame, { type: "hello" }>;
  /** A call, and its result; a `Refused` when it was refused. */
  call<T = unknown>(action: string, args?: unknown): Promise<T>;
  /** A call whose reply is read as it came, refused or not. */
  raw(action: string, args?: unknown): Promise<Reply>;
  /** Follow the library, as a page does: its state is pushed from then on. */
  subscribe(): Promise<void>;
  /** The frames since the last look. */
  frames(): ServerFrame[];
  /** The last state of the library this client was pushed, if one was. */
  pushed(): State | undefined;
}

export interface World {
  /** The temporary directory everything of this test is in. */
  readonly dir: string;
  readonly dataDir: string;
  readonly home: string;
  readonly wire: WireTransport;
  readonly skills: SkillsService;
  /** The agents there are; the test writes them. */
  readonly agents: AgentRecord[];
  /** The projects there are; the test writes them. */
  readonly projects: ProjectRecord[];
  /** What the library said in its log. */
  readonly warned: string[];
  /** The library's folder of a skill. */
  library(id: string): string;
  /** The backups, by name, sorted. */
  backups(): string[];
  /** The skills folder a runtime reads, in the test's home. */
  root(runtime: string): string;
  /** The originals: what was taken over from the agents' folders, by name, sorted. */
  origins(): string[];
  /** A client, connected. */
  client(): Client;
  /** What the library shows now. */
  state(): StateSnapshot | undefined;
  /** One section of what the library shows now. */
  section<T>(name: string): T;
  /** The skills as the library lists them now. */
  list(): SkillOnWire[];
  /** Stop everything and start the library again on the same data directory: a restart. */
  restart(): Promise<void>;
  close(): Promise<void>;
}

/** A skill as the wire carries it: the contract's shape, loosely, for what a test reads. */
export interface SkillOnWire {
  id: string;
  name: string;
  description: string;
  source: Record<string, unknown>;
  agents: string[];
  edited: boolean;
  missing: boolean;
  frontmatter: string;
  update: { state: string; note: string | null } | null;
  placements: PlacementOnWire[];
  projects: string[];
}

export interface PlacementOnWire {
  where: string;
  scope: "user" | "project";
  runtime: string | null;
  directory: string;
  agents: string[];
  state: string;
  conflict: string | null;
  detail: string | null;
}

export interface WorldOptions {
  env?: Env | undefined;
  symlink?: Symlink | undefined;
  githubBase?: string | undefined;
  timeouts?:
    | { fetchMs?: number; remoteMs?: number; askMs?: number }
    | undefined;
  now?: (() => number) | undefined;
  /** How skills.sh is asked; the real one unless a test answers it. */
  fetch?: typeof fetch | undefined;
  /** Where skills.sh is; the real one unless a test says. */
  marketBase?: string | undefined;
}

/** A wire whose frames go out as soon as they are marked (a test has no time to wait out a floor). */
const fastWire = (): WireTransport =>
  createWire({
    backgroundIntervalMs: 0,
    targetBytesPerSecond: 1e12,
  });

/** Let the wire's timers, and what runs in the background, go on. */
export const tick = (ms = 15): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const ROOTS: Record<string, string[]> = {
  claude: [".claude", "skills"],
  codex: [".codex", "skills"],
  pi: [".pi", "agent", "skills"],
  opencode: [".config", "opencode", "skills"],
  antigravity: [".gemini", "config", "skills"],
  grok: [".grok", "skills"],
  qwen: [".qwen", "skills"],
  cursor: [".cursor", "skills"],
  vibe: [".vibe", "skills"],
  codebuddy: [".codebuddy", "skills"],
  devin: [".config", "devin", "skills"],
  dsh: [".dsh", "skills"],
  factory: [".factory", "skills"],
  kimi: [".kimi-code", "skills"],
  qoder: [".qoder", "skills"],
};

export async function world(options: WorldOptions = {}): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), "yuki-skills-test-"));
  const dataDir = join(dir, "data");
  const home = join(dir, "home");
  mkdirSync(dataDir);
  mkdirSync(home);
  const agents: AgentRecord[] = [];
  const projects: ProjectRecord[] = [];
  const warned: string[] = [];
  let db = openDatabase(join(dir, "yuki.sqlite"));
  let store = new Store(db);
  applyMigrations(db, loadMigrations(migrations));
  /** The frames of each client, by socket: where the wire's sink puts them. */
  let boxes = new Map<number, ServerFrame[]>();
  let sockets = 0;

  const start = async (): Promise<{
    wire: WireTransport;
    skills: SkillsService;
  }> => {
    const wire = fastWire();
    boxes = new Map();
    wire.attachSink((addressed) => {
      if (addressed.socketId === undefined) {
        for (const box of boxes.values()) {
          box.push(addressed.frame);
        }
        return;
      }
      boxes.get(addressed.socketId)?.push(addressed.frame);
    });
    const deps: SkillsDeps = {
      store,
      wire,
      dataDir,
      warn: (message) => {
        warned.push(message);
      },
      agents: {
        list: () => agents,
        get: (id) => agents.find((one) => one.id === id),
      },
      projects: {
        list: () => projects,
        get: (id) => projects.find((one) => one.id === id),
      },
      primary: PRIMARY,
      home,
      env: options.env ?? {},
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.symlink === undefined ? {} : { symlink: options.symlink }),
      ...(options.githubBase === undefined
        ? {}
        : { githubBase: options.githubBase }),
      ...(options.timeouts === undefined ? {} : { timeouts: options.timeouts }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.marketBase === undefined
        ? {}
        : { marketBase: options.marketBase }),
    };
    const skills = await startSkills(deps);
    return { wire, skills };
  };
  let running = await start();

  const state = (): StateSnapshot | undefined =>
    running.wire.snapshot("skills");

  return {
    dir,
    dataDir,
    home,
    get wire() {
      return running.wire;
    },
    get skills() {
      return running.skills;
    },
    agents,
    projects,
    warned,
    library: (id) => join(dataDir, "skills", id),
    backups: () => {
      try {
        return readdirSync(join(dataDir, "skill-backups")).sort();
      } catch {
        return [];
      }
    },
    root: (runtime) => join(home, ...expectPresent(ROOTS[runtime])),
    /** The originals: skills taken over from the agents' folders, by name, sorted. */
    origins: () => {
      try {
        return readdirSync(join(dataDir, "skill-origins")).sort();
      } catch {
        return [];
      }
    },
    client(): Client {
      const id = ++sockets;
      const box: ServerFrame[] = [];
      boxes.set(id, box);
      const connection = createConnection(
        {
          id,
          send: (frame) => {
            box.push(frame);
          },
        },
        { wire: running.wire, mounted: () => [] },
      );
      void connection.handle(clientHello());
      const hello = expectPresent(box[0]);
      if (hello.type !== "hello") {
        throw new Error("hello is not first");
      }
      box.length = 0;
      let calls = 0;
      /** One call over the wire, and the reply frame it got. */
      const send = async (action: string, args?: unknown): Promise<Reply> => {
        const requestId = `r${++calls}`;
        await connection.handle(
          JSON.stringify({
            op: "call",
            target: "skills",
            action,
            requestId,
            args,
          }),
        );
        const reply = box.findLast(
          (frame): frame is Reply =>
            frame.type === "reply" && frame.requestId === requestId,
        );
        if (reply === undefined) {
          throw new Error(`no reply to ${action}`);
        }
        return reply;
      };
      return {
        hello,
        async call<T>(action: string, args?: unknown): Promise<T> {
          const reply = await send(action, args);
          if (!reply.ok) {
            // A failure with no code is not one a client translates: its words are shown as they are.
            if (reply.problem === undefined) {
              throw new Error(reply.error);
            }
            const { code, params } = reply.problem;
            throw new Refused(
              params === undefined ? { code } : { code, params },
              reply.error,
            );
          }
          return reply.result as T;
        },
        raw: send,
        async subscribe(): Promise<void> {
          await connection.handle(
            JSON.stringify({ op: "subscribe", target: "skills" }),
          );
        },
        frames: () => box.splice(0),
        pushed: () =>
          box.findLast((frame): frame is State => frame.type === "state"),
      };
    },
    state,
    section<T>(name: string): T {
      return state()?.sections[name] as T;
    },
    list(): SkillOnWire[] {
      return (state()?.sections.list ?? []) as SkillOnWire[];
    },
    async restart(): Promise<void> {
      running.skills.stop();
      running.wire.dispose();
      db.close();
      db = openDatabase(join(dir, "yuki.sqlite"));
      store = new Store(db);
      running = await start();
    },
    async close(): Promise<void> {
      running.skills.stop();
      running.wire.dispose();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/* ---------------------------------------------------------------- folders of the test's own */

/**
 * A folder with a `SKILL.md` in it. `text` is the whole file, or the front matter to write for
 * a skill when given as `{ name, description, more }` (`more` is a line of it, after the
 * description); `files` are more files of it, by relative path.
 */
export function skillFolder(
  folder: string,
  text: string | { name: string; description?: string; more?: string },
  files: Record<string, string> = {},
): string {
  mkdirSync(folder, { recursive: true });
  const body =
    typeof text === "string"
      ? text
      : [
          "---",
          `name: ${text.name}`,
          ...(text.description === undefined
            ? []
            : [`description: ${text.description}`]),
          ...(text.more === undefined ? [] : [text.more]),
          "---",
          `# ${text.name}`,
          "",
          "How to do it.",
          "",
        ].join("\n");
  writeFileSync(join(folder, "SKILL.md"), body);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), content);
  }
  return folder;
}

/** A folder of the test's own, empty. */
export function folder(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

/** A file of the test's own. */
export function file(path: string, text = "not a skill\n"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/**
 * Run git in a folder, as this test's own: no config of the machine's, an author of its own,
 * English words; what it wrote. Fails the test when git does not answer 0.
 */
export function git(cwd: string, args: string[]): string {
  const home = process.platform === "win32" ? "NUL" : "/dev/null";
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_CONFIG_GLOBAL: home,
      GIT_CONFIG_SYSTEM: home,
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
  }).replace(/\n$/u, "");
}

/** A repository with one skill in its top folder, committed on `main`. */
export function repository(path: string, name = "from-git"): string {
  folder(path);
  git(path, ["init", "--quiet", "--initial-branch=main"]);
  skillFolder(path, { name, description: "came from git" });
  git(path, ["add", "."]);
  git(path, ["commit", "--quiet", "-m", "first"]);
  return path;
}

/** What a repository's `main` is at. */
export const headOf = (path: string): string =>
  git(path, ["rev-parse", "main"]);

/** An address git fetches a local repository by, with nothing of the machine's in it. */
export const local = (path: string): string => `file://${path}`;
