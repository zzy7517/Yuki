/**
 * The library's other calls: looking for skills in a folder of this computer's or in a
 * repository, and bringing in those chosen; the skills the agents already have of their own,
 * found and taken over; making a new one; a skill's other files; every repository at once; and
 * what skills.sh lists.
 */
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stampOf } from "../src/skills/backups";
import {
  agent,
  file,
  folder,
  git,
  local,
  refused,
  repository,
  skillFolder,
  tick,
  world,
  type World,
  type WorldOptions,
} from "./skills-harness";

interface Skill {
  id: string;
  name: string;
  description: string;
  source: Record<string, unknown>;
  agents: string[];
  update: { state: string; note: string | null } | null;
  [more: string]: unknown;
}

interface Candidate {
  key: string;
  name: string;
  description: string;
  inLibrary: boolean;
}

interface Probe {
  from: Record<string, unknown>;
  candidates: Candidate[];
}

interface Found {
  key: string;
  name: string;
  description: string;
  in: { where: string; path: string }[];
  has: string[];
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

/** Add a skill from a folder of the test's own. */
async function add(w: World, name: string): Promise<Skill> {
  return (
    await w.client().call<{ skill: Skill }>("add", {
      source: "folder",
      path: skillFolder(join(w.dir, "of-mine", name), {
        name,
        description: `does ${name}`,
      }),
    })
  ).skill;
}

/** Add a skill from a git address. */
async function addGit(
  w: World,
  args: { url: string; ref?: string; subPath?: string },
): Promise<Skill> {
  return (
    await w.client().call<{ skill: Skill }>("add", { source: "git", ...args })
  ).skill;
}

/** The skill as the library lists it now. */
const now = (w: World, skill: Skill): Skill =>
  w.list().find((one) => one.id === skill.id) as unknown as Skill;

/** Change the skill's description in a repository and commit it. */
function redescribe(repo: string, description: string, subPath = ""): void {
  const path = join(repo, subPath, "SKILL.md");
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace(
      /^description: .*$/m,
      `description: ${description}`,
    ),
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "--quiet", "-m", `description: ${description}`]);
}

