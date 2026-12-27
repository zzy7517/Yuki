/**
 * The library's other calls: looking for skills in a folder of this computer's or in a
 * repository, and bringing in those chosen; the skills the agents already have of their own,
 * found and taken over; making a new one; a skill's other files; every repository at once; and
 * what skills.sh lists.
 */
import { expectPresent } from "../../../test/expect-present";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { checkUpdates } from "@yuki/machine-library/skills/more";
import { describe, expect, it } from "vitest";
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
      /^description: .*$/mu,
      `description: ${description}`,
    ),
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "--quiet", "-m", `description: ${description}`]);
}

describe("looking for skills", () => {
  it("probes visible folders but suggests only tracked folders when add fails", async () =>
    on(async (w) => {
      const pack = join(w.dir, "pack");
      for (const dir of [
        ".git",
        ".hidden",
        ".venv",
        "venv",
        "node_modules",
        "src",
      ]) {
        skillFolder(join(pack, dir, "kit"), { name: "kit" });
      }
      const client = w.client();
      const { candidates } = await client.call<Probe>("probe", { where: pack });
      expect(candidates.map(({ key }) => key)).toEqual(["src/kit", "venv/kit"]);
      const refusal = await refused(
        client.call("add", { source: "folder", path: pack }),
      );
      expect(refusal.code).toBe("noSkill");
      expect(refusal.detail).toContain(".hidden/kit, src/kit");
      expect(refusal.detail).not.toMatch(/\.git|venv|node_modules/u);
    }));

  it("keeps sibling skills selectable when a single folder exceeds the descent threshold", async () =>
    on(async (w) => {
      const pack = join(w.dir, "pack");
      const names = Array.from({ length: 201 }, (_, i) => `skill-${i}`);
      for (const name of names) {
        skillFolder(join(pack, name), { name });
      }
      const { candidates } = await w
        .client()
        .call<Probe>("probe", { where: pack });
      expect(candidates.map(({ key }) => key)).toEqual(names.sort());
    }));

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

describe("native cross-runtime skills sharing and ~/.agents/skills deduplication", () => {
  it("lists native skills directly in the unified list, shares via symlinks without moving originals, and unchecks cleanly", async () =>
    on(async (w) => {
      w.agents.push(
        agent("ada", "claude"),
        agent("bob", "codex"),
        agent("rex", "vibe"),
      );
      // Native skill owned by Claude + a user symlink in Codex, plus one in `~/.agents/skills`.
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
      // A catalog skill placed for Ada, plus a same-name user skill in Rex's folder (treated as conflict, not duplicate native entry).
      const notes = await add(w, "notes");
      await w.client().call("setAgents", { id: notes.id, agents: ["ada"] });
      await tick();
      skillFolder(join(w.root("vibe"), "notes"), { name: "notes" });

      const listed = w.list() as unknown as Skill[];
      expect(listed.map((s) => s.name)).toEqual(["deploy", "notes", "pdf"]);

      const pdf = expectPresent(listed.find((s) => s.name === "pdf"));
      expect(pdf).toMatchObject({
        origin: "native",
        name: "pdf",
        description: "read pdfs",
        nativeRuntimes: ["claude", "codex"],
        sharedRuntimes: [],
        syncedRuntimes: [],
      });
      expect(pdf.agents).toEqual(
        expect.arrayContaining([
          "runtime:claude",
          "runtime:codex",
          "ada",
          "bob",
        ]),
      );

      // Native skills can be previewed directly via read / files / readFile without importing!
      const client = w.client();
      const preview = await client.call<{ text: string }>("read", {
        id: pdf.id,
      });
      expect(preview.text).toContain("name: pdf");
      const fileList = await client.call<{ files: { path: string }[] }>(
        "files",
        {
          id: pdf.id,
        },
      );
      expect(fileList.files.map((f) => f.path)).toEqual(["SKILL.md"]);

      // Toggle Vibe on for `pdf`: symlinks directly to Claude's original without moving or copying into skill-origins!
      const shared = await client.call<{ skill: Skill }>("setAgents", {
        id: pdf.id,
        agents: ["runtime:claude", "runtime:codex", "runtime:vibe"],
      });
      expect(shared.skill.syncedRuntimes).toEqual(["vibe"]);
      const vibeLink = join(w.root("vibe"), "pdf");
      expect(lstatSync(vibeLink).isSymbolicLink()).toBe(true);
      expect(realpathSync(vibeLink)).toBe(realpathSync(own));
      expect(lstatSync(own).isDirectory()).toBe(true);
      expect(lstatSync(own).isSymbolicLink()).toBe(false);
      expect(w.origins()).toEqual([]);

      // Uncheck Vibe: removes ONLY the Yuki-created symlink; Claude's original & Codex's user link stay untouched!
      const unshared = await client.call<{ skill: Skill }>("setAgents", {
        id: pdf.id,
        agents: ["runtime:claude", "runtime:codex"],
      });
      expect(unshared.skill.syncedRuntimes).toEqual([]);
      expect(existsSync(vibeLink)).toBe(false);
      expect(existsSync(join(own, "SKILL.md"))).toBe(true);
      expect(lstatSync(join(w.root("codex"), "pdf")).isSymbolicLink()).toBe(
        true,
      );

      // Attempting to remove a native skill is refused so originals are never deleted.
      expect((await refused(client.call("remove", { id: pdf.id }))).code).toBe(
        "nativeOwned",
      );
      expect(existsSync(join(own, "SKILL.md"))).toBe(true);
    }));

  it("deduplicates ~/.agents/skills so readsShared runtimes get no duplicate symlink while non-shared runtimes link cleanly", async () =>
    on(async (w) => {
      w.agents.push(agent("ada", "claude"), agent("bob", "codex"));
      const sharedPath = skillFolder(
        join(w.home, ".agents", "skills", "lint"),
        {
          name: "lint",
          description: "lint everything",
        },
      );
      const listed = w.list() as unknown as Skill[];
      const lint = expectPresent(listed.find((s) => s.name === "lint"));
      expect(lint.origin).toBe("native");
      // Codex reads ~/.agents/skills natively; Claude does not.
      expect(lint.sharedRuntimes).toContain("codex");
      expect(lint.sharedRuntimes).not.toContain("claude");
      expect(lint.agents).toContain("runtime:codex");
      expect(lint.agents).not.toContain("runtime:claude");

      const client = w.client();
      // Share with both Claude and Codex: Claude gets a symlink, Codex gets NO duplicate link!
      const after = await client.call<{ skill: Skill }>("setAgents", {
        id: lint.id,
        agents: ["runtime:claude", "runtime:codex"],
      });
      expect(after.skill.syncedRuntimes).toEqual(["claude"]);
      expect(lstatSync(join(w.root("claude"), "lint")).isSymbolicLink()).toBe(
        true,
      );
      expect(realpathSync(join(w.root("claude"), "lint"))).toBe(
        realpathSync(sharedPath),
      );
      expect(existsSync(join(w.root("codex"), "lint"))).toBe(false);

      // Uncheck Claude: Claude's symlink goes away; original in ~/.agents/skills stays untouched.
      const back = await client.call<{ skill: Skill }>("setAgents", {
        id: lint.id,
        agents: ["runtime:codex"],
      });
      expect(back.skill.syncedRuntimes).toEqual([]);
      expect(existsSync(join(w.root("claude"), "lint"))).toBe(false);
      expect(existsSync(join(sharedPath, "SKILL.md"))).toBe(true);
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
  it("copies and lists generated files without treating changes to them as edits", async () =>
    on(async (w) => {
      const generated = [
        "node_modules/dep/index.js",
        "venv/bin/python",
        ".venv/bin/python",
        "__pycache__/cache",
        "script.pyc",
        "package-lock.json",
      ];
      const source = skillFolder(join(w.dir, "kit"), { name: "kit" });
      for (const path of [...generated, ".hidden/config", "sub/.git/HEAD"]) {
        file(join(source, path));
      }
      const client = w.client();
      const { skill } = await client.call<{ skill: Skill }>("add", {
        source: "folder",
        path: source,
      });
      const folder = w.library(skill.id);
      expect(existsSync(join(folder, "sub/.git"))).toBe(false);
      const { files } = await client.call<{ files: { path: string }[] }>(
        "files",
        { id: skill.id },
      );
      expect(files.map(({ path }) => path).sort()).toEqual(
        ["SKILL.md", ".hidden/config", ...generated].sort(),
      );
      for (const path of generated) {
        writeFileSync(join(folder, path), "changed");
      }
      expect(now(w, skill).edited).toBe(false);
      writeFileSync(join(folder, ".hidden/config"), "changed");
      expect(now(w, skill).edited).toBe(true);
    }));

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
      symlinkSync(w.dir, join(inside, "scripts", "elsewhere"), "dir");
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
        ["scripts/elsewhere/secret.txt", "notAFile"],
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
  it("checks each Git skill once, keeps three checks in flight and continues after a failure", async () => {
    const ids = ["a", "b", "c", "d", "e"];
    const checked: string[] = [];
    const warnings: string[] = [];
    let active = 0;
    let peak = 0;
    let published = 0;
    await checkUpdates(
      {
        gitRows: () => ids.map((id) => ({ id, name: id, update: null })),
        look: async (id) => {
          checked.push(id);
          active += 1;
          peak = Math.max(peak, active);
          await Promise.resolve();
          active -= 1;
          if (id === "b") {
            throw new Error("unavailable");
          }
        },
        changed: () => {
          published += 1;
        },
        views: () => [],
      },
      (message) => {
        warnings.push(message);
      },
    );
    expect(peak).toBe(3);
    expect(checked.sort()).toEqual(ids);
    expect(warnings).toEqual([expect.stringContaining("b: unavailable")]);
    expect(published).toBe(1);
  });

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
      expect(w.backups()).toEqual([expect.stringMatching(/-library-two$/u)]);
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
    String.raw`\"initialSkills\":[{\"source\":\"acme/tools\",\"skillId\":\"pdf\",\"name\":\"pdf\",\"installs\":123456,\"weeklyInstalls\":[1,2],\"isOfficial\":true},{\"source\":\"acme/tools\",\"skillId\":\"docx\",\"name\":\"docx\",\"installs\":900},{\"source\":7}]`,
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
      if (with_.fail === true) {
        return new Response("nope", { status: 500 });
      }
      if (url.endsWith("/")) {
        return new Response(page);
      }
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
            installs: 251_956,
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
              installs: 123_456,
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
            installs: 251_956,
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
