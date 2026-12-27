import { scriptedCall } from "./scripted-call";
import { Fonts, Palette, Screen, type Layout } from "../../src/ui";
import type {
  AgentView,
  ConversationSummary,
  MachineView,
  PlaceListing,
  ProjectSkillView,
  ProjectView,
  SkillLibraryArgs,
  SkillMarketView,
  SkillSource,
  SkillPlacementState,
  SkillPlacementView,
  SkillRootsView,
  SkillUpdate,
  SkillView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import {
  colorScheme,
  mount,
  signal,
  Storage,
  Text,
  UrlScheme,
  View,
  windowSize,
} from "nsh";
import { Workspace } from "../../src/app/workspace";
import { storedPalette } from "../../src/app/appearance-preferences";
import { palette } from "../../src/components";

import { NotificationHost } from "../../src/components/notifications";
import { SkillSettings } from "../../src/pages/settings/skills/skill-list";
import { useFeatures } from "../../src/services/features";
import { createHost, Host } from "../../src/services/host";

// Settings › Skills over a host that has the library: four skills of the list (two from a
// folder and two from git: `deploy` changed here, an update waiting, a conflict where it should
// stand; `release-notes` and `deploy` given to a project too, with a conflict in the project's
// folder and one kept there; `old-notes` with its folder gone), five agents of whom two cannot
// be ticked, and the host's roots. Every call is logged as `<target>.<action> <json>`, and what the host keeps follows each call as a host's would. Storage `yuki.appearance.palette`
// picks the skin. The URL names a variant: `empty` (no skill yet), `no-places` (a host whose
// folders cannot be walked, so no folder browser), `taken` (every name the library already
// has), `missing` (the host names the library's calls but answers nothing for it),
// `check-failed` / `check-gone` / `check-current` (what a look at a repository found),
// `stubborn` (the skill in `~/.agents/skills` cannot be brought in), `workspace` (the whole
// workspace over the same host, to reach Settings the way the user does).
//
// The host says hello with the library's own ops, `skills.add` to `skills.removeFromProject`,
// and no `plugins` target: those `skills.*` ops are what once turned plugin pages and
// their market on, and must not now (`services/features.ts`). The first line of the screen says
// what `useFeatures` makes of it, for a test to hold on to.

const now = Date.now();

const agent = (
  id: string,
  name: string,
  runtime: string,
  machineId: string | null,
): AgentView =>
  ({
    id,
    name,
    runtime,
    machineId,
    systemRole: null,
    instructions: "",
    persona: "",
    model: null,
    thinkingLevel: null,
    plugins: [],
    skippedPlugins: [],
    avatarSeed: null,
    avatarSeeds: [],
    home: `/home/dev/.yuki/agents/${id}`,
    homeProjectId: `p-${id}`,
    status: "idle",
    createdAt: now,
    updatedAt: now,
  }) as unknown as AgentView;

const agents: AgentView[] = [
  agent("ada", "Ada", "claude", null),
  // Not ticked for any skill, but in Ada's folder: it reads what Ada does.
  agent("lin", "Lin", "claude", null),
  agent("bob", "Bob", "codex", null),
  // A runtime the host has no skills folder for, and an agent on another machine.
  agent("rex", "Rex", "vibe", null),
  agent("zoe", "Zoe", "claude", "m-lab"),
];

const machine = {
  id: "m1",
  kind: "primary",
  name: "This computer",
  status: "online",
  os: "linux",
} as unknown as MachineView;

const project: ProjectView = {
  id: "p-notes",
  machineId: "m1",
  path: "/home/dev/notes",
  display: "~/notes",
  name: "Notes",
  kind: "project",
  ownerAgentId: null,
  archived: false,
  createdAt: now,
  updatedAt: now,
};

/** One chat, so the workspace's chat page has a list. */
const group: ConversationSummary = {
  id: "group",
  projectId: "p-notes",
  kind: "group",
  name: "Release week",
  archived: false,
  stewardId: null,
  participants: [],
  lastSeq: 0,
  readSeq: 0,
  unread: 0,
  preview: "",
  lastMessageAt: null,
  createdAt: 0,
  updatedAt: 0,
};

const roots: SkillRootsView = {
  machineId: "m1",
  sharedDirectory: "/home/dev/.agents/skills",
  runtimes: [
    {
      runtime: "claude",
      directory: "/home/dev/.claude/skills",
      readsShared: false,
    },
    {
      runtime: "codex",
      directory: "/home/dev/.codex/skills",
      readsShared: true,
    },
  ],
};

const place = (
  where: string,
  scope: "user" | "project",
  runtime: string | null,
  directory: string,
  state: SkillPlacementState,
  extra: Partial<SkillPlacementView> = {},
): SkillPlacementView => ({
  where,
  scope,
  runtime,
  directory,
  agents: scope === "user" ? ["ada"] : [],
  state,
  conflict: state === "conflict" ? "folder" : null,
  // The system's words, as a host passes them on when it could not write there.
  detail:
    state === "error"
      ? "EACCES: permission denied, mkdir '/home/dev/.claude/skills'"
      : null,
  ...extra,
});

const skill = (
  id: string,
  name: string,
  description: string,
  source: SkillView["source"],
  extra: Partial<SkillView> = {},
): SkillView => ({
  id,
  name,
  description,
  source,
  agents: [],
  edited: false,
  missing: false,
  frontmatter: "ok",
  update: null,
  placements: [],
  projects: [],
  origin: "catalog",
  nativePlaces: [],
  nativeRuntimes: [],
  sharedRuntimes: [],
  syncedRuntimes: [],
  ...extra,
});

function initialSkills(variant: string): SkillView[] {
  if (variant === "empty") {
    return [];
  }
  if (variant === "long") {
    return Array.from({ length: 25 }, (_, at) =>
      skill(
        `s-${at}`,
        `skill-${at + 1}`,
        `Description for skill ${at + 1}`,
        { kind: "folder", path: `/home/dev/skills/skill-${at + 1}` },
        { agents: at % 2 === 0 ? ["ada"] : [] },
      ),
    );
  }
  return [
    skill(
      "s-notes",
      "release-notes",
      "Write release notes from the commits",
      { kind: "folder", path: "/home/dev/skills/release-notes" },
      {
        agents:
          variant === "installed-filter"
            ? ["runtime:claude", "runtime:pi"]
            : ["ada"],
        projects: ["p-notes"],
        placements: [
          place(
            "user:claude",
            "user",
            "claude",
            "/home/dev/.claude/skills/release-notes",
            "linked",
          ),
        ],
      },
    ),
    skill(
      "s-deploy",
      "deploy",
      "Ship a service step by step",
      {
        kind: "git",
        url: "https://github.com/acme/deploy-skill.git",
        ref: "main",
        subPath: null,
      },
      {
        agents: ["ada", "bob"],
        edited: true,
        update: { state: "available", note: "a1b2c3d" },
        projects: ["p-notes"],
        placements: [
          place(
            "user:claude",
            "user",
            "claude",
            "/home/dev/.claude/skills/deploy",
            "conflict",
          ),
          place(
            "user:codex",
            "user",
            "codex",
            "/home/dev/.codex/skills/deploy",
            "copied",
            { agents: ["bob"] },
          ),
        ],
      },
    ),
    skill(
      "s-tidy",
      "tidy",
      "Tidy a repository before a release",
      {
        kind: "git",
        url: "git@github.com:acme/tidy.git",
        ref: null,
        subPath: "skills/tidy",
      },
      { update: { state: "current", note: null } },
    ),
    skill(
      "s-gone",
      "old-notes",
      "",
      { kind: "folder", path: "/home/dev/skills/old-notes" },
      {
        missing: true,
        frontmatter: "unreadable",
        placements: [
          place(
            "user:claude",
            "user",
            "claude",
            "/home/dev/.claude/skills/old-notes",
            "error",
            { agents: [] },
          ),
        ],
      },
    ),
    // Native skills discovered on disk, merged directly into the unified single list.
    skill(
      "native:pdf",
      "pdf",
      "Read PDFs and answer questions about them",
      { kind: "folder", path: "/home/dev/.claude/skills/pdf" },
      {
        origin: "native",
        agents: ["ada", "lin", "bob"],
        nativePlaces: [
          { where: "claude", path: "/home/dev/.claude/skills/pdf" },
          { where: "codex", path: "/home/dev/.codex/skills/pdf" },
        ],
        nativeRuntimes: ["claude", "codex"],
      },
    ),
    skill(
      "native:lint",
      "lint",
      "Lint files across runtimes",
      { kind: "folder", path: "/home/dev/.agents/skills/lint" },
      {
        origin: "native",
        agents: ["bob"],
        nativePlaces: [
          { where: "agents", path: "/home/dev/.agents/skills/lint" },
        ],
        sharedRuntimes: ["codex"],
      },
    ),
  ];
}

const initialProjects = (
  variant: string,
): Record<string, ProjectSkillView[]> =>
  variant === "empty"
    ? {}
    : {
        "p-notes": [
          // A conflict in the project's own folder: it counts for the skill as much as one in
          // an agent's, though the library's list does not carry it.
          {
            skillId: "s-notes",
            placements: [
              place(
                "project:p-notes:claude",
                "project",
                "claude",
                "/home/dev/notes/.yuki/skills/release-notes",
                "conflict",
                { conflict: "link" },
              ),
            ],
          },
          {
            skillId: "s-deploy",
            placements: [
              place(
                "project:p-notes:codex",
                "project",
                "codex",
                "/home/dev/notes/.yuki/skills/deploy",
                "kept",
                { conflict: "link" },
              ),
            ],
          },
        ],
      };

/** `SKILL.md` as the library keeps it, by skill (including native skills on disk). */
const initialFiles = (): Record<string, string> => ({
  "s-notes":
    "---\nname: release-notes\ndescription: Write release notes\n---\n\n# Release notes\n\nList the commits.",
  "s-tidy": "---\nname: tidy\n---\nTidy.",
  "native:pdf": "---\nname: pdf\ndescription: Read PDFs\n---\n# PDF reader",
  "native:lint": "---\nname: lint\n---\n# Lint",
});

/** What a look at a repository found, by the fixture's variant (`check-failed`, `check-gone`, `check-current`); an update waits otherwise. */
const checkResult = (variant: string): SkillUpdate => {
  switch (variant) {
    case "check-failed":
      return {
        state: "failed",
        note: "fatal: could not resolve host github.com",
      };
    case "check-gone":
      return { state: "gone", note: null };
    case "check-current":
      return { state: "current", note: null };
    default:
      return { state: "available", note: "f00d123" };
  }
};

/** One level of this computer's folders, for the folder browser: `~` holds `skills`, which holds a skill and a file. */
function listing(path: string): PlaceListing {
  const home = "/home/dev";
  const display = (of: string) => of.replace(home, "~");
  const at = path === home ? home : `${home}/skills`;
  return {
    path: at,
    display: display(at),
    parent: at === home ? null : { path: home, display: "~" },
    crumbs:
      at === home
        ? [{ name: "~", path: home }]
        : [
            { name: "~", path: home },
            { name: "skills", path: at },
          ],
    entries:
      at === home
        ? [
            {
              name: "skills",
              path: `${home}/skills`,
              display: "~/skills",
              hidden: false,
              git: false,
              projectId: null,
            },
          ]
        : [
            {
              name: "release-notes",
              path: `${at}/release-notes`,
              display: display(`${at}/release-notes`),
              hidden: false,
              git: false,
              projectId: null,
            },
            {
              name: "notes.md",
              path: `${at}/notes.md`,
              display: display(`${at}/notes.md`),
              kind: "file",
              hidden: false,
              git: false,
              projectId: null,
            },
          ],
    truncated: false,
    drives: [],
  };
}

void Storage.getItem("yuki.appearance.palette").then((storedSkin) => {
  const paletteId = signal(storedPalette(storedSkin));
  const fonts = signal({ interface: "", mono: "" });
  function Fixture() {
    const variant = UrlScheme.url()?.split("/").at(-1) ?? "full";
    const multiple =
      variant.startsWith("machines") || variant === "installed-filter";
    const build: MachineView = {
      ...machine,
      id: "m2",
      kind: "ssh",
      name: "Build machine",
    };
    let remoteName = "remote-notes";
    let sequence = 100;
    let dropped = false;
    const host = createHost();
    const calls = signal<string[]>([]);
    let skills = initialSkills(variant);
    let given = initialProjects(variant);
    const files = initialFiles();
    const list = <T,>(items: T[]) => ({
      sections: { list: items },
      revisions: {},
      version: 0,
    });
    const draw = () => {
      host.state.update((state) => ({
        ...state,
        targets: {
          ...state.targets,
          skills: {
            version: 1,
            revisions: {},
            sections: { list: skills, roots, projects: given },
          },
        },
      }));
    };
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        ...(multiple ? ["agents.library", "agents.runtimes"] : []),
        "skills.add",
        "skills.remove",
        "skills.read",
        "skills.save",
        "skills.setAgents",
        "skills.resolve",
        "skills.checkUpdate",
        "skills.applyUpdate",
        "skills.addToProject",
        "skills.removeFromProject",
        // Finding skills, bringing them in, and every repository at once.
        ...(variant === "bare"
          ? []
          : [
              "skills.probe",
              "skills.install",
              "skills.create",
              "skills.files",
              "skills.readFile",
              "skills.checkUpdates",
              "skills.updateAll",
              "skills.market",
            ]),
        // The neighbours Settings lists around the library: MCP servers (which the Skills
        // section follows), and the projects page of the sidebar.
        "mcp.list",
        "projects.add",
        ...(variant === "no-places"
          ? []
          : ["places.list", "places.resolve", "places.capabilities"]),
      ],
      targets: {
        ...state.targets,
        agents: list(agents),
        machines: list([
          machine,
          ...(multiple ? [build] : []),
          ...(variant === "installed-filter"
            ? [
                {
                  ...machine,
                  id: "m3",
                  name: "Empty box",
                  kind: "ssh",
                  status: "online",
                },
              ]
            : []),
        ]),
        projects: list([project]),
        conversations: list([group]),
        ...(variant === "missing"
          ? {}
          : {
              skills: {
                version: 1,
                revisions: {},
                sections: { list: skills, roots, projects: given },
              },
            }),
      },
      // The library's calls are named, but nothing is under the target: it did not load.
      missing: variant === "missing" ? { skills: true } : state.missing,
    }));
    // A host that has said hello: what it has is what it named.
    host.everConnected.set(true);
    // Where it is, as a connected workspace has it: the chat page reads it.
    host.address.set({ origin: "http://example.invalid" });
    /** A refusal as the wire brings it: the host's own sentence, and under it its code. */
    const refuse = (
      code: string,
      message: string,
      params: Record<string, string | number> = {},
    ): never => {
      throw new WireError("server", message, { code, params });
    };
    async function replyToHost(
      target: string,
      action: string,
      args?: unknown,
    ): Promise<unknown> {
      calls.update((log) => [
        ...log,
        `${target}.${action} ${JSON.stringify(args ?? {})}`,
      ]);
      const input = (args ?? {}) as Record<string, unknown>;
      if (target === "agents" && action === "runtimes") {
        if (variant === "installed-filter") {
          if (input.machineId === "m2") {
            return {
              runtimes: [
                {
                  id: "codex",
                  label: "Codex",
                  status: "available",
                  models: [],
                },
                {
                  id: "claude",
                  label: "Claude Code",
                  status: "missing",
                  models: [],
                },
                { id: "pi", label: "Pi", status: "missing", models: [] },
              ],
            };
          }
          if (input.machineId === "m3") {
            return {
              runtimes: [
                {
                  id: "claude",
                  label: "Claude Code",
                  status: "missing",
                  models: [],
                },
                {
                  id: "codex",
                  label: "Codex",
                  status: "missing",
                  models: [],
                },
              ],
            };
          }
          return {
            runtimes: [
              {
                id: "claude",
                label: "Claude Code",
                status: "available",
                models: [],
              },
              {
                id: "codex",
                label: "Codex",
                status: "unauthenticated",
                models: [],
              },
              { id: "pi", label: "Pi", status: "missing", models: [] },
              {
                id: "cursor",
                label: "Cursor CLI",
                status: "missing",
                models: [],
              },
            ],
          };
        }
        return {
          runtimes: [
            { id: "codex", label: "Codex", status: "available", models: [] },
          ],
        };
      }
      if (target === "agents" && action === "library") {
        if (
          variant === "machines-drop" &&
          input.action === "read" &&
          !dropped
        ) {
          dropped = true;
          const change = (status: "offline" | "online") => {
            host.state.update((state) => ({
              ...state,
              targets: {
                ...state.targets,
                machines: list([machine, { ...build, status }]),
              },
            }));
          };
          setTimeout(() => {
            change("offline");
          }, 1000);
          setTimeout(() => {
            sequence = 0;
            remoteName = "after-restart";
            change("online");
          }, 2000);
        }
        return {
          sequence: variant === "machines-drop" ? ++sequence : 1,
          sections: {
            list: [
              {
                ...skills[0],
                name: input.machineId === "m3" ? "empty-box-notes" : remoteName,
                agents: [],
              },
            ],
            projects: {},
            roots: {
              ...roots,
              machineId: String(input.machineId ?? "m2"),
            },
          },
          result:
            input.action === "read" ? { text: "original" } : { skills: [] },
        };
      }
      if (target === "places") {
        if (action === "capabilities") {
          return {
            flavor: "posix",
            home: "/home/dev",
            git: true,
            gh: "missing",
            mkdir: true,
            cloneParent: { path: "/home/dev", display: "~" },
          };
        }
        if (action === "resolve") {
          return {
            path: input.path,
            display: String(input.path).replace("/home/dev", "~"),
            exists: true,
            directory: true,
          };
        }
        if (action === "list") {
          return listing(
            typeof input.path === "string" && input.path !== ""
              ? input.path.replace(/^~(?=\/|$)/u, "/home/dev")
              : "/home/dev",
          );
        }
        return {};
      }
      if (target !== "skills") {
        return {};
      }
      const id = input.id as string;
      const one = (): SkillView => {
        const found = skills.find((item) => item.id === id);
        // An arrow function's `never` does not narrow by call, so it is returned.
        return found ?? refuse("notFound", `no skill of the library is ${id}`);
      };
      /** The skill as the host keeps it now: written to its list, and sent back. */
      const put = (next: SkillView) => {
        skills = skills.map((item) => (item.id === next.id ? next : item));
        draw();
        return { skill: next };
      };
      /** Its file is gone with its folder: nothing of it can be read or written. */
      const requireThere = (): SkillView => {
        const found = one();
        return found.missing
          ? refuse("missing", "the skill's folder is gone from the library")
          : found;
      };
      switch (action) {
        case "read":
          requireThere();
          if (variant === "read-race-fail") {
            if (id === "s-notes") {
              await new Promise((resolve) => {
                setTimeout(resolve, 150);
              });
            }
            if (id === "s-deploy") {
              return refuse("unavailable", "Could not read SKILL.md from disk");
            }
          }
          return { text: files[id] ?? "" };
        case "save": {
          requireThere();
          const text = input.text as string;
          // What a skill is called is read again from the file: a name another goes by is refused.
          if (/^name:\s*deploy\b/mu.test(text) && id !== "s-deploy") {
            refuse(
              "nameTaken",
              "a skill named deploy is already in the library",
              { name: "deploy" },
            );
          }
          files[id] = text;
          return put({ ...one(), edited: true });
        }
        case "setAgents": {
          if (variant === "fail-write") {
            return refuse(
              "unavailable",
              "the skill's folder could not be linked",
            );
          }
          const cur = one();
          if (variant === "stubborn" && cur.id === "native:lint") {
            return refuse("unavailable", "lint's folder could not be linked");
          }
          return put({ ...cur, agents: input.agents as string[] });
        }
        case "resolve": {
          const state: SkillPlacementState =
            input.choice === "library" ? "linked" : "kept";
          const next = one();
          const mine = next.placements.find(
            (item) => item.where === input.where,
          );
          if (mine) {
            return put({
              ...next,
              placements: next.placements.map((item) =>
                item.where === input.where
                  ? { ...item, state, conflict: null }
                  : item,
              ),
            });
          }
          // A placement inside a project: the key says which, so every project is looked at.
          for (const [projectId, list0] of Object.entries(given)) {
            const mine0 = list0.find((item) => item.skillId === id);
            if (
              mine0?.placements.some((item) => item.where === input.where) !==
              true
            ) {
              continue;
            }
            given = {
              ...given,
              [projectId]: list0.map((item) =>
                item.skillId === id
                  ? {
                      ...item,
                      placements: item.placements.map((at) =>
                        at.where === input.where
                          ? { ...at, state, conflict: null }
                          : at,
                      ),
                    }
                  : item,
              ),
            };
            draw();
            return { skill: next };
          }
          return refuse(
            "notFound",
            `no placement of ${id} is ${String(input.where)}`,
          );
        }
        case "checkUpdate":
          return put({ ...one(), update: checkResult(variant) });
        case "applyUpdate":
          if (variant === "machines-slow") {
            await new Promise((resolve) => {
              setTimeout(resolve, 1000);
            });
          }
          one();
          if (variant === "check-failed") {
            refuse(
              "gitFailed",
              "git could not fetch it: fatal: not a git repository",
            );
          }
          // Changed in the library: not replaced without the word that says to.
          if (input.replaceEdited !== true && one().edited) {
            refuse(
              "edited",
              "the skill was changed in the library since it was added",
            );
          }
          return put({
            ...one(),
            edited: false,
            update: { state: "current", note: null },
          });
        case "remove":
          skills = skills.filter((item) => item.id !== id);
          draw();
          return { id };
        case "add": {
          const add = input as SkillLibraryArgs["add"];
          if (add.source === "folder") {
            const name = (add.path ?? "").split("/").at(-1) ?? "";
            if (variant === "taken" || name === "deploy") {
              refuse(
                "nameTaken",
                "a skill named deploy is already in the library",
                { name: "deploy" },
              );
            }
            if (name.startsWith("no-skill")) {
              refuse("noSkill", `no SKILL.md in ${add.path ?? ""}`, {
                path: add.path ?? "",
              });
            }
            if (name.startsWith("not-a-folder")) {
              refuse("notAFolder", `${add.path ?? ""} is not a folder`, {
                path: add.path ?? "",
              });
            }
          } else {
            // An address has a host in it; one that would not fetch says why in the host's words.
            if (!(add.url ?? "").includes(".")) {
              refuse(
                "gitAddress",
                `${add.url ?? "the address"} is not an address`,
              );
            }
            if ((add.url ?? "").includes("fails")) {
              refuse(
                "gitFailed",
                "git could not fetch it: fatal: repository not found",
              );
            }
          }
          const name =
            (add.subPath?.split("/").at(-1) ?? "") ||
            ((add.url ?? "")
              .replace(/\.git$/u, "")
              .split("/")
              .at(-1) ??
              "") ||
            ((add.path ?? "").split("/").at(-1) ?? "") ||
            "skill";
          const made = skill(`s-${name}`, name, "", {
            kind: add.source === "folder" ? "folder" : "git",
            ...(add.source === "folder"
              ? { path: add.path ?? "" }
              : {
                  url: add.url ?? "",
                  ref: add.ref ?? null,
                  subPath: add.subPath ?? null,
                }),
          } as SkillView["source"]);
          skills = [...skills, made];
          draw();
          return { skill: made };
        }
        case "addToProject": {
          const projectId = input.projectId as string;
          given = {
            ...given,
            [projectId]: [
              ...(given[projectId] ?? []),
              {
                skillId: id,
                placements: [
                  place(
                    `project:${projectId}:claude`,
                    "project",
                    "claude",
                    `/home/dev/notes/.yuki/skills/${one().name}`,
                    "linked",
                  ),
                ],
              },
            ],
          };
          return put({ ...one(), projects: [...one().projects, projectId] });
        }
        case "removeFromProject": {
          const projectId = input.projectId as string;
          given = {
            ...given,
            [projectId]: (given[projectId] ?? []).filter(
              (item) => item.skillId !== id,
            ),
          };
          return put({
            ...one(),
            projects: one().projects.filter((item) => item !== projectId),
          });
        }
        case "probe": {
          const where = String(input.where ?? "").trim();
          if (where === "") {
            refuse("noSkill", "write where to look for skills", {
              detail: "a folder on this computer, or a repository's address",
            });
          }
          const path = where.replace(/^~(?=\/|$)/u, "/home/dev");
          // A repository's address.
          if (!path.startsWith("/")) {
            if (path === "not-an-address") {
              refuse("gitAddress", "not-an-address is not an address", {
                detail: "not-an-address is not an address",
              });
            }
            if (path.includes("fails")) {
              refuse(
                "gitFailed",
                "git did not fetch it: fatal: repository not found",
                { detail: "fatal: repository not found" },
              );
            }
            const name =
              (path
                .replace(/\.git$/u, "")
                .split("/")
                .pop() ??
                "") ||
              "skill";
            // `…/kit.git` keeps its skill in a folder of its name; a bare one in its top.
            const key = name === "kit" ? "kit" : "";
            return {
              from: { kind: "git", url: path, ref: null },
              candidates: [
                {
                  key,
                  name,
                  description: "",
                  inLibrary: skills.some((item) => item.name === name),
                },
              ],
            };
          }
          const name = path.split("/").filter(Boolean).pop() ?? "";
          if (name.startsWith("not-a-folder")) {
            refuse("notAFolder", `${where} is not a folder`, { path: where });
          }
          if (name.startsWith("no-skill")) {
            refuse("noSkill", `no SKILL.md in ${where}`, { path: where });
          }
          // A skill's own folder is one skill; the folder that holds them lists them.
          if (name === "skills") {
            return {
              from: { kind: "folder", path },
              candidates: [
                {
                  key: "release-notes",
                  name: "release-notes",
                  description: "Write release notes",
                  inLibrary: skills.some(
                    (item) => item.name === "release-notes",
                  ),
                },
              ],
            };
          }
          return {
            from: { kind: "folder", path },
            candidates: [
              {
                key: "",
                name,
                description: "",
                inLibrary: skills.some((item) => item.name === name),
              },
            ],
          };
        }
        case "install": {
          const from = input.from as {
            kind: string;
            path?: string;
            url?: string;
            ref?: string | null;
          };
          const made: SkillView[] = [];
          const missed: { key: string; why: string }[] = [];
          for (const key of (input.keys as string[]) ?? []) {
            const source: SkillSource =
              from.kind === "folder"
                ? {
                    kind: "folder",
                    path:
                      key === "" ? (from.path ?? "") : `${from.path}/${key}`,
                  }
                : {
                    kind: "git",
                    url: from.url ?? "",
                    ref: from.ref ?? null,
                    subPath: key === "" ? null : key,
                  };
            const name =
              (source.kind === "folder"
                ? source.path.split("/").pop()
                : (key.split("/").pop() ?? "") ||
                  source.url
                    .replace(/\.git$/u, "")
                    .split("/")
                    .pop()) || "skill";
            if (skills.some((item) => item.name === name)) {
              missed.push({
                key,
                why: `a skill named ${name} is already in the library`,
              });
              continue;
            }
            const newSkill = skill(`s-${name}`, name, "", source);
            skills = [...skills, newSkill];
            made.push(newSkill);
          }
          draw();
          return { skills: made, failed: missed };
        }
        case "create": {
          const name = String(input.name ?? "");
          if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(name)) {
            refuse("nameUnusable", "that name cannot be a folder's name");
          }
          if (skills.some((item) => item.name === name)) {
            refuse(
              "nameTaken",
              `a skill named ${name} is already in the library`,
              { name },
            );
          }
          const made = skill(
            `s-${name}`,
            name,
            String(input.description ?? ""),
            {
              kind: "folder",
              path: "",
            },
          );
          skills = [...skills, made];
          draw();
          return { skill: made };
        }
        case "files":
          one();
          return {
            files:
              id === "s-notes"
                ? [
                    { path: "SKILL.md", size: 120 },
                    { path: "reference/notes.md", size: 24 },
                  ]
                : [{ path: "SKILL.md", size: 90 }],
          };
        case "readFile": {
          one();
          const path = String(input.path ?? "");
          if (id !== "s-notes" || path !== "reference/notes.md") {
            refuse("notAFile", `${path} is not a file of the skill`, {
              path,
            });
          }
          return { path, text: "# Notes\n\n- one\n" };
        }
        case "checkUpdates": {
          for (const item of skills) {
            if (item.source.kind === "git" && item.update === null)
              skills = skills.map((it) =>
                it.id === item.id
                  ? { ...it, update: checkResult(variant) }
                  : it,
              );
          }
          draw();
          return { skills };
        }
        case "updateAll": {
          const missed: { id: string; why: string }[] = [];
          const replaceEdited = input.replaceEdited === true;
          for (const item of skills) {
            if (item.update?.state !== "available") {
              continue;
            }
            if (item.edited && !replaceEdited) {
              missed.push({
                id: item.id,
                why: "it was changed in the library since it was fetched",
              });
              continue;
            }
            skills = skills.map((it) =>
              it.id === item.id
                ? {
                    ...it,
                    edited: false,
                    update: { state: "current", note: null },
                  }
                : it,
            );
          }
          draw();
          return { skills, failed: missed };
        }
        case "market": {
          const words = String(input.query ?? "").trim();
          if (words === "broken") {
            return {
              skills: [],
              error: "skills.sh could not be reached",
            };
          }
          const listed: SkillMarketView[] = [
            {
              id: "anthropics/skills/pdf",
              name: "pdf",
              by: "anthropics/skills",
              installs: 251_956,
              have: skills.some((item) => item.name === "pdf") ? "pdf" : null,
              featured: true,
            },
            {
              id: "vercel-labs/agent-browser/agent-browser",
              name: "agent-browser",
              by: "vercel-labs/agent-browser",
              installs: 2_061_707,
              have: null,
              featured: true,
            },
          ];
          return {
            skills:
              words === ""
                ? listed
                : listed.filter((it) => it.name.includes(words)),
            error: null,
          };
        }
      }
      return {};
    }
    host.call = scriptedCall(replyToHost);
    const layout = (): Layout =>
      windowSize().width < 600
        ? "phone"
        : windowSize().width < 1200
          ? "tablet"
          : "desktop";
    const c = () => palette(colorScheme(), paletteId());
    const noop = () => {};
    // The whole workspace fills the screen, with what is written out under it; the pane alone
    // stands under it, as it is a page's own.
    return (
      <Palette.Provider value={c}>
        <Fonts.Provider value={fonts}>
          <Screen.Provider value={layout}>
            <Host.Provider value={host}>
              <If
                when={variant === "workspace" || multiple}
                else={
                  <View style={{ flex: 1 }}>
                    <FeatureLine />
                    <Text>{calls().join("\n")}</Text>
                    <View style={{ flex: 1 }}>
                      <SkillSettings layout={layout()} onBack={noop} />
                    </View>
                  </View>
                }
              >
                <View style={{ flex: 1 }}>
                  <Workspace
                    layout={layout()}
                    theme="light"
                    onTheme={noop}
                    paletteId={paletteId()}
                    onPalette={noop}
                    chatWidth="wide"
                    onChatWidth={noop}
                    chatRail={false}
                    onChatRail={noop}
                    onFonts={noop}
                  />
                </View>
                <FeatureLine />
                <Text>{calls().join("\n")}</Text>
              </If>
              <NotificationHost />
            </Host.Provider>
          </Screen.Provider>
        </Fonts.Provider>
      </Palette.Provider>
    );
  }
  mount(() => <Fixture />);
});

/** What `useFeatures` makes of this host, as a line a test holds on to. */
function FeatureLine() {
  const features = useFeatures();
  return <Text>{`Features: skills ${features.skills() ? "on" : "off"}`}</Text>;
}