describe("looking for skills", () => {
  it("lists every skill in a folder of this computer's, to a depth; those chosen are brought in, and one whose name is taken is said", async () =>
    on(async (w) => {
      const pack = join(w.dir, "pack");
      skillFolder(join(pack, "alpha"), { name: "alpha", description: "first" });
      skillFolder(join(pack, "nested", "beta"), {
        name: "beta",
        description: "second",
      });
      // Deeper than a look goes.
      skillFolder(join(pack, "a", "b", "c", "gamma"), { name: "gamma" });
      // What is not anybody's to read as a skill.
      skillFolder(join(pack, ".hidden", "delta"), { name: "delta" });
      skillFolder(join(pack, "node_modules", "x", "eps"), { name: "eps" });
      file(join(pack, "README.md"));
      folder(join(pack, "empty"));
      // The library already goes by one of the names.
      await add(w, "alpha");
      const client = w.client();
      const probe = await client.call<Probe>("probe", { where: pack });
      expect(probe).toEqual({
        from: { kind: "folder", path: pack },
        candidates: [
          {
            key: "alpha",
            name: "alpha",
            description: "first",
            inLibrary: true,
          },
          {
            key: "nested/beta",
            name: "beta",
            description: "second",
            inLibrary: false,
          },
        ],
      });
      const got = await client.call<{
        skills: Skill[];
        failed: { key: string; why: string }[];
      }>("install", { from: probe.from, keys: ["alpha", "nested/beta"] });
      expect(got.skills.map((skill) => skill.name)).toEqual(["beta"]);
      expect(got.failed).toEqual([
        { key: "alpha", why: "a skill named alpha is already in the library" },
      ]);
      expect(w.list().map((skill) => skill.name)).toEqual(["alpha", "beta"]);
      expect(now(w, got.skills[0] as Skill).source).toEqual({
        kind: "folder",
        path: join(pack, "nested", "beta"),
      });
    }));

  it("finds one skill where the folder pointed at is one; and says so where there is none", async () =>
    on(async (w) => {
      const one = skillFolder(join(w.dir, "one"), { name: "one" });
      const client = w.client();
      expect(await client.call<Probe>("probe", { where: one })).toEqual({
        from: { kind: "folder", path: one },
        candidates: [
          { key: "", name: "one", description: "", inLibrary: false },
        ],
      });
      const got = await client.call<{ skills: Skill[]; failed: unknown[] }>(
        "install",
        { from: { kind: "folder", path: one }, keys: [""] },
      );
      expect(got).toMatchObject({
        failed: [],
        skills: [{ name: "one", source: { kind: "folder", path: one } }],
      });
      // A folder with no skill in it, a file, nothing written, and a key out of it.
      expect(
        (
          await refused(
            client.call("probe", { where: folder(join(w.dir, "none")) }),
          )
        ).code,
      ).toBe("noSkill");
      expect(
        (
          await refused(
            client.call("probe", { where: file(join(w.dir, "a.txt")) }),
          )
        ).code,
      ).toBe("notAFolder");
      expect((await refused(client.call("probe", { where: "  " }))).code).toBe(
        "noSkill",
      );
      expect(
        (
          await refused(
            client.call("install", {
              from: { kind: "folder", path: one },
              keys: ["../one"],
            }),
          )
        ).code,
      ).toBe("badPath");
      expect(
        (
          await refused(
            client.call("install", {
              from: { kind: "folder", path: one },
              keys: [],
            }),
          )
        ).code,
      ).toBe("noSkill");
    }));

  it("lists every skill in a repository, and one chosen is fetched from it with where it came from; a page of one names one", async () =>
    on(async (w) => {
      const repo = folder(join(w.dir, "repo"));
      git(repo, ["init", "--quiet", "--initial-branch=main"]);
      skillFolder(join(repo, "skills", "one"), {
        name: "one",
        description: "the first",
      });
      skillFolder(join(repo, "skills", "nested", "two"), {
        name: "two",
        description: "the second",
      });
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "first"]);
      const client = w.client();
      const probe = await client.call<Probe>("probe", { where: local(repo) });
      expect(probe).toEqual({
        from: { kind: "git", url: local(repo), ref: null },
        candidates: [
          {
            key: "skills/nested/two",
            name: "two",
            description: "the second",
            inLibrary: false,
          },
          {
            key: "skills/one",
            name: "one",
            description: "the first",
            inLibrary: false,
          },
        ],
      });
      const got = await client.call<{ skills: Skill[]; failed: unknown[] }>(
        "install",
        { from: probe.from, keys: ["skills/one", "skills/nested/two"] },
      );
      expect(got.failed).toEqual([]);
      // In the order they were chosen.
      expect(got.skills.map((skill) => skill.source)).toEqual([
        { kind: "git", url: local(repo), ref: null, subPath: "skills/one" },
        {
          kind: "git",
          url: local(repo),
          ref: null,
          subPath: "skills/nested/two",
        },
      ]);
      // Nothing is left where the repository was fetched to.
      expect(readdirSync(join(w.dataDir, "skills-tmp"))).toEqual([]);
      // The page of one skill in it: that one, by the folder the page names.
      const page = await client.call<Probe>("probe", {
        where: `${local(repo)}/tree/main/skills/one`,
      });
      expect(page).toEqual({
        from: { kind: "git", url: local(repo), ref: "main" },
        candidates: [
          {
            key: "skills/one",
            name: "one",
            description: "the first",
            inLibrary: true,
          },
        ],
      });
      expect(
        (
          await refused(
            client.call("probe", { where: local(join(w.dir, "nowhere")) }),
          )
        ).code,
      ).toBe("gitFailed");
    }));
});

