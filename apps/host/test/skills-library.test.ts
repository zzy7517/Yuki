/**
 * The host's library of skills: a skill added from a folder and what it is called, where it is
 * placed for the agents it is ticked for, what is never touched, the copy made where no link can
 * be, taking one away, changing one here, and what the page is told after each of those.
 */
import { expectPresent } from "../../../test/expect-present";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FolderHashes } from "@yuki/machine-library/skills/files";
import { identityOf } from "@yuki/machine-library/skills/frontmatter";
import {
  ensurePlaced,
  sameFolder,
  SKILL_ROOTS,
} from "@yuki/machine-library/skills/place";
import { compareKey } from "@yuki/reposcan";
import { until } from "./client";
import {
  agent,
  file,
  folder,
  type PlacementOnWire,
  project,
  refused,
  skillFolder,
  tick,
  world,
  type World,
  type WorldOptions,
} from "./skills-harness";

/** A skill as a test reads it. */
interface Skill {
  id: string;
  name: string;
  description: string;
  agents: string[];
  placements: PlacementOnWire[];
  [more: string]: unknown;
}

/** Run a test on a world of its own, and take the world away after it. */
async function on(
  run: (w: World) => Promise<void>,
  options: WorldOptions = {},
): Promise<void> {
  const w = await world(options);
  try {
    await run(w);
  } finally {
    await w.close();
  }
}

/** A `symlink` that cannot make one, as an account without the right answers on Windows. */
const noLinks = async (): Promise<void> => {
  throw Object.assign(new Error("EPERM: operation not permitted, symlink"), {
    code: "EPERM",
  });
};

/** Add a skill from a folder of the test's own: the folder is `<name>`, its front matter names it. */
async function add(
  w: World,
  name: string,
  files: Record<string, string> = {},
): Promise<Skill> {
  const source = skillFolder(
    join(w.dir, "of-mine", name),
    { name, description: `does ${name}` },
    files,
  );
  return (
    await w.client().call<{ skill: Skill }>("add", {
      source: "folder",
      path: source,
    })
  ).skill;
}

/** Add a skill from a folder whose `SKILL.md` is written by the test, whole. */
async function addRaw(w: World, name: string, text: string): Promise<Skill> {
  return (
    await w.client().call<{ skill: Skill }>("add", {
      source: "folder",
      path: skillFolder(join(w.dir, "of-mine", name), text),
    })
  ).skill;
}

/** How one placement of a skill stands, by its key. */
const at = (skill: Skill, where: string): PlacementOnWire | undefined =>
  skill.placements.find((one) => one.where === where);

/** The skill as the library lists it now. */
const now = (w: World, skill: Skill): Skill =>
  w.list().find((one) => one.id === skill.id) as unknown as Skill;

/** What a view says of a placement that is there and is the library's. */
const linked = (directory: string, agents: string[] = []) => ({
  where: expect.any(String),
  scope: "user",
  runtime: expect.any(String),
  directory,
  agents,
  state: "linked",
  conflict: null,
  detail: null,
});

