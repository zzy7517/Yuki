import { isRecord, isStringArray } from "@yuki/json";
import { scriptedCall } from "./scripted-call";
import { expectPresent } from "../../../../test/expect-present";
import type {
  OperationResults,
  AgentView,
  CloneView,
  ConversationSummary,
  MachineView,
  NestedScan,
  PlaceCapabilities,
  PlaceEntry,
  PlaceListing,
  PlaceRef,
  ProjectView,
  SshHostView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { signal } from "nsh";
import { sshFakeHost } from "./ssh-fake";

// A host with places and projects, for the fixtures of adding a project: the folders of this
// computer (`/home/dev` is its home) and of one SSH host (`lab`, connected; `/home/lab`), each
// one level at a time with the files beside the folders; the repositories inside a folder, by
// what the scan is asked of; a clone that runs for a moment and says how far it is, then ends
// as the variant says; a project made new. On top of `ssh-fake.ts`, whose hosts and variants
// this keeps (`v=` names them all).
//
//   /home/dev                 projects/ work/ plain/ empty/ .config/ notes.md
//   /home/dev/projects        alpha/ (a repository, a project already)  beta/ (a repository)  notes.md
//   /home/dev/work            monorepo/ (no repository; a/, b/ and services/c/ in it are)  solo/ (a repository)
//   /home/dev/plain           readme.txt                    (no repository anywhere)
//   /home/dev/empty           nothing
//   /home/lab/proj            x/ (a repository)

const now = Date.now();
const LOCAL = "/home/dev";
const REMOTE = "/home/lab";

/** A folder, a file, or both kinds in one: what a name is under its parent. */
interface Node {
  dirs: string[];
  files: string[];
  git?: string[];
}

const tree: Partial<Record<string, Node>> = {
  "/": { dirs: ["home", "tmp", "etc"], files: [] },
  [LOCAL]: {
    dirs: ["projects", "work", "plain", "empty", ".config"],
    files: ["notes.md"],
  },
  [`${LOCAL}/.config`]: { dirs: ["git"], files: [] },
  [`${LOCAL}/projects`]: {
    dirs: ["alpha", "beta"],
    files: ["notes.md"],
    git: ["alpha", "beta"],
  },
  [`${LOCAL}/projects/alpha`]: { dirs: ["src"], files: ["README.md"] },
  [`${LOCAL}/projects/beta`]: { dirs: [], files: [] },
  [`${LOCAL}/work`]: { dirs: ["monorepo", "solo"], files: [], git: ["solo"] },
  [`${LOCAL}/work/solo`]: { dirs: [], files: ["main.ts"] },
  [`${LOCAL}/work/monorepo`]: {
    dirs: ["services", "b", "a"],
    files: ["README.md"],
  },
  [`${LOCAL}/work/monorepo/services`]: { dirs: ["c"], files: [] },
  [`${LOCAL}/work/monorepo/services/c`]: { dirs: [], files: [] },
  [`${LOCAL}/work/monorepo/a`]: { dirs: [], files: [] },
  [`${LOCAL}/work/monorepo/b`]: { dirs: [], files: [] },
  [`${LOCAL}/plain`]: { dirs: [], files: ["readme.txt"] },
  [`${LOCAL}/clones`]: { dirs: [], files: [] },
  [`${LOCAL}/empty`]: { dirs: [], files: [] },
  [REMOTE]: { dirs: ["proj"], files: [] },
  [`${REMOTE}/proj`]: { dirs: ["x"], files: [], git: ["x"] },
  [`${REMOTE}/proj/x`]: { dirs: [], files: ["README.md"] },
};

const homeOf = (machineId: string | undefined) =>
  machineId === "m-lab" ? REMOTE : LOCAL;
const displayOf = (path: string, machineId: string | undefined) => {
  const home = homeOf(machineId);
  return path === home
    ? "~"
    : path.startsWith(`${home}/`)
      ? `~${path.slice(home.length)}`
      : path;
};
const refOf = (path: string, machineId: string | undefined): PlaceRef => ({
  path,
  display: displayOf(path, machineId),
});

/** A path as the machine reads it: `~` is the home, `..` and `.` are walked, separators doubled are one. */
function resolvePath(typed: string, machineId: string | undefined): string {
  const home = homeOf(machineId);
  let path = typed.trim();
  if (path === "~" || path.startsWith("~/")) {
    path = home + path.slice(1);
  }
  if (path === "") {
    path = home;
  }
  const absolute = path.startsWith("/");
  const parts = (absolute ? path : `${home}/${path}`)
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "..") {
      out.pop();
    } else {
      out.push(part);
    }
  }
  return `/${out.join("/")}`;
}