describe("the skills the agents already have", () => {
  it("are listed where they are, without this host's own; brought in, the library holds the skill, a link stands where it was, and the agents that read it are ticked", async () =>
    on(async (w) => {
      w.agents.push(
        agent("ada", "claude"),
        agent("bob", "codex"),
        agent("rex", "vibe"),
      );
      // Of their own: a folder in Claude's, a link to it in Codex's, and one in `~/.agents/skills`.
      const own = skillFolder(join(w.root("claude"), "pdf"), {
        name: "pdf",
        description: "read pdfs",
      });
      mkdirSync(w.root("codex"), { recursive: true });
      symlinkSync(own, join(w.root("codex"), "pdf"));
      skillFolder(join(w.home, ".agents", "skills", "deploy"), {
        name: "deploy",
        description: "ship it",
      });
      // This host's own: a skill of the library, placed for Ada. And something of its name
      // that is somebody else's, in Rex's folder: in the way of it, not a skill found.
      const notes = await add(w, "notes");
      await w.client().call("setAgents", { id: notes.id, agents: ["ada"] });
      await tick();
      skillFolder(join(w.root("vibe"), "notes"), { name: "notes" });
      const client = w.client();
      const found = await client.call<{ skills: Found[] }>("found");
      expect(found.skills).toEqual([
        {
          key: own,
          name: "pdf",
          description: "read pdfs",
          in: [
            { where: "claude", path: join(w.root("claude"), "pdf") },
            { where: "codex", path: join(w.root("codex"), "pdf") },
          ],
          // Ada reads Claude's folder and Bob Codex's; Rex's is elsewhere.
          has: ["ada", "bob"],
        },
        {
          key: join(w.home, ".agents", "skills", "deploy"),
          name: "deploy",
          description: "ship it",
          in: [
            {
              where: "agents",
              path: join(w.home, ".agents", "skills", "deploy"),
            },
          ],
          // No runtime's own folder: nobody is said to read it.
          has: [],
        },
      ]);
      const got = await client.call<{ skill: Skill }>("importSkill", {
        key: own,
      });
      expect(got.skill).toMatchObject({
        name: "pdf",
        description: "read pdfs",
        agents: ["ada", "bob"],
        source: { kind: "folder", path: own },
        placements: [
          { where: "user:claude", state: "linked", agents: ["ada"] },
          { where: "user:codex", state: "linked", agents: ["bob"] },
        ],
      });
      // Where it was, in each folder, a link to the library's copy stands now.
      for (const path of [
        join(w.root("claude"), "pdf"),
        join(w.root("codex"), "pdf"),
      ]) {
        expect(lstatSync(path).isSymbolicLink()).toBe(true);
        expect(realpathSync(path)).toBe(realpathSync(w.library(got.skill.id)));
      }
      // The folder of their own is kept as it was, under the originals, with a note of where it came from.
      expect(stampOf(Date.UTC(2026, 11, 20, 12, 34, 56, 789))).toBe(
        "20261220T123456789Z",
      );
      expect(w.origins()).toEqual([
        expect.stringMatching(/^\d{8}T\d{9}Z-claude-pdf$/),
      ]);
      const kept = join(w.dataDir, "skill-origins", w.origins()[0]!);
      expect(readFileSync(join(kept, "FROM.txt"), "utf8")).toContain(
        `pdf was at ${join(w.root("claude"), "pdf")}`,
      );
      expect(readFileSync(join(kept, "pdf", "SKILL.md"), "utf8")).toContain(
        "name: pdf",
      );
      // Rex's `notes` is not the library's, and is left where it is.
      expect(
        readFileSync(join(w.root("vibe"), "notes", "SKILL.md"), "utf8"),
      ).toContain("name: notes");
      // What is not in any of their folders now is refused by name.
      expect(
        (
          await refused(
            client.call("importSkill", { key: join(w.dir, "elsewhere") }),
          )
        ).code,
      ).toBe("notFound");
      // And it is no longer found: it is the library's now.
      expect(
        (await client.call<{ skills: Found[] }>("found")).skills.map(
          (one) => one.name,
        ),
      ).toEqual(["deploy"]);
    }));

  it("taken from `~/.agents/skills`, a link stands there for whatever reads that folder, and nobody is ticked", async () =>
    on(async (w) => {
      w.agents.push(agent("ada", "claude"));
      const at = skillFolder(join(w.home, ".agents", "skills", "lint"), {
        name: "lint",
      });
      const got = await w.client().call<{ skill: Skill }>("importSkill", {
        key: at,
      });
      expect(got.skill.agents).toEqual([]);
      expect(realpathSync(at)).toBe(realpathSync(w.library(got.skill.id)));
    }));

  it("says which agents already read each; brought in, those are always ticked, and the agents asked for with them", async () =>
    on(async (w) => {
      w.agents.push(
        agent("ada", "claude"),
        // Lin's Claude is on another computer: it does not read this one's folders.
        agent("lin", "claude", "m-lab"),
        agent("bob", "codex"),
        agent("rex", "vibe"),
      );
      const sheet = skillFolder(join(w.root("claude"), "sheet"), {
        name: "sheet",
        description: "spreadsheets",
      });
      const chart = skillFolder(join(w.root("claude"), "chart"), {
        name: "chart",
      });
      const client = w.client();
      const found = await client.call<{ skills: Found[] }>("found");
      expect(found.skills.find((one) => one.name === "sheet")?.has).toEqual([
        "ada",
      ]);
      // Rex is asked for: he is ticked, and Ada, who read it, stays ticked.
      const some = await client.call<{ skill: Skill }>("importSkill", {
        key: sheet,
        agents: ["rex", "lin"],
      });
      expect(some.skill.agents).toEqual(["ada", "rex", "lin"]);
      // Where it was, the link stands: Claude Code, which read it, goes on reading it.
      expect(realpathSync(sheet)).toBe(realpathSync(w.library(some.skill.id)));
      expect(w.origins()).toEqual([expect.stringMatching(/-claude-sheet$/)]);
      // Asked for nobody else: only Ada, who read it. Her link stands all the same.
      const none = await client.call<{ skill: Skill }>("importSkill", {
        key: chart,
        agents: [],
      });
      expect(none.skill.agents).toEqual(["ada"]);
      expect(realpathSync(chart)).toBe(realpathSync(w.library(none.skill.id)));
    }));
});