describe("a skill added from a folder", () => {
  it("is copied into the library whole, called by its front matter, and the original is left alone", async () =>
    on(async (w) => {
      const source = skillFolder(
        join(w.home, "mine", "my-skill"),
        { name: "my-skill", description: "Makes things." },
        { "scripts/run.sh": "echo hi\n", "reference/guide.md": "# guide\n" },
      );
      // A repository of the user's in it is not the skill's.
      file(join(source, ".git", "HEAD"), "ref: refs/heads/main\n");
      const asItWas = readFileSync(join(source, "SKILL.md"), "utf8");
      const client = w.client();
      const { skill } = await client.call<{ skill: Skill }>("add", {
        source: "folder",
        // `~` is the user's home, as a runtime reads one.
        path: "~/mine/my-skill",
      });
      expect(skill).toEqual({
        id: expect.any(String),
        name: "my-skill",
        description: "Makes things.",
        source: { kind: "folder", path: source },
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
      });
      const library = w.library(skill.id);
      expect(readdirSync(library).sort()).toEqual([
        "SKILL.md",
        "reference",
        "scripts",
      ]);
      expect(readFileSync(join(library, "scripts", "run.sh"), "utf8")).toBe(
        "echo hi\n",
      );
      // The original is the user's still, and is not the skill any more: what is written there
      // is not a change to the skill.
      expect(readFileSync(join(source, "SKILL.md"), "utf8")).toBe(asItWas);
      expect(existsSync(join(source, ".git", "HEAD"))).toBe(true);
      writeFileSync(join(source, "SKILL.md"), "changed where it was\n");
      expect(w.list()[0]).toMatchObject({ edited: false, missing: false });
      // `SKILL.md` is read from the library.
      expect(await client.call("read", { id: skill.id })).toEqual({
        text: asItWas,
      });
      // Nothing else was made under the data directory by the adding.
      expect(readdirSync(w.dataDir).sort()).toEqual(["skills"]);
    }));

  it("goes by its folder's name when its front matter names it in a writing a folder cannot keep, or does not name it", async () =>
    on(async (w) => {
      const named = await addRaw(
        w,
        "ctf-tools",
        "---\nname: CTF•密码学\ndescription: crypto things\n---\n# x\n",
      );
      expect(named).toMatchObject({
        name: "ctf-tools",
        description: "crypto things",
        frontmatter: "ok",
      });
      // No front matter at all: not a fault, and nothing of its own to say.
      const plain = await addRaw(w, "My Skill", "# just a file\n");
      expect(plain).toMatchObject({
        name: "My-Skill",
        description: "",
        frontmatter: "ok",
      });
      // What a folder's name cannot keep inside a name is a `-`, as long as no letter is lost.
      expect(
        (await addRaw(w, "dotted", "---\nname: v2.0 beta\n---\n")).name,
      ).toBe("v2-0-beta");
      expect(
        (await addRaw(w, "spaced", "---\nname: a  b_c-d!\n---\n")).name,
      ).toBe("a--b_c-d-");
    }));

  it("is added, and goes by its folder's name saying nothing of itself, when its front matter cannot be read", async () =>
    on(async (w) => {
      const skill = await addRaw(
        w,
        "unreadable",
        "---\nname: something-else\ndescription: not read\nmetadata: {author: someone}\n---\nbody\n",
      );
      expect(skill).toMatchObject({
        name: "unreadable",
        description: "",
        frontmatter: "unreadable",
        missing: false,
        edited: false,
      });
      expect(await w.client().call("read", { id: skill.id })).toHaveProperty(
        "text",
        expect.stringContaining("metadata"),
      );
    }));

  it("is refused, saying where the skills inside are, when the folder has no SKILL.md", async () =>
    on(async (w) => {
      const many = folder(join(w.dir, "many"));
      skillFolder(join(many, "one", "deep"), { name: "one" });
      skillFolder(join(many, "two"), { name: "two" });
      // The name is an exact one: `skill.md` is another file.
      file(join(many, "three", "skill.md"));
      const why = await refused(
        w.client().call("add", { source: "folder", path: many }),
      );
      expect(why.code).toBe("noSkill");
      expect(why.params).toEqual({ path: many, detail: expect.any(String) });
      expect(why.detail).toContain("one/deep");
      expect(why.detail).toContain("two");
      expect(why.detail).not.toContain("three");
      expect(w.list()).toEqual([]);
      // A file is not a folder, and neither is what is not there.
      const aFile = file(join(w.dir, "a-file"));
      expect(
        await refused(
          w.client().call("add", { source: "folder", path: aFile }),
        ),
      ).toMatchObject({
        code: "notAFolder",
        params: { path: aFile, detail: expect.any(String) },
      });
      const nowhere = join(w.dir, "nowhere");
      expect(
        await refused(
          w.client().call("add", { source: "folder", path: nowhere }),
        ),
      ).toMatchObject({
        code: "notAFolder",
        params: { path: nowhere, detail: expect.stringContaining("ENOENT") },
      });
    }));

  it("is refused when another skill goes by its name, in any case; a name that is only marks goes by its folder", async () =>
    on(async (w) => {
      await add(w, "docx");
      const again = await refused(
        w.client().call("add", {
          source: "folder",
          path: skillFolder(join(w.dir, "elsewhere", "docx"), { name: "docx" }),
        }),
      );
      expect(again.code).toBe("nameTaken");
      expect(again.params).toEqual({ name: "docx" });
      // `Docx` wants the same folder where names fold.
      expect(
        (
          await refused(
            w.client().call("add", {
              source: "folder",
              path: skillFolder(join(w.dir, "elsewhere", "Docx"), {
                name: "Docx",
              }),
            }),
          )
        ).code,
      ).toBe("nameTaken");
      // A name that would be only dashes once a folder's name is made of it is no name.
      const dot = await addRaw(w, "dot", "---\nname: .\n---\n");
      expect(dot.name).toBe("dot");
      const marks = await addRaw(w, "marks", "---\nname: !!!\n---\n");
      expect(marks.name).toBe("marks");
      expect(w.list().map((skill) => skill.name)).toEqual([
        "docx",
        "dot",
        "marks",
      ]);
    }));

  it("is refused as a name that cannot be had when neither the file nor the folder gives one", () => {
    // No folder on a disk is called nothing, so through a real folder this is not reached; the
    // rule is said here once, where it lives. (`.` and `..` are marks to a folder's name, and
    // so become a dash, as every character outside the name's own set does.)
    expect(identityOf("# no front matter\n", "")).toBeUndefined();
    expect(identityOf("---\nname: .\n---\n", "")).toBeUndefined();
    // A name the file gives is the skill's whatever its folder is called.
    expect(identityOf("---\nname: pdf\n---\n", "..")?.name).toBe("pdf");
  });

  it("is answered with the skill, and what is asked of one that is not there is refused as not found", async () =>
    on(async (w) => {
      const client = w.client();
      const reply = await client.raw("add", {
        source: "folder",
        path: skillFolder(join(w.dir, "of-mine", "one"), { name: "one" }),
      });
      expect(Object.keys(reply)).toEqual(["type", "requestId", "ok", "result"]);
      if (!reply.ok) {
        throw new Error("the adding was refused");
      }
      expect(Object.keys(reply.result as object)).toEqual(["skill"]);
      const id = "no-such-skill";
      for (const [action, args] of [
        ["remove", {}],
        ["read", {}],
        ["save", { text: "# x\n" }],
        ["setAgents", { agents: [] }],
        ["resolve", { where: "user:claude", choice: "keep" }],
        ["checkUpdate", {}],
        ["applyUpdate", {}],
        ["addToProject", { projectId: "p" }],
        ["removeFromProject", { projectId: "p" }],
      ] as const) {
        expect(
          (await refused(client.call(action, { id, ...args }))).code,
          action,
        ).toBe("notFound");
      }
      // A call whose words are not the contract's is an error, with no code to translate.
      const bad = await client.raw("add", { source: "dropbox", path: "/x" });
      expect(bad).toMatchObject({
        ok: false,
        error: expect.stringContaining("folder or git"),
      });
      expect("problem" in bad).toBe(false);
    }));
});