function listingOf(path: string, machineId: string | undefined): PlaceListing {
  const node = tree[path];
  const dirs = (node?.dirs ?? [])
    .map((name) => (name.startsWith(".") ? name : name))
    .sort();
  const files = (node?.files ?? []).sort();
  const entry = (name: string, kind: "dir" | "file"): PlaceEntry => ({
    name,
    path: path === "/" ? `/${name}` : `${path}/${name}`,
    display: displayOf(
      path === "/" ? `/${name}` : `${path}/${name}`,
      machineId,
    ),
    ...(kind === "file" ? { kind: "file" as const } : {}),
    hidden: name.startsWith("."),
    git: kind === "dir" && (node?.git ?? []).includes(name),
    projectId:
      kind === "dir" &&
      machineId === undefined &&
      path === `${LOCAL}/projects` &&
      name === "alpha"
        ? "p-alpha"
        : null,
  });
  const home = homeOf(machineId);
  const crumbs =
    path === "/"
      ? [{ name: "/", path }]
      : path === home
        ? [{ name: "~", path }]
        : path.startsWith(`${home}/`)
          ? [
              { name: "~", path: homeOf(machineId) },
              ...path
                .slice(homeOf(machineId).length + 1)
                .split("/")
                .map((_, at, all) => ({
                  name: expectPresent(all[at]),
                  path: `${homeOf(machineId)}/${all.slice(0, at + 1).join("/")}`,
                })),
            ]
          : path
              .split("/")
              .filter(Boolean)
              .map((_, at, all) => ({
                name: expectPresent(all[at]),
                path: `/${all.slice(0, at + 1).join("/")}`,
              }));
  return {
    ...refOf(path, machineId),
    parent:
      path === "/"
        ? null
        : refOf(path.slice(0, path.lastIndexOf("/")) || "/", machineId),
    crumbs,
    entries: [
      ...dirs.map((name) => entry(name, "dir")),
      ...files.map((name) => entry(name, "file")),
    ],
    truncated: false,
    drives: [],
  };
}

/** What the scan finds under a folder (`apps/host/src/nested.ts`'s rules, as its results). */
const scans: Record<string, NestedScan> = {
  [`${LOCAL}/projects/alpha`]: {
    itself: true,
    repositories: [],
    truncated: false,
  },
  [`${LOCAL}/projects/beta`]: {
    itself: true,
    repositories: [],
    truncated: false,
  },
  [`${LOCAL}/work/monorepo`]: {
    itself: false,
    truncated: false,
    repositories: [
      { path: `${LOCAL}/work/monorepo/a`, name: "a" },
      { path: `${LOCAL}/work/monorepo/b`, name: "b" },
      { path: `${LOCAL}/work/monorepo/services/c`, name: "c" },
    ],
  },
  [`${LOCAL}/work`]: {
    itself: false,
    truncated: false,
    repositories: [
      { path: `${LOCAL}/work/solo`, name: "solo" },
      { path: `${LOCAL}/work/monorepo/a`, name: "a" },
      { path: `${LOCAL}/work/monorepo/b`, name: "b" },
      { path: `${LOCAL}/work/monorepo/services/c`, name: "c" },
    ],
  },
  // A folder that is no repository, with the walk stopped at its depth: so there may be more.
  [`${LOCAL}/plain`]: { itself: false, repositories: [], truncated: true },
  [`${LOCAL}/empty`]: { itself: false, repositories: [], truncated: false },
  [`${REMOTE}/proj/x`]: { itself: true, repositories: [], truncated: false },
};