describe("a new skill", () => {
  it("is made in the library with a `SKILL.md` that says its name and what it is for; a name that is not a folder's, or is taken, is refused", async () =>
    on(async (w) => {
      const client = w.client();
      const made = await client.call<{ skill: Skill }>("create", {
        name: " release-notes ",
        description: "Write release notes: from the commits",
      });
      expect(made.skill).toMatchObject({
        name: "release-notes",
        description: "Write release notes: from the commits",
        source: { kind: "folder", path: "" },
        edited: false,
        agents: [],
        frontmatter: "ok",
      });
      expect(
        readFileSync(join(w.library(made.skill.id), "SKILL.md"), "utf8"),
      ).toBe(
        [
          "---",
          "name: release-notes",
          'description: "Write release notes: from the commits"',
          "---",
          "",
          "# release-notes",
          "",
          "Write here what the skill does, step by step.",
          "",
        ].join("\n"),
      );
      expect(
        (await refused(client.call("create", { name: "release notes" }))).code,
      ).toBe("nameUnusable");
      expect(
        (await refused(client.call("create", { name: "release-notes" }))).code,
      ).toBe("nameTaken");
      expect(
        (await refused(client.call("create", { name: "../out" }))).code,
      ).toBe("nameUnusable");
      // Nothing was left beside the skills for the refused ones.
      expect(readdirSync(join(w.dataDir, "skills"))).toEqual([made.skill.id]);
    }));
});

