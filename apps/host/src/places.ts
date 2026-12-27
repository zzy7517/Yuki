/*
 * Places: the machine's directories, answered on the machine. What a path is (`~`, a drive, what
 * is hidden, how it is shortened) is `@yuki/places`'s; what is the host's is added here: which
 * directories are projects, and which were used lately.
 *
 * This host has one machine of its own, so every op is answered by it, in this process. A machine
 * that is an SSH host (`ssh/hosts.ts`) is answered over `ssh` by the same code there, in Yuki's
 * remote program
 * (`ssh/remote.ts`), once the host is connected: its folders are walked, a path resolved, a folder
 * made, a repository searched for and cloned. A host that is not connected, or a machine that
 * cannot run the program, is walked with `sh -c` alone (`ssh/hosts.ts`), and does nothing else
 * from here (`unsupported`). The recent directories are this machine's alone.
 *
 * Each op is the machine's answer to a `MachinePlaceOp` (the contracts'), asked the one way of
 * whichever machine the call names (`place`), with what is the host's added to it: which
 * entries are projects, and which were used lately; and, of what a machine can do, where a clone
 * goes when nothing else was chosen. Anything else that works on a machine asks `place` of it
 * rather than deciding itself how a machine is walked (`machine-work.ts`).
 */
import {
  type CloneProgress,
  type CloneView,
  type MachinePlaceOp,
  type MachinePlaceReply,
  type PlaceCapabilities,
  type PlaceListing,
  type PlaceRef,
  type PlaceResolved,
  type PlaceSearchResult,
  type RecentPlace,
  type ReposResult,
  isCloneable,
  repoName,
} from "@yuki/client-contracts";

import { PathRules, PlaceError, Places as MachinePlaces } from "@yuki/places";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { ProjectRecord, Projects } from "./projects";
import type { SshHosts } from "./ssh/hosts";
import { posix } from "node:path";
import { type Store, newId } from "@yuki/host-core/store";

import { type Args, op, publish, Refusal } from "@yuki/host-core/wire";

/** The most directories `remember` keeps. */
const MAX_RECENT = 50;
/** A clone that ended is shown for this long, then forgotten. */
const CLONE_SHOWN_MS = 10 * 60_000;
const RECENT_KEY = "places.recent";

interface Remembered {
  path: string;
  usedAt: number;
}

/**
 * A name for one folder a call makes (a new project, a clone): delegates to `PathRules.validName`
 * so `mkdir`, `clone`, and project creation enforce the same rule.
 */
export function folderNameOk(name: string, rules: PathRules): boolean {
  return rules.validName(name);
}

/** What a directory is to the host: itself, and the project there when there is one. */
function withProject<T extends { projectId: string | null }>(
  found: T,
  project: ProjectRecord | undefined,
): T {
  return project === undefined ? found : { ...found, projectId: project.id };
}

export class Places {
  readonly #machine: MachinePlaces;
  readonly #wire: Wire;
  readonly #store: Store;
  readonly #projects: Projects;
  readonly #machineId: string;
  readonly #ssh: SshHosts | undefined;
  readonly #clones = new Map<string, CloneView>();
  readonly #stopping = new Map<string, AbortController>();
  #recent: Remembered[] = [];