describe("where a skill is placed", () => {
  it("keeps link ownership stricter than repository display deduplication", () => {
    const composed = join("library", "café");
    const decomposed = composed.normalize("NFD");
    expect(compareKey(composed)).toBe(compareKey(decomposed));
    expect(sameFolder(composed, decomposed)).toBe(false);
    expect(sameFolder(composed, join("library", "nested", "..", "café"))).toBe(
      true,
    );
  });

  it("is linked, under its name, in the skills folder of each runtime a ticked agent runs on", async () =>
    on(async (w) => {
      w.agents.push(agent("ada", "claude"));
      const client = w.client();
      const skill = await add(w, "docx");
      const { skill: ticked } = await client.call<{ skill: Skill }>(
        "setAgents",
        {
          id: skill.id,
          agents: ["ada"],
        },
      );
      const link = join(w.root("claude"), "docx");
      expect(ticked.placements).toEqual([linked(link, ["ada"])]);
      expect(at(ticked, "user:claude")).toMatchObject({
        scope: "user",
        runtime: "claude",
        where: "user:claude",
      });
      // The link's text is the library's folder, and what is written through it is written there.
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(realpathSync(link)).toBe(realpathSync(w.library(skill.id)));
      writeFileSync(join(link, "notes.md"), "written by an agent\n");
      expect(readFileSync(join(w.library(skill.id), "notes.md"), "utf8")).toBe(
        "written by an agent\n",
      );
      expect(w.list()[0]).toMatchObject({ edited: true, agents: ["ada"] });
      // Only this runtime's folder was made.
      expect(readdirSync(w.home).sort()).toEqual([".claude"]);
    }));

  it("is one placement for the agents of one runtime, and one for each runtime", async () =>
    on(async (w) => {
      w.agents.push(
        agent("ada", "claude"),
        agent("bob", "claude"),
        agent("cy", "codex"),
      );
      const client = w.client();
      const skill = await add(w, "docx");
      const tick = (agents: string[]) =>
        client.call<{ skill: Skill }>("setAgents", { id: skill.id, agents });
      const both = (await tick(["bob", "cy", "ada"])).skill;
      expect(both.placements).toEqual([
        linked(join(w.root("claude"), "docx"), ["bob", "ada"]),
        linked(join(w.root("codex"), "docx"), ["cy"]),
      ]);
      // One of two unticked: it stays, as the other still reads it.
      expect(
        (await tick(["ada"])).skill.placements.map((one) => one.where),
      ).toEqual(["user:claude"]);
      expect(existsSync(join(w.root("codex"), "docx"))).toBe(false);
      expect(existsSync(join(w.root("claude"), "docx"))).toBe(true);
      // The last one unticked: it is taken away, and the runtime's folder stays.
      expect((await tick([])).skill.placements).toEqual([]);
      expect(existsSync(join(w.root("claude"), "docx"))).toBe(false);
      expect(existsSync(w.root("claude"))).toBe(true);
    }));

  it("is nowhere for an agent on another machine, or for a runtime with no skills folder; an agent that is not is dropped", async () =>
    on(async (w) => {
      w.agents.push(
        agent("ada", "claude"),
        agent("far", "claude", "some-ssh-host"),
        agent("acp", "some-acp-runtime"),
      );
      const client = w.client();
      const skill = await add(w, "docx");
      const tick = (agents: string[]) =>
        client.call<{ skill: Skill }>("setAgents", { id: skill.id, agents });
      const { skill: ticked } = await tick(["far", "acp", "nobody", "ada"]);
      // The agents there are stay on the list, wherever they are: one that comes back is placed again.
      expect(ticked.agents).toEqual(["far", "acp", "ada"]);
      expect(ticked.placements).toEqual([
        linked(join(w.root("claude"), "docx"), ["ada"]),
      ]);
      expect((await tick(["ada", "ada", "nobody"])).skill.agents).toEqual([
        "ada",
      ]);
    }));

  it("is looked for in the folders of every runtime the host knows, as its home and environment give them", async () => {
    await on(async (w) => {
      w.agents.push(agent("vi", "vibe"));
      const client = w.client();
      const skill = await add(w, "vibe-skill");
      await client.call("setAgents", { id: skill.id, agents: ["vi"] });
      expect(at(now(w, skill), "user:vibe")).toMatchObject({
        state: "linked",
        directory: join(w.home, ".vibe", "skills", "vibe-skill"),
      });
      expect(w.section("roots")).toEqual({
        machineId: "primary",
        sharedDirectory: join(w.home, ".agents", "skills"),
        runtimes: SKILL_ROOTS.map((root) => ({
          runtime: root.runtime,
          directory: w.root(root.runtime),
          readsShared: root.readsShared,
        })),
      });
    });
    await on(
      async (w) => {
        // A variable that is empty is one that is not set.
        const { runtimes } = w.section<{
          runtimes: {
            runtime: string;
            directory: string;
            readsShared: boolean;
          }[];
        }>("roots");
        expect(runtimes).toEqual(
          expect.arrayContaining([
            {
              runtime: "claude",
              directory: "/elsewhere/claude/skills",
              readsShared: false,
            },
            {
              runtime: "codex",
              directory: "/codex-home/skills",
              readsShared: true,
            },
            {
              runtime: "vibe",
              directory: join(w.home, ".vibe", "skills"),
              readsShared: true,
            },
            {
              runtime: "opencode",
              directory: "/xdg/opencode/skills",
              readsShared: true,
            },
          ]),
        );
      },
      {
        env: {
          CLAUDE_CONFIG_DIR: "/elsewhere/claude",
          CODEX_HOME: "/codex-home",
          VIBE_HOME: "",
          XDG_CONFIG_HOME: "/xdg",
        },
      },
    );
  });

  it("is a conflict, and never touched, where something of the name is that this host did not put there", async () =>
    on(async (w) => {
      w.agents.push(
        agent("ada", "claude"),
        agent("cy", "codex"),
        agent("pat", "pi"),
      );
      // A folder of the user's, a file, and a link of theirs pointing elsewhere.
      const theirs = file(
        join(folder(join(w.root("claude"), "docx")), "theirs.txt"),
        "mine\n",
      );
      const aFile = file(join(w.root("codex"), "docx"));
      const elsewhere = skillFolder(join(w.dir, "elsewhere", "docx"), {
        name: "docx",
      });
      symlinkSync(elsewhere, join(folder(w.root("pi")), "docx"), "dir");
      const client = w.client();
      const skill = await add(w, "docx");
      const tick = (agents: string[]) =>
        client.call<{ skill: Skill }>("setAgents", { id: skill.id, agents });
      const { skill: placed } = await tick(["ada", "cy", "pat"]);
      expect(placed.placements).toEqual([
        {
          where: "user:claude",
          scope: "user",
          runtime: "claude",
          directory: join(w.root("claude"), "docx"),
          agents: ["ada"],
          state: "conflict",
          conflict: "folder",
          detail: null,
        },
        {
          where: "user:codex",
          scope: "user",
          runtime: "codex",
          directory: aFile,
          agents: ["cy"],
          state: "conflict",
          conflict: "file",
          detail: null,
        },
        {
          where: "user:pi",
          scope: "user",
          runtime: "pi",
          directory: join(w.root("pi"), "docx"),
          agents: ["pat"],
          state: "conflict",
          conflict: "link",
          detail: null,
        },
      ]);
      expect(readFileSync(theirs, "utf8")).toBe("mine\n");
      expect(readFileSync(aFile, "utf8")).toBe("not a skill\n");
      expect(readlinkSync(join(w.root("pi"), "docx"))).toBe(elsewhere);
      expect(w.backups()).toEqual([]);

      // Keep: the user's folder stays, and the placement says so from now on.
      const settle = (where: string, choice: "keep" | "library") =>
        client
          .call<{ skill: Skill }>("resolve", { id: skill.id, where, choice })
          .then((answer) => answer.skill);
      expect(
        at(await settle("user:claude", "keep"), "user:claude"),
      ).toMatchObject({
        state: "kept",
        conflict: null,
      });
      expect(readFileSync(theirs, "utf8")).toBe("mine\n");
      // It survives a write that places everything again.
      await tick(["ada", "cy", "pat"]);
      expect(at(now(w, skill), "user:claude")).toMatchObject({ state: "kept" });

      // The library's: what stood there goes to the backups, with a note of where it came from,
      // and the link is there.
      expect(
        at(await settle("user:codex", "library"), "user:codex"),
      ).toMatchObject({
        state: "linked",
        conflict: null,
      });
      expect(realpathSync(aFile)).toBe(realpathSync(w.library(skill.id)));
      const backups = `${w.dataDir}/skill-backups/`;
      const [fileBackup] = w
        .backups()
        .filter((name) => name.endsWith("-codex-docx"));
      expect(readFileSync(`${backups}${fileBackup}/docx`, "utf8")).toBe(
        "not a skill\n",
      );
      expect(
        readFileSync(`${backups}${fileBackup}/FROM.txt`, "utf8"),
      ).toContain(aFile);

      // A link too: the link is moved as the link it is, never as what it points to.
      expect(at(await settle("user:pi", "library"), "user:pi")).toMatchObject({
        state: "linked",
      });
      const [linkBackup] = w
        .backups()
        .filter((name) => name.endsWith("-pi-docx"));
      const keptLink = `${backups}${linkBackup}/docx`;
      expect(lstatSync(keptLink).isSymbolicLink()).toBe(true);
      expect(readlinkSync(keptLink)).toBe(elsewhere);
      expect(existsSync(join(elsewhere, "SKILL.md"))).toBe(true);

      // A kept one can be changed to the library's after all: the folder goes whole, its note
      // beside it and not in it.
      expect(
        at(await settle("user:claude", "library"), "user:claude"),
      ).toMatchObject({
        state: "linked",
      });
      const [folderBackup] = w
        .backups()
        .filter((name) => name.endsWith("-claude-docx"));
      expect(
        readFileSync(`${backups}${folderBackup}/docx/theirs.txt`, "utf8"),
      ).toBe("mine\n");
      expect(
        readFileSync(`${backups}${folderBackup}/FROM.txt`, "utf8"),
      ).toContain(join(w.root("claude"), "docx"));
      expect(existsSync(`${backups}${folderBackup}/docx/FROM.txt`)).toBe(false);
      expect(w.backups()).toHaveLength(3);
      expect(
        await refused(
          client.call("resolve", {
            id: skill.id,
            where: "user:cursor",
            choice: "keep",
          }),
        ),
      ).toMatchObject({ code: "notFound" });
    }));

  it("is a marked copy where no link can be made, written again when the skill is saved, and kept when it is taken away", async () =>
    on(
      async (w) => {
        w.agents.push(agent("ada", "claude"));
        const client = w.client();
        const skill = await add(w, "docx");
        const { skill: placed } = await client.call<{ skill: Skill }>(
          "setAgents",
          {
            id: skill.id,
            agents: ["ada"],
          },
        );
        const copy = join(w.root("claude"), "docx");
        expect(at(placed, "user:claude")).toMatchObject({ state: "copied" });
        expect(lstatSync(copy).isSymbolicLink()).toBe(false);
        expect(
          JSON.parse(readFileSync(join(copy, ".yuki-skill.json"), "utf8")),
        ).toEqual({ id: skill.id });
        expect(existsSync(join(copy, "SKILL.md"))).toBe(true);
        // An agent writes in the copy: it is its own, and does not follow the library.
        file(join(copy, "by-the-agent.md"), "theirs\n");
        const saved = "# saved in the library\n";
        const { skill: after } = await client.call<{ skill: Skill }>("save", {
          id: skill.id,
          text: `---\nname: docx\ndescription: saved here\n---\n${saved}`,
        });
        expect(readFileSync(join(copy, "SKILL.md"), "utf8")).toContain(saved);
        expect(at(after, "user:claude")).toMatchObject({ state: "copied" });
        // What was there, the agent's writing included, went to the backups first.
        expect(w.backups()).toEqual([expect.stringMatching(/-claude-docx$/u)]);
        expect(
          readFileSync(
            join(
              w.dataDir,
              "skill-backups",
              expectPresent(w.backups()[0]),
              "by-the-agent.md",
            ),
            "utf8",
          ),
        ).toBe("theirs\n");
        // A folder without the marker is somebody's, even where this host's copy stood: it is
        // not taken away, and it is said to be in the way.
        rmSync(join(copy, ".yuki-skill.json"));
        expect(at(now(w, skill), "user:claude")).toMatchObject({
          state: "conflict",
          conflict: "folder",
        });
        await client.call("setAgents", { id: skill.id, agents: [] });
        expect(existsSync(join(copy, "SKILL.md"))).toBe(true);
      },
      { symlink: noLinks },
    ));

  it("is taken away to the backups, as a copy, when the last agent is unticked", async () =>
    on(
      async (w) => {
        w.agents.push(agent("ada", "claude"));
        const client = w.client();
        const skill = await add(w, "docx");
        await client.call("setAgents", { id: skill.id, agents: ["ada"] });
        await client.call("setAgents", { id: skill.id, agents: [] });
        expect(existsSync(join(w.root("claude"), "docx"))).toBe(false);
        expect(w.backups()).toEqual([expect.stringMatching(/-claude-docx$/u)]);
        expect(
          existsSync(
            join(
              w.dataDir,
              "skill-backups",
              expectPresent(w.backups()[0]),
              "SKILL.md",
            ),
          ),
        ).toBe(true);
      },
      { symlink: noLinks },
    ));

  it.each(["file", "folder"])(
    "preserves a user %s created while the link is being attempted",
    async (kind) =>
      on(async (w) => {
        const library = skillFolder(join(w.dir, "source"), { name: "one" });
        const target = join(w.dir, "placed");
        const userFile = kind === "file" ? target : join(target, "SKILL.md");
        const result = await ensurePlaced({
          id: "one",
          library,
          target,
          windows: false,
          symlink: async () => {
            file(userFile, "created by the user");
            await noLinks();
          },
        });
        expect.soft(result).toEqual({ state: "conflict", conflict: kind });
        expect(readFileSync(userFile, "utf8")).toBe("created by the user");
        expect(existsSync(join(target, ".yuki-skill.json"))).toBe(false);
      }),
  );

  it("keeps the previous skill copy when its backup fails", async () =>
    on(async (w) => {
      const library = skillFolder(join(w.dir, "source"), { name: "one" });
      const target = join(w.dir, "placed");
      const input = { id: "one", library, target, symlink: noLinks };
      expect(await ensurePlaced(input)).toEqual({ state: "copied" });
      file(join(target, "SKILL.md"), "user edits");
      const result = await ensurePlaced({
        ...input,
        rewrite: true,
        aside: () => Promise.reject(new Error("backup unavailable")),
      });
      expect
        .soft(result)
        .toEqual({ state: "error", detail: "backup unavailable" });
      expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe("user edits");
    }));

  it("is made as a junction where Windows refuses a link, which is a right not every account has", async () =>
    on(async (w) => {
      const library = skillFolder(join(w.dir, "library-of-one"), {
        name: "one",
      });
      const target = join(w.dir, "placed");
      const asked: string[] = [];
      const standing = await ensurePlaced({
        id: "one",
        library,
        target,
        windows: true,
        symlink: async (to, at, type) => {
          asked.push(type);
          if (type === "dir") {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          }
          // On POSIX a junction is a link; what is tried is that it is.
          await symlinkSync(to, at, "dir");
        },
      });
      expect(asked).toEqual(["dir", "junction"]);
      expect(standing).toEqual({ state: "linked" });
      // Where it is not Windows, the refusal is the end of it: a copy is placed.
      const copy = await ensurePlaced({
        id: "one",
        library,
        target: join(w.dir, "copied"),
        symlink: async () => {
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        },
      });
      expect(copy).toEqual({ state: "copied" });
    }));
});