/** The project a path is, as the host lists it. */
const projectAt = (path: string, machineId?: string): ProjectView =>
  ({
    id: `p-${machineId ?? "local"}-${path.split("/").at(-1)}`,
    machineId: machineId ?? "m-studio",
    path,
    display: displayOf(path, machineId),
    name:
      expectPresent((path.split("/").at(-1) ?? path)[0]).toUpperCase() +
      (path.split("/").at(-1) ?? path).slice(1),
    kind: "project",
    ownerAgentId: null,
    archived: false,
    git: !path.startsWith(`${LOCAL}/plain`),
    description: "",
    tasks: { total: 0, done: 0 },
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  }) as ProjectView;

/**
 * The fake host of `ssh-fake.ts` with places and projects over it. What the variant says, on
 * top of that host's own: "no-scan" (no `projects.scanNested`: a folder is added as it is),
 * "no-git" (the machine has no git), "no-capabilities" (an older host that cannot be asked),
 * "clone-exists" / "clone-auth" / "clone-key" / "clone-slow" (how a clone ends), "resolve-slow"
 * (the machine takes a moment to say whether a path is there), "add-fail"
 * (`projects.add` refused), "create-fail" (`projects.createFresh` refused), "scan-unsupported"
 * (the host cannot look through an SSH host's folders yet), "drops" (`lab`
 * is away while its connection is down; the fixture's buttons take that connection down and
 * bring it back), "group-fail" (`conversations.create` refused), "refuse-other" /
 * "refuse-offline" / "refuse-unknown" (`conversations.create` refused by the third phase's codes:
 * an agent on another machine, a machine not connected, one the lists do not know),
 * "refuse-agent-runtime" (`agents.runtimes` refused: the machine is not connected),
 * "refuse-runtime-unavailable" / "refuse-fixed" / "refuse-unknown-runtime" (`agents.create` refused: the
 * unavailable runtime on an SSH host, an agent's machine changed, a runtime the machine has not),
 * "agent-runtimes-none" / "agent-runtimes-odd" / "agent-runtimes-claude" (what the machine
 * says it has: nothing; Claude Code missing and two runtimes of ids the client does not know,
 * one of them the only one that can run; Claude Code and one it does not know),
 * "lab-bare" (`lab` has no agent, and one made there is kept and told of, as the host does).
 * It has an agent on each machine (`Ada` on this computer, `LabClaude` on `lab`, `NasCodex` on
 * `nas`) and keeps the groups made.
 */