describe("a skill's other files", () => {
  it("are listed, and one is read as text; never out of the folder, never through a link, never what is not text", async () =>
    on(async (w) => {
      const skill = await add(w, "kit");
      const inside = w.library(skill.id);
      mkdirSync(join(inside, "reference"));
      mkdirSync(join(inside, "scripts"));
      writeFileSync(join(inside, "reference", "notes.md"), "# Notes\n");
      writeFileSync(join(inside, "scripts", "run.sh"), "echo hi\n");
      writeFileSync(
        join(inside, "logo.png"),
        Buffer.from([0x89, 0x50, 0x00, 0x01]),
      );
      // A link inside the folder to a file outside it.
      symlinkSync(
        file(join(w.dir, "secret.txt"), "a secret\n"),
        join(inside, "secret.txt"),
      );
      const client = w.client();
      const { files } = await client.call<{
        files: { path: string; size: number }[];
      }>("files", { id: skill.id });
      expect([...files.map((one) => one.path)].sort()).toEqual([
        "SKILL.md",
        "logo.png",
        "reference/notes.md",
        "scripts/run.sh",
      ]);
      // A folder's own files are first.
      expect(
        files
          .slice(0, 2)
          .map((one) => one.path)
          .sort(),
      ).toEqual(["SKILL.md", "logo.png"]);
      expect(files.find((one) => one.path === "reference/notes.md")?.size).toBe(
        8,
      );
      expect(
        await client.call("readFile", {
          id: skill.id,
          path: "reference/notes.md",
        }),
      ).toEqual({ path: "reference/notes.md", text: "# Notes\n" });
      for (const [path, code] of [
        ["../yuki.sqlite", "badPath"],
        ["/etc/passwd", "badPath"],
        ["secret.txt", "notAFile"],
        ["logo.png", "notText"],
        ["nope.md", "notAFile"],
        ["reference", "notAFile"],
        ["", "badPath"],
      ] as const) {
        expect(
          (await refused(client.call("readFile", { id: skill.id, path }))).code,
          path,
        ).toBe(code);
      }
      expect(
        (await refused(client.call("files", { id: "no-such-skill" }))).code,
      ).toBe("notFound");
    }));
});

describe("every repository at once", () => {
  it("is looked at, and every skill that waits for an update is updated; one changed here waits unless told to let go of what was changed", async () =>
    on(async (w) => {
      const one = repository(join(w.dir, "one"), "one");
      const two = repository(join(w.dir, "two"), "two");
      const a = await addGit(w, { url: local(one) });
      const b = await addGit(w, { url: local(two) });
      // One from a folder has no repository to look at.
      await add(w, "aaa-local");
      // Changed here since it was fetched.
      const file = join(w.library(b.id), "SKILL.md");
      writeFileSync(file, `${readFileSync(file, "utf8")}Changed here.\n`);
      redescribe(one, "newer");
      redescribe(two, "newer");
      const client = w.client();
      const looked = await client.call<{ skills: Skill[] }>("checkUpdates");
      expect(
        looked.skills.map((skill) => [skill.name, skill.update?.state ?? null]),
      ).toEqual([
        ["aaa-local", null],
        ["one", "available"],
        ["two", "available"],
      ]);
      const got = await client.call<{
        skills: Skill[];
        failed: { id: string; why: string }[];
      }>("updateAll", {});
      expect(got.failed).toEqual([
        { id: b.id, why: expect.stringContaining("changed in the library") },
      ]);
      expect(now(w, a)).toMatchObject({
        description: "newer",
        update: { state: "current", note: null },
      });
      expect(now(w, b)).toMatchObject({
        description: "came from git",
        edited: true,
        update: { state: "available" },
      });
      // Told to let go of what was changed: it goes to the backups, and the update lands.
      const again = await client.call<{ skills: Skill[]; failed: unknown[] }>(
        "updateAll",
        { replaceEdited: true },
      );
      expect(again.failed).toEqual([]);
      expect(now(w, b)).toMatchObject({
        description: "newer",
        edited: false,
        update: { state: "current", note: null },
      });
      expect(w.backups()).toEqual([expect.stringMatching(/-library-two$/)]);
    }));

  it("is looked at for a skill that was never looked at before it is updated", async () =>
    on(async (w) => {
      const repo = repository(join(w.dir, "one"), "one");
      const a = await addGit(w, { url: local(repo) });
      redescribe(repo, "newer");
      expect(a.update).toBeNull();
      const got = await w
        .client()
        .call<{ skills: Skill[]; failed: unknown[] }>("updateAll", {});
      expect(got.failed).toEqual([]);
      expect(got.skills[0]).toMatchObject({
        name: "one",
        description: "newer",
        update: { state: "current", note: null },
      });
    }));
});