describe("a skill changed in the library", () => {
  it("is edited once its file is written, and is called what the file calls it when that changed", async () =>
    on(async (w) => {
      w.agents.push(agent("ada", "claude"));
      const client = w.client();
      const skill = await add(w, "docx");
      await client.call("setAgents", { id: skill.id, agents: ["ada"] });
      const text = "---\nname: pdf\ndescription: now for PDFs\n---\n# pdf\n";
      const { skill: saved } = await client.call<{ skill: Skill }>("save", {
        id: skill.id,
        text,
      });
      expect(saved).toMatchObject({
        name: "pdf",
        description: "now for PDFs",
        edited: true,
      });
      expect(await client.call("read", { id: skill.id })).toEqual({ text });
      // Under the old name nothing is wanted any more; under the new one the same agents are.
      expect(existsSync(join(w.root("claude"), "docx"))).toBe(false);
      expect(saved.placements).toEqual([
        linked(join(w.root("claude"), "pdf"), ["ada"]),
      ]);
      // A file that says nothing of the skill leaves it called as it was, saying nothing.
      const { skill: nameless } = await client.call<{ skill: Skill }>("save", {
        id: skill.id,
        text: "# no front matter\n",
      });
      expect(nameless).toMatchObject({
        name: "pdf",
        description: "",
        edited: true,
      });
    }));

  it("keeps its file as it was when the name it would take is another skill's", async () =>
    on(async (w) => {
      const client = w.client();
      await add(w, "pdf");
      const docx = await add(w, "docx");
      const before = await client.call("read", { id: docx.id });
      expect(
        await refused(
          client.call("save", {
            id: docx.id,
            text: "---\nname: pdf\n---\n# x\n",
          }),
        ),
      ).toMatchObject({ code: "nameTaken", params: { name: "pdf" } });
      expect(await client.call("read", { id: docx.id })).toEqual(before);
      expect(now(w, docx)).toMatchObject({ name: "docx", edited: false });
    }));

  it("whose folder is gone is said to be, everywhere it is wanted, and cannot be read or saved", async () =>
    on(async (w) => {
      w.agents.push(agent("ada", "claude"));
      const client = w.client();
      const skill = await add(w, "docx");
      await client.call("setAgents", { id: skill.id, agents: ["ada"] });
      rmSync(w.library(skill.id), { recursive: true });
      expect(now(w, skill)).toMatchObject({
        missing: true,
        edited: false,
        placements: [
          {
            where: "user:claude",
            state: "error",
            conflict: null,
            detail: expect.stringContaining("gone"),
          },
        ],
      });
      expect((await refused(client.call("read", { id: skill.id }))).code).toBe(
        "missing",
      );
      expect(
        (await refused(client.call("save", { id: skill.id, text: "# x\n" })))
          .code,
      ).toBe("missing");
      // It can still be taken out of the library, link and all.
      expect(await client.call("remove", { id: skill.id })).toEqual({
        id: skill.id,
      });
      expect(w.list()).toEqual([]);
      expect(existsSync(join(w.root("claude"), "docx"))).toBe(false);
    }));
});