  constructor(options: {
    store: Store;
    wire: Wire;
    projects: Projects;
    machineId: string;
    home: string;
    os: string;
    warn?: (message: string) => void;
    /** The git program clones run; a test hands in a scripted one. */
    git?: string;
    /** The SSH hosts whose folders are walked over `ssh`; left out, there are none. */
    ssh?: SshHosts;
  }) {
    this.#machine = new MachinePlaces({
      home: options.home,
      os: options.os,
      ...(options.git === undefined ? {} : { git: options.git }),
    });
    this.#wire = options.wire;
    this.#store = options.store;
    this.#projects = options.projects;
    this.#machineId = options.machineId;
    this.#ssh = options.ssh;
    const kept = this.#store.get(
      "SELECT value FROM setting WHERE key = ?",
      RECENT_KEY,
    );
    if (kept !== undefined) {
      try {
        const parsed: unknown = JSON.parse(String(kept.value));
        if (Array.isArray(parsed)) {
          this.#recent = parsed.flatMap((item) => {
            const one = item as Partial<Remembered>;
            return typeof one.path === "string" &&
              typeof one.usedAt === "number"
              ? [{ path: one.path, usedAt: one.usedAt }]
              : [];
          });
        }
      } catch {
        // A recent list that cannot be read starts over.
      }
    }
  }

  /**
   * Show the target and answer its actions. What it returns takes both away. The three reads
   * are `unordered` (`pipe/types.ts`): on an SSH host each may wait for a connection, and a
   * host that does not answer is not to hold up a stop or a subscribe on the same connection.
   */
  register(): () => void {
    const machine = this.#machine;
    const offs = [
      publish(this.#wire, "places", {
        recent: () => this.recent(),
        clones: () => this.#cloneViews(),
      }),
      op(
        this.#wire,
        "places",
        "capabilities",
        async (args) => {
          // A machine answers what it can do without it (`Omit<PlaceCapabilities,
          // "cloneParent">`, as the contracts say): where a clone goes when nothing else was
          // chosen is the host's to say, of any machine the same — the home, which is there.
          const found = await this.#asked<
            Omit<PlaceCapabilities, "cloneParent">
          >(args, () => ({ op: "capabilities" }));
          return {
            ...found,
            cloneParent: { path: found.home, display: "~" },
          };
        },
        { unordered: true },
      ),
      op(
        this.#wire,
        "places",
        "resolve",
        (args) =>
          this.#asked<PlaceResolved>(args, () => ({
            op: "resolve",
            path: args.string("path"),
          })),
        { unordered: true },
      ),
      op(
        this.#wire,
        "places",
        "list",
        async (args) => {
          const listing = await this.#asked<PlaceListing>(args, () => {
            const files = args.optionalBoolean("files") === true;
            const path = args.optionalString("path");
            return {
              op: "list",
              ...(path !== undefined ? { path } : {}),
              files,
            };
          });
          return this.#listed(listing, this.#named(args));
        },
        { unordered: true },
      ),
      op(this.#wire, "places", "search", async (args) => {
        const found = await this.#asked<PlaceSearchResult>(args, () => {
          const limit = args.optionalInteger("limit");
          return {
            op: "search",
            query: args.string("query"),
            ...(limit !== undefined ? { limit } : {}),
          };
        });
        return this.#found(found, this.#named(args));
      }),
      op(this.#wire, "places", "mkdir", (args) =>
        this.#asked<PlaceRef>(args, () => ({
          op: "mkdir",
          parent: args.string("parent"),
          name: args.string("name"),
        })),
      ),
      op(this.#wire, "places", "repos", (args) => {
        // An empty query is the account's own repositories, as the contracts say.
        return this.#asked<ReposResult>(args, () => ({
          op: "repos",
          query: args.optionalString("query") ?? "",
        }));
      }),
      op(this.#wire, "places", "clone", async (args) => {
        const url = args.string("url");
        // A name asked for is one folder's name, inside the parent: never a way out of it.
        const askedName = args.optionalString("name");
        if (
          askedName !== undefined &&
          !folderNameOk(askedName, machine.rules)
        ) {
          throw new Refusal(
            "invalid",
            `a clone's name is one folder's name, not ${JSON.stringify(askedName)}`,
            { name: askedName },
          );
        }
        // Said here, as the call's own failure, and not as a clone that ended at once: a URL git
        // can clone (no remote helper, which would run what it is told to).
        if (!isCloneable(url)) {
          throw new Refusal(
            "invalid",
            `${url} is not a repository git can clone`,
            {
              url,
            },
          );
        }
        const asked = args.optionalString("protocol");
        if (asked !== undefined && asked !== "https" && asked !== "ssh") {
          throw new Refusal(
            "unknown_protocol",
            `${asked} is not a way to reach a repository`,
            {
              protocol: asked,
            },
          );
        }
        const protocol = asked;
        const branchRaw = args.optionalString("branch")?.trim();
        const branch =
          branchRaw !== undefined && branchRaw !== "" && branchRaw !== ""
            ? branchRaw
            : undefined;
        if (branch !== undefined && branch.startsWith("-")) {
          throw new Refusal("invalid_branch", "Enter a valid Git branch name.");
        }
        const shallow = args.optionalBoolean("shallow");
        const remote = this.#remote(args);
        // On an SSH host the machine reads the parent and clones there (`ssh/hosts.ts`): a path
        // is joined by POSIX rules, as every SSH host's are.
        if (remote !== undefined) {
          // Asked of the machine's program: refused before anything is asked of ssh when there is none.
          this.#ssh!.requireProgram(remote);
          const parent = await this.#ssh!.resolve(
            remote,
            args.string("parent"),
          );
          if (!parent.directory) {
            throw new Refusal(
              parent.exists ? "not_directory" : "not_found",
              "there is no folder at that path on the host",
              { path: parent.path },
            );
          }
          const target = posix.join(parent.path, askedName ?? repoName(url));
          if ((await this.#ssh!.resolve(remote, target)).exists) {
            throw new Refusal(
              "exists",
              "there is already something at that path",
              { path: target },
            );
          }
          return {
            clone: this.#startClone(
              url,
              protocol,
              target,
              remote,
              new PathRules(
                "posix",
                (await this.#ssh!.facts(this.#ssh!.requireMachine(remote)))
                  .home,
              ),
              { branch, shallow },
            ),
          };
        }
        const parent = await this.directory(args.string("parent"));
        const target = machine.rules.join(parent, askedName ?? repoName(url));
        // Said here, as the call's own failure, and not as a clone that ended at once.
        if ((await machine.resolve(target)).exists) {
          throw new Refusal(
            "exists",
            "there is already something at that path",
            { path: target },
          );
        }
        return {
          clone: this.#startClone(url, protocol, target, undefined, undefined, {
            branch,
            shallow,
          }),
        };
      }),
      op(this.#wire, "places", "cancelClone", (args) => ({
        cancelled: this.#cancelClone(args.string("cloneId")),
      })),
      op(this.#wire, "places", "remember", async (args) => {
        // The recent directories are this machine's; an SSH host's are not kept.
        if (this.#remote(args) === undefined) {
          this.#remember(await this.directory(args.string("path")));
        }
        return {};
      }),
      // The recent directories a client kept before they lived here: this host has no client that did.
      op(this.#wire, "places", "importRecent", () => ({ added: 0 })),
    ];
    return () => {
      for (const off of offs) {
        off();
      }
    };
  }

  /** A directory that is there, by the machine's rules; a refusal says why it cannot be one. */
  async directory(raw: string): Promise<string> {
    return this.#machine.directory(raw);
  }

  /**
   * One place op of the machine `machineId` names, and answered as that machine's own value: this
   * machine's, from `@yuki/places` here, or an SSH host's (`ssh/hosts.ts`: by its remote program
   * where one runs, by `sh -c` alone where none can). A failure of the place is thrown as this
   * machine throws one (`PlaceError`), so a page is told the same of any machine. `T` is the
   * answer the contracts say the op has (`PlacesResults`), which the machine's own value is taken
   * as. What is the host's is added by the op, not here.
   */
  async place<T>(machineId: string, op: MachinePlaceOp): Promise<T> {
    if (machineId !== this.#machineId) {
      return (await this.#ssh!.place(this.#sshMachine(machineId), op)) as T;
    }
    const reply = await this.#machine.serve(op);
    if (!reply.ok) {
      throw new PlaceError(reply.failure.code, reply.failure.detail);
    }
    return reply.value as T;
  }

  /**
   * A place op asked of the machine the call names, as `place` asks it of a machine named: `op` is
   * read once the machine is known, as the arguments are read in their order.
   */
  async #asked<T>(args: Args, op: () => MachinePlaceOp): Promise<T> {
    const remote = this.#remote(args);
    return this.place<T>(remote ?? this.#machineId, op());
  }

  /** The machine a call names, this one when it names none: what the entries of its answers are projects on. */
  #named(args: Args): string {
    return args.nullableString("machineId") ?? this.#machineId;
  }

  /**
   * The SSH host a call's `machineId` names, when it is not this machine; undefined for this
   * one. A machine that is neither is refused, as a call that names a machine this host has
   * no way to is everywhere.
   */
  #remote(args: Args): string | undefined {
    const machineId = this.#named(args);
    return machineId === this.#machineId
      ? undefined
      : this.#sshMachine(machineId);
  }

  /** An SSH host's machine id, refused as `unknown_machine` where this host has no such one. */
  #sshMachine(machineId: string): string {
    if (this.#ssh === undefined) {
      throw new Refusal("unknown_machine", "this host has one machine", {
        machineId,
      });
    }
    // Says `unknown_machine` itself when no SSH host is that machine.
    return this.#ssh.requireMachine(machineId).machineId;
  }

  /** How a path is written for a person. */
  ref(path: string): PlaceRef {
    return this.#machine.ref(path);
  }

  /** The machine's rules for its paths and its folders' names. */
  get rules(): PathRules {
    return this.#machine.rules;
  }

  /** Note that a directory was used, putting it first in `recent`. */
  #remember(path: string): void {
    const now = Date.now();
    this.#recent = [
      { path, usedAt: now },
      ...this.#recent.filter((one) => one.path !== path),
    ].slice(0, MAX_RECENT);
    this.#store.run(
      "INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      RECENT_KEY,
      JSON.stringify(this.#recent),
      now,
    );
    this.#wire.pushNow("places");
  }

  /** Directories used lately and the projects there are, most recent first. */
  recent(): RecentPlace[] {
    const seen = new Map<string, RecentPlace>();
    for (const one of this.#recent) {
      if (seen.has(one.path)) {
        continue;
      }
      seen.set(one.path, this.#recentPlace(one.path, one.usedAt));
    }
    // A project never used here counts from when it was made, by its primary directory: a project
    // with none (its last directory was taken away) is no place to offer.
    for (const project of this.#projects.list()) {
      const primary = project.primary;
      if (primary === null || project.machineId !== this.#machineId) {
        continue;
      }
      if (seen.has(primary.path)) {
        continue;
      }
      seen.set(
        primary.path,
        this.#recentPlace(primary.path, project.createdAt, project),
      );
    }
    return [...seen.values()].sort((a, b) => b.usedAt - a.usedAt);
  }

  #recentPlace(
    path: string,
    usedAt: number,
    known?: ProjectRecord,
  ): RecentPlace {
    const project = known ?? this.#projects.projectAt(this.#machineId, path);
    const parent = this.#machine.rules.parent(path);
    return {
      ...this.#machine.ref(path),
      projectId: project?.id ?? null,
      machineId: this.#machineId,
      parent: parent === null ? null : this.#machine.ref(parent),
      usedAt,
    };
  }

  #projectAt(machineId: string, path: string): ProjectRecord | undefined {
    return this.#projects.projectAt(machineId, path);
  }

  /** The host's part of a listing: which entries are projects. A file never is one, whatever lies at its path. */
  #listed(listing: PlaceListing, machineId: string): PlaceListing {
    return {
      ...listing,
      entries: listing.entries.map((entry) =>
        entry.kind === "file"
          ? entry
          : withProject(entry, this.#projectAt(machineId, entry.path)),
      ),
    };
  }

  #found(
    found: PlaceSearchResult,
    machineId = this.#machineId,
  ): PlaceSearchResult {
    return {
      ...found,
      matches: found.matches.map((match) =>
        withProject(match, this.#projectAt(machineId, match.path)),
      ),
    };
  }

  /**
   * A clone under way: this machine's, or an SSH host's through its remote program (`remote`,
   * `rules` being that host's for how its path is shown).
   */
  #startClone(
    url: string,
    protocol: "https" | "ssh" | undefined,
    target: string,
    remote?: string,
    rules?: PathRules,
    options?: { branch?: string | undefined; shallow?: boolean | undefined },
  ): CloneView {
    const view: CloneView = {
      id: newId(),
      machineId: remote ?? this.#machineId,
      repo: url,
      target:
        remote === undefined
          ? this.#machine.ref(target)
          : { path: target, display: rules!.display(target) },
      status: "running",
      progress: null,
      failure: null,
      startedAt: Date.now(),
      endedAt: null,
    };
    const stopping = new AbortController();
    this.#clones.set(view.id, view);
    this.#stopping.set(view.id, stopping);
    this.#wire.pushNow("places");
    const op: MachinePlaceOp = {
      op: "clone",
      url,
      target,
      ...(protocol === undefined ? {} : { protocol }),
      ...(options?.branch === undefined ? {} : { branch: options.branch }),
      ...(options?.shallow === undefined ? {} : { shallow: options.shallow }),
    };
    const asked: Promise<MachinePlaceReply> =
      remote === undefined
        ? this.#machine.serve(op, {
            signal: stopping.signal,
            emit: (event) => {
              view.progress = event as CloneProgress;
              this.#wire.push("places");
            },
          })
        : this.#ssh!.serve(remote, op, {
            signal: stopping.signal,
            emit: (event) => {
              view.progress = event as CloneProgress;
              this.#wire.push("places");
            },
          });
    void asked
      .then((answer) => {
        view.status = answer.ok ? "done" : "cancelled";
        if (!answer.ok) {
          view.failure = answer.failure;
        }
        view.target = answer.ok ? (answer.value as PlaceRef) : view.target;
      })
      .catch((error: unknown) => {
        view.status = "failed";
        view.failure = {
          code: "other",
          detail: error instanceof Error ? error.message : String(error),
        };
      })
      .finally(() => {
        view.progress = null;
        view.endedAt = Date.now();
        this.#stopping.delete(view.id);
        this.#wire.pushNow("places");
        setTimeout(() => {
          this.#clones.delete(view.id);
          this.#wire.push("places");
        }, CLONE_SHOWN_MS).unref();
      });
    return structuredClone(view);
  }

  #cancelClone(cloneId: string): boolean {
    const view = this.#clones.get(cloneId);
    if (view === undefined || view.status !== "running") {
      return false;
    }
    this.#stopping.get(cloneId)?.abort();
    return true;
  }

  #cloneViews(): CloneView[] {
    return [...this.#clones.values()].map((view) => structuredClone(view));
  }

  /** Clones still running are stopped: the host is going away. */
  cancelAll(): void {
    for (const [id, view] of this.#clones) {
      if (view.status === "running") this.#cancelClone(id);
    }
  }
}