describe("what skills.sh lists", () => {
  /** skills.sh's front page, as far as its list of the most installed is in it. */
  const page = [
    '<script>self.__next_f.push([1,"3:T2bc,',
    '\\"initialSkills\\":[{\\"source\\":\\"acme/tools\\",\\"skillId\\":\\"pdf\\",\\"name\\":\\"pdf\\",\\"installs\\":123456,\\"weeklyInstalls\\":[1,2],\\"isOfficial\\":true},{\\"source\\":\\"acme/tools\\",\\"skillId\\":\\"docx\\",\\"name\\":\\"docx\\",\\"installs\\":900},{\\"source\\":7}]',
    '"]);</script>',
  ].join("");

  /** How many times skills.sh was asked, by what. */
  function answer(
    with_: { search?: unknown; page?: unknown; fail?: boolean } = {},
  ) {
    const asked: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      asked.push(url);
      if (with_.fail) return new Response("nope", { status: 500 });
      if (url.endsWith("/")) return new Response(page);
      return Response.json(with_.search ?? { skills: [] });
    };
    return { fetch, asked };
  }

  it("is the most installed before anything is searched, and what a search finds; each says whether the library has it, and an answer is asked for once", async () => {
    const { fetch, asked } = answer({
      search: {
        skills: [
          {
            id: "acme/tools/pdf",
            source: "acme/tools",
            skillId: "pdf",
            name: "pdf",
            installs: 251956,
          },
          { nothing: true },
          { source: "other/repo", skillId: "docx", name: "docx" },
        ],
      },
    });
    return on(
      async (w) => {
        await add(w, "docx");
        const client = w.client();
        const most = await client.call<{ skills: unknown[]; error: unknown }>(
          "market",
          {},
        );
        expect(most).toEqual({
          error: null,
          skills: [
            {
              id: "acme/tools/pdf",
              name: "pdf",
              by: "acme/tools",
              installs: 123456,
              have: null,
              featured: true,
            },
            {
              id: "acme/tools/docx",
              name: "docx",
              by: "acme/tools",
              installs: 900,
              have: "docx",
              featured: true,
            },
          ],
        });
        const found = await client.call<{ skills: unknown[]; error: unknown }>(
          "market",
          { query: " PDF " },
        );
        expect(found.skills).toEqual([
          {
            id: "acme/tools/pdf",
            name: "pdf",
            by: "acme/tools",
            installs: 251956,
            have: null,
            featured: false,
          },
          {
            id: "other/repo/docx",
            name: "docx",
            by: "other/repo",
            installs: null,
            have: "docx",
            featured: false,
          },
        ]);
        expect(found.error).toBeNull();
        // Asked again, and not answered from the network a second time.
        await client.call("market", {});
        await client.call("market", { query: "pdf" });
        expect(asked).toEqual([
          "https://www.skills.sh/",
          "https://www.skills.sh/api/search?q=pdf&limit=30",
        ]);
      },
      { fetch, marketBase: "https://www.skills.sh/" },
    );
  });

  it("says why nothing is listed when skills.sh could not be asked, or does not say which are the most installed", async () => {
    // Nothing answers.
    const failing = answer({ fail: true });
    await on(
      async (w) => {
        const client = w.client();
        expect(await client.call("market", { query: "x" })).toEqual({
          skills: [],
          error: "skills.sh answered 500",
        });
        expect(await client.call("market", {})).toEqual({
          skills: [],
          error: "skills.sh answered 500",
        });
      },
      { fetch: failing.fetch, marketBase: "https://skills.test" },
    );
    // A page without the list in it.
    const blank: typeof fetch = async () => new Response("<html></html>");
    await on(
      async (w) => {
        expect(await w.client().call("market", {})).toEqual({
          skills: [],
          error: "skills.sh did not say which skills are the most installed",
        });
      },
      { fetch: blank, marketBase: "https://skills.test" },
    );
  });
});