describe("a skill removed", () => {
  it("is taken away from every runtime and every project it was placed in, and what is not this host's is left", async () =>
    on(async (w) => {
      w.agents.push(agent("ada", "claude"), agent("cy", "codex"));
      const site = folder(join(w.dir, "site"));
      w.projects.push(project("site", site));
      const client = w.client();
      const skill = await add(w, "docx");
      await client.call("setAgents", { id: skill.id, agents: ["ada", "cy"] });
      await client.call("addToProject", { projectId: "site", id: skill.id });
      // Something of the user's of the same name, where the skill is not placed.
      const theirs = file(join(w.root("pi"), "docx"), "theirs\n");
      expect(await client.call("remove", { id: skill.id })).toEqual({
        id: skill.id,
      });
      expect(w.list()).toEqual([]);
      for (const path of [
        join(w.root("claude"), "docx"),
        join(w.root("codex"), "docx"),
        join(site, ".claude", "skills", "docx"),
        join(site, ".agents", "skills", "docx"),
        w.library(skill.id),
      ]) {
        expect(existsSync(path), path).toBe(false);
      }
      expect(readFileSync(theirs, "utf8")).toBe("theirs\n");
      expect((await refused(client.call("read", { id: skill.id }))).code).toBe(
        "notFound",
      );
      // A project it was given to is no longer given one.
      expect(w.section("projects")).toEqual({});
    }));

  it("keeps the newest thirty backups, and only those named as this host names one", async () => {
    let clock = 1_700_000_000_000;
    const w = await world({ now: () => clock, symlink: noLinks });
    try {
      w.agents.push(agent("ada", "claude"));
      const client = w.client();
      for (let count = 0; count < 32; count += 1) {
        const skill = (
          await client.call<{ skill: Skill }>("add", {
            source: "folder",
            path: skillFolder(join(w.dir, `of-mine/number-${count}`), {
              name: `number-${count}`,
            }),
          })
        ).skill;
        await client.call("setAgents", { id: skill.id, agents: ["ada"] });
        clock += 1000;
        await client.call("setAgents", { id: skill.id, agents: [] });
      }
      // What is not this host's is not counted, and not taken.
      folder(join(w.dataDir, "skill-backups", "notes"));
      const backups = w.backups();
      expect(backups).toHaveLength(31);
      expect(backups.at(-1)).toBe("notes");
      const ours = backups.filter((name) => name !== "notes");
      expect(ours).toHaveLength(30);
      expect(ours.at(-1)).toMatch(/-claude-number-31$/u);
      // The two oldest went.
      expect(ours[0]).toMatch(/-claude-number-2$/u);
      expect(ours.some((name) => /-claude-number-[01]$/u.test(name))).toBe(
        false,
      );
    } finally {
      await w.close();
    }
  });
});