export function placesFakeHost(variant: string) {
  const { host, calls, extra } = sshFakeHost(variant);
  const local: MachineView = {
    id: "m-studio",
    kind: "primary",
    name: "studio",
    status: "online",
    fingerprint: null,
    home: LOCAL,
    os: "linux",
    createdAt: now,
    lastSeenAt: now,
    version: null,
    platform: "linux-x64",
    install: null,
    protocol: null,
    updateError: null,
    tailnetNode: null,
    build: null,
  };
  // A second project of this computer, for what a group of two does (the variant says so).
  let projects: ProjectView[] = [
    projectAt(`${LOCAL}/projects/alpha`),
    ...(variant.includes("two-projects")
      ? [projectAt(`${LOCAL}/projects/beta`)]
      : []),
  ];
  if (variant.includes("multi-dir")) {
    for (const project of projects) {
      project.directories = [project.name.toLowerCase(), "sdk"].map(
        (name, position) => ({
          id: `dir-${name}`,
          path: `${LOCAL}/${name}`,
          display: `~/${name}`,
          name,
          git: true,
          position,
          machineId: local.id,
          createdAt: now,
          updatedAt: now,
        }),
      );
      project.primaryDirectoryId = expectPresent(project.directories[0]).id;
    }
  }
  const clones = signal<CloneView[]>([]);
  const inner = host.call;
  const section = <T>(items: T) => ({
    version: 1,
    revisions: {},
    sections: Array.isArray(items) ? { list: items } : { ...items },
  });
  // Laid over the SSH fake through its `extra`, so its own publishes keep all of this.
  extra.ops = [
    ...(variant.includes("multi-dir") ? ["projects.addDirectory"] : []),
    "projects.add",
    "projects.createFresh",
    ...(variant.includes("no-scan") ? [] : ["projects.scanNested"]),
    ...(variant.includes("no-capabilities") ? [] : ["places.capabilities"]),
    "places.resolve",
    "places.list",
    "places.clone",
    "places.cancelClone",
    "places.remember",
    "conversations.create",
    // "leader": the Leader version's host, which makes a project with its Leader together.
    ...(variant.includes("leader")
      ? ["projects.setLeader", "projects.createEmpty"]
      : []),
    // Only the creator asks a machine for its runtimes: where it is refused, or where the URL
    // says what the machine has.
    ...(variant.includes("runtime") ? ["agents.runtimes"] : []),
    ...(variant.includes("refuse-runtime-unavailable") ||
    variant.includes("refuse-fixed") ||
    variant.includes("refuse-unknown-runtime") ||
    variant.includes("lab-bare")
      ? ["agents.create"]
      : []),
  ];
  const sshMachine = (id: string, name: string): MachineView => ({
    ...local,
    id,
    kind: "ssh",
    name,
    home: homeOf(id),
  });
  extra.targets.machines = section([
    local,
    sshMachine("m-lab", "lab"),
    sshMachine("m-nas", "nas"),
    sshMachine("m-box", "box"),
  ]);
  // An agent on each machine a project can be on: this computer, and two SSH hosts.
  const agent = (
    id: string,
    name: string,
    runtime: AgentView["runtime"],
    machineId: string | null,
  ): AgentView => ({
    id,
    name,
    instructions: "",
    persona: "",
    runtime,
    model: null,
    thinkingLevel: null,
    machineId,
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: "",
    homeProjectId: "",
    status: "idle",
    createdAt: now,
    updatedAt: now,
  });
  // "lab-bare": no agent on `lab` until one is made there.
  const agents = [
    agent("a-ada", "Ada", "claude", "m-studio"),
    ...(variant.includes("lab-bare")
      ? []
      : [agent("a-lab", "LabClaude", "claude", "m-lab")]),
    agent("a-nas", "NasCodex", "codex", "m-nas"),
    // "agent-opencode"/"opie": one more on this computer, on a runtime the row is to name by its
    // maker's name, as the others are (Claude Code, Codex), not by its id. ("opie" leaves the
    // agent creator shut, so the new-chat dialog can be worked.)
    ...(variant.includes("agent-opencode") || variant.includes("opie")
      ? [agent("a-op", "Opie", "opencode", "m-studio")]
      : []),
  ];
  const conversations = signal<ConversationSummary[]>([]);
  extra.targets.agents = section(agents);
  const publishTalks = () => {
    extra.targets.conversations = section(conversations());
    publish();
  };
  const publish = () => {
    extra.targets.projects = section({
      list: projects,
      singleLeader: variant.includes("single-leader"),
    });
    extra.targets.places = section({ recent: [], clones: clones() });
    host.state.update((prev) => ({
      ...prev,
      ops: [...prev.ops.filter((op) => !extra.ops.includes(op)), ...extra.ops],
      targets: {
        ...prev.targets,
        ...(extra.targets as typeof prev.targets),
      },
    }));
  };
  publish();
  publishTalks();
  const log = (target: string, action: string, args: unknown) => {
    calls.update((lines) => [
      ...lines,
      `${target}.${action} ${JSON.stringify(args ?? {})}`,
    ]);
  };
  let addCalls = 0;
  async function replyToHost(
    target: string,
    action: string,
    args?: unknown,
  ): Promise<unknown> {
    const raw = isRecord(args) ? args : {};
    const input = {
      machineId: typeof raw.machineId === "string" ? raw.machineId : undefined,
      name: typeof raw.name === "string" ? raw.name : undefined,
      path: typeof raw.path === "string" ? raw.path : undefined,
      parent: typeof raw.parent === "string" ? raw.parent : undefined,
      cloneId: typeof raw.cloneId === "string" ? raw.cloneId : undefined,
      runtime: typeof raw.runtime === "string" ? raw.runtime : undefined,
      url: typeof raw.url === "string" ? raw.url : undefined,
      agentIds: isStringArray(raw.agentIds) ? raw.agentIds : undefined,
      projectId: typeof raw.projectId === "string" ? raw.projectId : undefined,
      stewardId: typeof raw.stewardId === "string" ? raw.stewardId : undefined,
    };
    if (target === "places" && action === "capabilities") {
      log(target, action, args);
      return {
        flavor: "posix",
        home: homeOf(input.machineId),
        git: !variant.includes("no-git"),
        gh: "missing",
        mkdir: true,
        cloneParent: refOf(
          `${homeOf(input.machineId)}/clones`,
          input.machineId,
        ),
      } satisfies PlaceCapabilities;
    }
    if (target === "places" && action === "resolve") {
      log(target, action, args);
      // With "resolve-slow" in the URL, the machine takes a moment to answer, long enough to
      // see that nothing is to be pressed meanwhile.
      if (variant.includes("resolve-slow")) {
        await new Promise((resolve) => {
          setTimeout(resolve, 400);
        });
      }
      const path = resolvePath(expectPresent(input.path), input.machineId);
      const node = tree[path];
      return {
        ...refOf(path, input.machineId),
        exists: node !== undefined,
        directory: node !== undefined,
      };
    }
    if (target === "places" && action === "list") {
      log(target, action, args);
      const path = input.path
        ? resolvePath(input.path, input.machineId)
        : homeOf(input.machineId);
      if (tree[path] === undefined) {
        throw new WireError("server", "not_found", {
          code: "not_found",
          params: { path },
        });
      }
      if (input.machineId === "m-nas") {
        throw new WireError("server", "offline", {
          code: "offline",
          params: {},
        });
      }
      // With "drops" in the URL, `lab` is away while its connection is down (the fixture takes
      // it down): nothing of it can be listed until the connection is back.
      if (variant.includes("drops") && input.machineId === "m-lab") {
        const hosts = (
          host.state().targets as unknown as {
            sshHosts: { sections: { list: SshHostView[] } };
          }
        ).sshHosts.sections.list;
        const lab = hosts.find((one) => one.machineId === "m-lab");
        if (lab?.connection?.status !== "connected") {
          throw new WireError("server", "offline", {
            code: "offline",
            params: {},
          });
        }
      }
      return listingOf(path, input.machineId);
    }
    if (target === "places" && action === "remember") {
      log(target, action, args);
      return {};
    }
    if (target === "places" && action === "clone") {
      log(target, action, args);
      if (variant.includes("clone-exists")) {
        throw new WireError("server", "exists", {
          code: "exists",
          params: {},
        });
      }
      if (variant.includes("clone-auth")) {
        throw new WireError("server", "auth", {
          code: "auth",
          params: {
            detail:
              "fatal: could not read from 'https://example.com/user/repo.git': authentication failed",
          },
        });
      }
      const name =
        input.name ||
        expectPresent(expectPresent(input.url).split("/").at(-1)).replace(
          /\.git$/u,
          "",
        );
      const destination = `${expectPresent(input.parent).replace(/\/+$/u, "")}/${name}`;
      const clone: CloneView = {
        id: "c1",
        machineId: input.machineId ?? "m-studio",
        repo: expectPresent(input.url),
        target: refOf(destination, input.machineId),
        status: "running",
        progress: null,
        failure: null,
        startedAt: now,
        endedAt: null,
      };
      clones.set([clone]);
      publish();
      const step = (change: Partial<CloneView>, after: number) =>
        setTimeout(() => {
          clones.update((all) =>
            all.map((one) => (one.id === "c1" ? { ...one, ...change } : one)),
          );
          publish();
        }, after);
      if (variant.includes("clone-key")) {
        step(
          {
            status: "failed",
            endedAt: now,
            failure: {
              code: "auth",
              detail: "git@github.com: Permission denied (publickey).",
            },
          },
          400,
        );
      } else if (variant.includes("clone-slow")) {
        step({ progress: { phase: "Receiving objects", percent: 45 } }, 400);
      } else {
        step({ progress: { phase: "Counting objects", percent: 45 } }, 400);
        step({ progress: { phase: "Receiving objects", percent: 100 } }, 800);
        step({ status: "done", progress: null, endedAt: now }, 1200);
      }
      return { clone };
    }
    if (target === "places" && action === "cancelClone") {
      log(target, action, args);
      clones.update((all) =>
        all.map((one) =>
          one.id === input.cloneId
            ? { ...one, status: "cancelled", endedAt: now }
            : one,
        ),
      );
      publish();
      return { cancelled: true };
    }
    if (
      target === "agents" &&
      action === "create" &&
      variant.includes("lab-bare")
    ) {
      // Made as the host makes one: on the list from here, and given back to whoever asked.
      log(target, action, args);
      const made = agent(
        `a-made-${agents.length + 1}`,
        String(input.name),
        input.runtime as AgentView["runtime"],
        input.machineId ?? "m-studio",
      );
      agents.push(made);
      extra.targets.agents = section(agents);
      publish();
      return { agent: made };
    }
    if (
      target === "agents" &&
      action === "create" &&
      variant.includes("refuse-")
    ) {
      log(target, action, args);
      // The requested CLI cannot run on this host.
      if (variant.includes("refuse-runtime-unavailable")) {
        throw new WireError("server", "Codex cannot run on m-lab", {
          code: "runtime_not_on_machine",
          params: {
            runtime: expectPresent(input.runtime),
            machineId: input.machineId ?? "m-studio",
          },
        });
      }
      if (variant.includes("refuse-fixed")) {
        throw new WireError("server", "an agent's machine does not change", {
          code: "machine_fixed",
          params: { agentId: "a-lab", machineId: "m-lab" },
        });
      }
      if (variant.includes("refuse-unknown-runtime")) {
        throw new WireError(
          "server",
          `that SSH host has no runtime ${input.runtime}`,
          {
            code: "unknown_runtime",
            params: {
              runtime: expectPresent(input.runtime),
              ...(input.machineId ? { machineId: input.machineId } : {}),
            },
          },
        );
      }
    }
    if (target === "agents" && action === "runtimes") {
      log(target, action, args);
      // With "refuse-agent-runtime" in the URL, the machine asked is not connected.
      if (variant.includes("refuse-agent-runtime")) {
        throw new WireError("server", "machine not connected", {
          code: "machine_offline",
          params: { machineId: input.machineId ?? "m-studio" },
        });
      }
      // What an SSH machine says of itself: only what it has, by ids of its own.
      const info = (
        id: string,
        label: string,
        status: "available" | "missing",
      ) => ({
        id,
        label,
        status,
        models:
          status === "available"
            ? [
                {
                  id: `${id}-model`,
                  name: `${label} model`,
                  default: true,
                  efforts: [],
                },
              ]
            : [],
      });
      if (variant.includes("runtimes-none")) {
        return {
          runtimes: [],
        } satisfies OperationResults["agents"]["runtimes"];
      }
      if (variant.includes("runtimes-odd")) {
        return {
          runtimes: [
            info("claude", "Claude Code", "missing"),
            info("kimi", "Kimi", "available"),
            info("scripted", "Scripted", "available"),
          ],
        };
      }
      if (variant.includes("runtimes-claude")) {
        return {
          runtimes: [
            info("claude", "Claude Code", "available"),
            info("kimi", "Kimi", "available"),
          ],
        };
      }
      return {};
    }
    if (target === "projects" && action === "scanNested") {
      log(target, action, args);
      // With "scan-unsupported" in the URL, the host says it cannot look through a host's
      // folders yet, as the third phase's did before its scan was there.
      if (
        variant.includes("scan-unsupported") &&
        input.machineId !== undefined
      ) {
        throw new WireError("server", "unsupported", {
          code: "unsupported",
          params: {},
        });
      }
      if (input.machineId === "m-nas") {
        throw new WireError("server", "not_connected", {
          code: "not_connected",
          params: {},
        });
      }
      const path = resolvePath(expectPresent(input.path), input.machineId);
      await new Promise((resolve) => {
        setTimeout(resolve, variant.includes("scan-slow") ? 1500 : 60);
      });
      return (
        scans[path] ?? {
          itself: false,
          repositories: [],
          truncated: false,
        }
      );
    }
    if (target === "conversations" && action === "create") {
      log(target, action, args);
      if (variant.includes("group-fail")) {
        throw new WireError("server", "other", {
          code: "other",
          params: { detail: "that machine runs no agent yet" },
        });
      }
      // The third phase's refusals, each as the host's own words for the logs and the code for
      // the client to say.
      if (variant.includes("refuse-other")) {
        throw new WireError(
          "server",
          "agent a-lab is on m-lab, the project on m-studio",
          {
            code: "agent_other_machine",
            params: { agentId: "a-lab", machineId: "m-lab" },
          },
        );
      }
      if (
        variant.includes("refuse-offline") ||
        variant.includes("refuse-unknown")
      ) {
        throw new WireError("server", "machine not connected", {
          code: "machine_offline",
          params: {
            machineId: variant.includes("refuse-unknown") ? "m-nope" : "m-lab",
          },
        });
      }
      const made: ConversationSummary = {
        id: `c-${conversations().length + 1}`,
        projectId: input.projectId ?? `home-${input.agentIds?.[0] ?? "agent"}`,
        kind: "group",
        name: input.name || "A group",
        archived: false,
        stewardId: input.stewardId ?? null,
        participants: [],
        lastSeq: 0,
        readSeq: 0,
        unread: 0,
        preview: "",
        lastMessageAt: null,
        createdAt: now,
        updatedAt: now,
      };
      conversations.set([...conversations(), made]);
      publishTalks();
      return { conversation: made };
    }
    if (target === "projects" && action === "add") {
      log(target, action, args);
      addCalls += 1;
      if (variant.includes("second-add-fail") && addCalls === 2) {
        throw new WireError("server", "offline", {
          code: "machine_offline",
          params: { machineId: input.machineId ?? "m-studio" },
        });
      }
      if (
        !variant.includes("second-add-fail") &&
        variant.includes("add-fail")
      ) {
        throw new WireError("server", "not_directory", {
          code: "not_directory",
          params: { path: expectPresent(input.path) },
        });
      }
      const path = resolvePath(expectPresent(input.path), input.machineId);
      // A clone's folder is there once the clone is done, though the tree never heard of it.
      if (tree[path] === undefined && !path.startsWith(`${LOCAL}/clones/`)) {
        throw new WireError("server", "not_found", {
          code: "not_found",
          params: { path },
        });
      }
      const existed = projects.some(
        (one) =>
          one.path === path &&
          one.machineId === (input.machineId ?? "m-studio"),
      );
      const project =
        projects.find(
          (one) =>
            one.path === path &&
            one.machineId === (input.machineId ?? "m-studio"),
        ) ?? projectAt(path, input.machineId);
      if (!existed) {
        projects = [...projects, project];
      }
      publish();
      return { project, existed };
    }
    if (target === "projects" && action === "createEmpty") {
      log(target, action, args);
      const path = `${LOCAL}/empty/${input.name}`;
      const project = {
        ...projectAt(path),
        path: "",
        display: "",
        git: false,
      };
      projects = [...projects, project];
      publish();
      return { project };
    }
    if (target === "projects" && action === "createFresh") {
      log(target, action, args);
      if (expectPresent(input.name).includes("/")) {
        throw new WireError("server", "name_invalid", {
          code: "name_invalid",
          params: { name: expectPresent(input.name) },
        });
      }
      if (variant.includes("create-fail")) {
        throw new WireError("server", "target_not_empty", {
          code: "target_not_empty",
          params: { name: expectPresent(input.name) },
        });
      }
      const path = `${resolvePath(expectPresent(input.parent), input.machineId)}/${input.name}`;
      const project = projectAt(path, input.machineId);
      projects = [...projects, project];
      publish();
      return { project, existed: false };
    }
    return inner(target, action, args);
  }
  host.call = scriptedCall(replyToHost);
  return { host, calls, clones };
}