describe("what the library shows", () => {
  it("is in the hello a client gets, sorted by name, with who can be given a skill and which projects have them", async () =>
    on(async (w) => {
      w.agents.push(agent("ada", "claude"));
      const site = folder(join(w.dir, "site"));
      w.projects.push(
        project("site", site),
        project("empty", folder(join(w.dir, "empty"))),
      );
      const client = w.client();
      const zebra = await add(w, "zebra");
      await add(w, "apple");
      await client.call("setAgents", { id: zebra.id, agents: ["ada"] });
      await client.call("addToProject", { projectId: "site", id: zebra.id });
      const again = w.client();
      expect(
        Object.keys(expectPresent(again.hello.state.skills).sections),
      ).toEqual(["list", "roots", "projects"]);
      expect(expectPresent(again.hello.state.skills).sections.list).toEqual(
        w.section("list"),
      );
      expect(w.list().map((skill) => skill.name)).toEqual(["apple", "zebra"]);
      expect(w.list()[1]).toMatchObject({
        agents: ["ada"],
        projects: ["site"],
      });
      expect(w.section("projects")).toEqual({
        site: [
          {
            skillId: zebra.id,
            placements: [
              {
                where: "project:site:.claude/skills",
                scope: "project",
                runtime: "claude",
                directory: join(site, ".claude", "skills", "zebra"),
                agents: [],
                state: "linked",
                conflict: null,
                detail: null,
              },
              {
                where: "project:site:.agents/skills",
                scope: "project",
                runtime: null,
                directory: join(site, ".agents", "skills", "zebra"),
                agents: [],
                state: "linked",
                conflict: null,
                detail: null,
              },
            ],
          },
        ],
      });
      expect(
        again.hello.ops
          .map((op) => op.name)
          .filter((name) => name.startsWith("skills.")),
      ).toEqual([
        "skills.add",
        "skills.addToProject",
        "skills.applyUpdate",
        "skills.checkUpdate",
        // And the rest of the library: finding, bringing in, and every repository at once.
        "skills.checkUpdates",
        "skills.create",
        "skills.files",
        "skills.install",
        "skills.market",
        "skills.probe",
        "skills.read",
        "skills.readFile",
        "skills.remove",
        "skills.removeFromProject",
        "skills.resolve",
        "skills.save",
        "skills.setAgents",
        "skills.updateAll",
      ]);
    }));

  it("is pushed to a page that follows the library when someone does something", async () =>
    on(async (w) => {
      const client = w.client();
      await client.subscribe();
      expect(client.pushed()).toMatchObject({
        type: "state",
        target: "skills",
      });
      client.frames();
      await add(w, "one");
      await until(
        () => client.pushed()?.target === "skills",
        "skills state push after add",
      );
      expect(client.pushed()).toMatchObject({
        type: "state",
        target: "skills",
      });
    }));

  it("heals a link the user took away: said as not there while it is, made again in the background, and pushed when it is back", async () =>
    on(async (w) => {
      w.agents.push(agent("ada", "claude"));
      const client = w.client();
      const skill = await add(w, "docx");
      await client.call("setAgents", { id: skill.id, agents: ["ada"] });
      await client.subscribe();
      client.frames();
      /** How the last state pushed to this page has the skill's placement. */
      const shown = (): PlacementOnWire | undefined => {
        const frame = client.pushed();
        const sections = frame?.snapshot?.sections ?? frame?.patch?.sections;
        return (sections?.list as Skill[] | undefined)?.find(
          (one) => one.id === skill.id,
        )?.placements[0];
      };
      // The link is taken away by hand, and then the library is pushed as it stands (another
      // skill is added, by this same client: a client that connects is shown the library too,
      // and that alone would ask for the skill to be looked at). The page is told nothing is
      // placed there.
      rmSync(join(w.root("claude"), "docx"));
      await client.call("add", {
        source: "folder",
        path: skillFolder(join(w.dir, "of-mine", "other"), { name: "other" }),
      });
      expect(shown()).toMatchObject({
        state: "error",
        detail: "nothing is placed there",
      });
      // A moment later it is back, and the page is told.
      await until(
        () =>
          at(now(w, skill), "user:claude")?.state === "linked" &&
          shown()?.state === "linked",
        "healed skill placement to be linked and pushed",
      );
      expect(at(now(w, skill), "user:claude")).toMatchObject({
        state: "linked",
      });
      expect(realpathSync(join(w.root("claude"), "docx"))).toBe(
        realpathSync(w.library(skill.id)),
      );
      expect(shown()).toMatchObject({ state: "linked" });
      // Once it is back nothing more is asked for.
      client.frames();
      now(w, skill);
      await tick();
      expect(client.pushed()).toBeUndefined();
    }));

  it("says error, with the system's words, where the host tried and could not, and does not try for ever", async () =>
    on(async (w) => {
      w.agents.push(agent("ada", "claude"));
      // Where the runtime's folder would be made stands a file.
      file(join(w.home, ".claude"));
      const client = w.client();
      const skill = await add(w, "docx");
      const { skill: placed } = await client.call<{ skill: Skill }>(
        "setAgents",
        {
          id: skill.id,
          agents: ["ada"],
        },
      );
      expect(at(placed, "user:claude")).toMatchObject({
        state: "error",
        detail: expect.stringMatching(/ENOTDIR|not a directory/u),
      });
      await tick();
      await tick();
      expect(at(now(w, skill), "user:claude")).toMatchObject({
        state: "error",
      });
      expect(
        w.warned.filter((line) => line.includes("could not place docx")),
      ).toHaveLength(1);
    }));

  it("is not read from its files again while none of their paths, sizes and times moved", async () =>
    on(async (w) => {
      const hashes = new FolderHashes();
      const library = skillFolder(join(w.dir, "hashed"), { name: "hashed" });
      const first = hashes.of(library);
      expect(hashes.of(library)).toBe(first);
      // The same size, another time, another content: it is read again.
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
      const skill = join(library, "SKILL.md");
      writeFileSync(skill, readFileSync(skill, "utf8").replace("How", "how"));
      expect(hashes.of(library)).not.toBe(first);
      // What is around a skill's files, not in them, is not an edit.
      const second = hashes.of(library);
      file(join(library, "node_modules", "left-out", "x.js"));
      writeFileSync(join(library, "package-lock.json"), "{}");
      expect(hashes.of(library)).toBe(second);
    }));
});

describe("the library after a restart", () => {
  it("makes a link again that was taken away, and says a folder the user put in its place is in the way", async () =>
    on(async (w) => {
      w.agents.push(agent("ada", "claude"), agent("cy", "codex"));
      const client = w.client();
      const skill = await add(w, "docx");
      await client.call("setAgents", { id: skill.id, agents: ["ada", "cy"] });
      // The user deleted one link, and swapped their own folder in where the other was.
      rmSync(join(w.root("codex"), "docx"));
      rmSync(join(w.root("claude"), "docx"));
      const theirs = file(
        join(folder(join(w.root("claude"), "docx")), "theirs.txt"),
        "mine\n",
      );
      await w.restart();
      await w.skills.reconcileAll();
      const after = now(w, skill);
      expect(at(after, "user:codex")).toMatchObject({ state: "linked" });
      expect(at(after, "user:claude")).toMatchObject({
        state: "conflict",
        conflict: "folder",
      });
      expect(readFileSync(theirs, "utf8")).toBe("mine\n");
    }));

  it("looks again at what is placed for an agent whose runtime or machine changed, or that is gone", async () =>
    on(async (w) => {
      const ada = agent("ada", "claude");
      w.agents.push(ada);
      const client = w.client();
      const skill = await add(w, "docx");
      await client.call("setAgents", { id: skill.id, agents: ["ada"] });
      // Its runtime changed: the skill is now placed where that runtime reads.
      ada.runtime = "codex";
      w.skills.agentChanged("ada");
      await until(
        () =>
          at(now(w, skill), "user:codex")?.state === "linked" &&
          !existsSync(join(w.root("claude"), "docx")),
        "skill to move from claude to codex",
      );
      expect(at(now(w, skill), "user:codex")).toMatchObject({
        state: "linked",
      });
      expect(existsSync(join(w.root("claude"), "docx"))).toBe(false);
      // It went to another machine: nothing is placed for it there from here.
      ada.machineId = "some-ssh-host";
      w.skills.agentChanged("ada");
      await until(
        () =>
          now(w, skill).placements.length === 0 &&
          !existsSync(join(w.root("codex"), "docx")),
        "skill placement to be removed when agent moves to another machine",
      );
      expect(now(w, skill).placements).toEqual([]);
      expect(existsSync(join(w.root("codex"), "docx"))).toBe(false);
      // Back, and placed again.
      ada.machineId = null;
      w.skills.agentChanged("ada");
      await until(
        () => at(now(w, skill), "user:codex")?.state === "linked",
        "skill to be placed again when agent returns",
      );
      expect(at(now(w, skill), "user:codex")).toMatchObject({
        state: "linked",
      });
      // Deleted: it is not ticked any more, and what was placed for it goes.
      w.agents.splice(w.agents.indexOf(ada), 1);
      w.skills.agentChanged("ada");
      await until(
        () =>
          now(w, skill).agents.length === 0 &&
          now(w, skill).placements.length === 0 &&
          !existsSync(join(w.root("codex"), "docx")),
        "skill to untick and clean up after agent deletion",
      );
      expect(now(w, skill)).toMatchObject({ agents: [], placements: [] });
      expect(existsSync(join(w.root("codex"), "docx"))).toBe(false);
      expect(w.backups()).toEqual([]);
    }));
});
