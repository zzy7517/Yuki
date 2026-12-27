/**
 * A skill fetched from git: what an address is read as, what is fetched and how, a look at the
 * repository, bringing in what it has now, and every way an address is refused before anything
 * is fetched from it. The repository is a real one made with git, reached by a `file://` address.
 */
import { expectPresent } from "../../../test/expect-present";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAddress } from "@yuki/machine-library/skills/git-source";
import { Refusal } from "@yuki/host-core/wire";
import {
  agent,
  file,
  folder,
  git,
  headOf,
  local,
  refused,
  repository,
  skillFolder,
  world,
  type World,
} from "./skills-harness";

/** A skill as a test reads it. */
interface Skill {
  id: string;
  name: string;
  description: string;
  source: {
    kind: string;
    url?: string;
    ref?: string | null;
    subPath?: string | null;
  };
  edited: boolean;
  update: { state: string; note: string | null } | null;
  placements: { where: string; state: string; directory: string }[];
  [more: string]: unknown;
}

/** Run a test on a world of its own, and take the world away after it. */
async function on(
  run: (w: World) => Promise<void>,
  options: Parameters<typeof world>[0] = {},
): Promise<void> {
  const w = await world(options);
  try {
    await run(w);
  } finally {
    await w.close();
  }
}

/** A `symlink` that cannot make one, so a copy is placed. */
const noLinks = async (): Promise<void> => {
  throw Object.assign(new Error("EPERM: operation not permitted, symlink"), {
    code: "EPERM",
  });
};

/** A directory of the test's own, for what a world has to be told of before the world is made. */
const scratch = (): string => mkdtempSync(join(tmpdir(), "yuki-skills-git-"));

/** Whether anything is left where a repository is fetched to. */
const fetchesLeft = (w: World): string[] => {
  const dir = join(w.dataDir, "skills-tmp");
  return existsSync(dir) ? readdirSync(dir) : [];
};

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

/** Commit everything that changed in a repository of the test's; the head it is at then. */
const commit = (repo: string, message: string): string => {
  git(repo, ["commit", "--quiet", "--allow-empty", "-m", message]);
  return headOf(repo);
};

/** Change the skill's description in a repository and commit it. */
function redescribe(repo: string, description: string, subPath = ""): void {
  const file = join(repo, subPath, "SKILL.md");
  writeFileSync(
    file,
    readFileSync(file, "utf8").replace(
      /^description: .*$/mu,
      `description: ${description}`,
    ),
  );
  git(repo, ["add", "."]);
  git(repo, ["commit", "--quiet", "-m", `description: ${description}`]);
}

describe("an address", () => {
  const base = "https://github.example";

  it("`owner/repo` names a repository of the GitHub base; a page of one names its address, its ref and its folder", () => {
    expect(parseAddress(" owner/repo ", base)).toEqual({
      url: "https://github.example/owner/repo",
      ref: null,
      subPath: null,
    });
    expect(parseAddress("o/r", "https://gh.example/")).toEqual({
      url: "https://gh.example/o/r",
      ref: null,
      subPath: null,
    });
    expect(
      parseAddress("https://github.com/owner/repo/tree/main/skills/one", base),
    ).toEqual({
      url: "https://github.com/owner/repo",
      ref: "main",
      subPath: "skills/one",
    });
    // The page of the file itself is its folder's.
    expect(
      parseAddress(
        "https://github.com/owner/repo/blob/v2/skills/one/SKILL.md",
        base,
      ),
    ).toEqual({
      url: "https://github.com/owner/repo",
      ref: "v2",
      subPath: "skills/one",
    });
    expect(
      parseAddress("https://github.com/owner/repo/blob/main/SKILL.md", base),
    ).toEqual({
      url: "https://github.com/owner/repo",
      ref: "main",
      subPath: null,
    });
    // GitLab writes `/<repo>/-/tree/<ref>/…`: the `/-` is not the repository's.
    expect(
      parseAddress(
        "https://gitlab.com/owner/repo/-/tree/main/skills/one",
        base,
      ),
    ).toEqual({
      url: "https://gitlab.com/owner/repo",
      ref: "main",
      subPath: "skills/one",
    });
    // What the call gave is what is fetched, over what a page says.
    expect(
      parseAddress("https://github.com/owner/repo", base, {
        ref: "v1",
        subPath: "skills/two/",
      }),
    ).toEqual({
      url: "https://github.com/owner/repo",
      ref: "v1",
      subPath: "skills/two",
    });
    // Other ways of writing one are kept as they are.
    expect(parseAddress("git@github.com:owner/repo.git", base).url).toBe(
      "git@github.com:owner/repo.git",
    );
    expect(parseAddress("ssh://git@github.com/owner/repo.git", base)).toEqual({
      url: "ssh://git@github.com/owner/repo.git",
      ref: null,
      subPath: null,
    });
    expect(parseAddress("/data/repos/skills.git", base).url).toBe(
      "/data/repos/skills.git",
    );
  });

  it("has the user name left out of it when it is http(s): a token typed there is not kept", () => {
    expect(
      parseAddress("https://ghp_aTokenValue@github.com/owner/repo.git", base)
        .url,
    ).toBe("https://github.com/owner/repo.git");
    expect(
      parseAddress("http://x-access-token:@github.com/o/r", base).url,
    ).toBe("http://github.com/o/r");
    // An `ssh://` one is a user, and stays.
    expect(parseAddress("ssh://git@github.com/owner/repo.git", base).url).toBe(
      "ssh://git@github.com/owner/repo.git",
    );
  });

  it("is refused, and says why, when git could be made to do something else with it", () => {
    const why = (
      address: string,
      given: { ref?: string; subPath?: string } = {},
    ) => {
      try {
        parseAddress(address, base, given);
      } catch (error) {
        if (error instanceof Refusal) {
          return error.problem;
        }
        throw error;
      }
      throw new Error(`${address} was taken for an address`);
    };
    // An option.
    expect(why("--upload-pack=touch /tmp/x")).toMatchObject({
      code: "gitAddress",
      params: { detail: expect.stringContaining("`-`") },
    });
    // One of git's own transports, which run a command.
    for (const address of [
      "ext::sh -c id",
      "EXT::sh -c id",
      "fd::3",
      "file::/x",
      "git::x",
    ]) {
      const problem = why(address);
      expect(problem, address).toMatchObject({ code: "gitAddress" });
      expect(problem, address).toHaveProperty(
        "params.detail",
        expect.stringMatching(/transports?|runs a command/u),
      );
    }
    // A password, in either way of writing one.
    for (const address of [
      "https://user:secret@github.com/o/r",
      "ssh://user:secret@github.com/o/r",
      "https://user:secret@github.com/o/r/tree/main/x",
      "user:secret@github.com:o/r",
    ]) {
      expect(why(address), address).toMatchObject({
        code: "gitAddress",
        params: { detail: expect.stringContaining("password") },
      });
    }
    expect(why("   ")).toMatchObject({
      code: "gitAddress",
      params: { detail: expect.any(String) },
    });
    // A ref is an argument too, and a folder does not climb out of the repository.
    expect(why("owner/repo", { ref: "--exec=sh" }).code).toBe("gitAddress");
    expect(why("owner/repo", { subPath: "../../etc" }).code).toBe("gitAddress");
    expect(why("https://a\nb/", {}).code).toBe("gitAddress");
    expect(why("owner/repo", { subPath: "x\u0000y" }).code).toBe("gitAddress");
  });
});

describe("a skill fetched from git", () => {
  it("is the repository's top folder at its head, taken in as a folder's is", async () =>
    on(async (w) => {
      const repo = repository(join(w.dir, "repo"), "from-git");
      const skill = await addGit(w, { url: ` ${local(repo)} ` });
      expect(skill).toEqual({
        id: expect.any(String),
        name: "from-git",
        description: "came from git",
        origin: "catalog",
        source: { kind: "git", url: local(repo), ref: null, subPath: null },
        agents: [],
        nativePlaces: [],
        nativeRuntimes: [],
        sharedRuntimes: [],
        syncedRuntimes: [],
        edited: false,
        missing: false,
        frontmatter: "ok",
        update: null,
        placements: [],
        projects: [],
      });
      expect(readdirSync(w.library(skill.id))).toEqual(["SKILL.md"]);
      // The repository's own folder is not looked into again: it is not the skill.
      rmSync(repo, { recursive: true });
      expect(await w.client().call("read", { id: skill.id })).toHaveProperty(
        "text",
        expect.stringContaining("name: from-git"),
      );
      expect(now(w, skill)).toMatchObject({ missing: false, edited: false });
      expect(fetchesLeft(w)).toEqual([]);
    }));

  it("is fetched from a folder of the repository, from a page of it, at a ref; `owner/repo` is of the base", async () => {
    const base = scratch();
    try {
      const repo = folder(join(base, "owner", "repo"));
      git(repo, ["init", "--quiet", "--initial-branch=main"]);
      skillFolder(repo, { name: "repo-skill", description: "the top" });
      skillFolder(join(repo, "skills", "one"), {
        name: "one",
        description: "the first",
      });
      skillFolder(join(repo, "skills", "two", "deep"), {
        name: "two",
        description: "the second",
      });
      skillFolder(join(repo, "skills", "three"), { name: "three" });
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "first"]);
      const second = join(repo, "skills", "two", "deep", "SKILL.md");
      writeFileSync(
        second,
        readFileSync(second, "utf8").replace("the second", "changed on main"),
      );
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "second"]);
      // `stable` stays where the first commit is.
      git(repo, ["branch", "stable", "main~1"]);
      // A repository that is a collection of skills, with none of its own.
      const collection = folder(join(base, "owner", "collection"));
      git(collection, ["init", "--quiet", "--initial-branch=main"]);
      skillFolder(join(collection, "skills", "one"), { name: "one" });
      git(collection, ["add", "."]);
      git(collection, ["commit", "--quiet", "-m", "first"]);
      await on(
        async (w) => {
          const client = w.client();
          // The address as `owner/repo`, of the base this host was given.
          const top = await addGit(w, { url: "owner/repo" });
          expect(top).toMatchObject({
            name: "repo-skill",
            description: "the top",
            source: { kind: "git", url: local(repo), ref: null, subPath: null },
          });
          // A page of a folder in it.
          const one = await addGit(w, {
            url: `${local(repo)}/tree/main/skills/one`,
          });
          expect(one).toMatchObject({
            name: "one",
            description: "the first",
            source: { url: local(repo), ref: "main", subPath: "skills/one" },
          });
          // The page of the file itself.
          const again = await addGit(w, {
            url: `${local(repo)}/blob/main/skills/three/SKILL.md`,
          });
          expect(again).toMatchObject({
            name: "three",
            source: { ref: "main", subPath: "skills/three" },
          });
          // A folder given apart from the address, at a ref that has it as it was before main
          // changed it.
          const two = await addGit(w, {
            url: "owner/repo",
            subPath: "skills/two/deep",
            ref: "stable",
          });
          expect(two).toMatchObject({
            name: "two",
            description: "the second",
            source: {
              url: local(repo),
              ref: "stable",
              subPath: "skills/two/deep",
            },
          });
          // No SKILL.md where it was asked for: which folders have one is said.
          const inside = await refused(
            client.call("add", {
              source: "git",
              url: local(repo),
              subPath: "skills",
            }),
          );
          expect(inside).toMatchObject({
            code: "noSkill",
            params: {
              path: `${local(repo)}/skills`,
            },
          });
          expect(inside).toHaveProperty(
            "params.detail",
            expect.stringMatching(/\bone\b.*\btwo\/deep\b/u),
          );
          const none = await refused(
            client.call("add", { source: "git", url: "owner/collection" }),
          );
          expect(none).toMatchObject({
            code: "noSkill",
            params: {
              path: "owner/collection",
            },
          });
          expect(none).toHaveProperty(
            "params.detail",
            expect.stringMatching(/skills\/one/u),
          );
          expect(w.list().map((one) => one.name)).toEqual([
            "one",
            "repo-skill",
            "three",
            "two",
          ]);
          expect(fetchesLeft(w)).toEqual([]);
        },
        { githubBase: local(base) },
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("has a link in the repository as the file holding its text, never as a link of its own", async () =>
    on(async (w) => {
      const repo = folder(join(w.dir, "links"));
      git(repo, ["init", "--quiet", "--initial-branch=main"]);
      skillFolder(
        repo,
        { name: "with-a-link" },
        { "real/answer.md": "the answer\n" },
      );
      symlinkSync("real/answer.md", join(repo, "answer.md"));
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "first"]);
      const skill = await addGit(w, { url: local(repo) });
      const library = w.library(skill.id);
      expect(lstatSync(join(library, "answer.md")).isSymbolicLink()).toBe(
        false,
      );
      expect(readFileSync(join(library, "answer.md"), "utf8")).toBe(
        "real/answer.md",
      );
    }));

  it("is refused with git's own words when the repository could not be fetched", async () =>
    on(async (w) => {
      const nowhere = folder(join(w.dir, "not-a-repository"));
      const why = await refused(
        w.client().call("add", { source: "git", url: local(nowhere) }),
      );
      expect(why).toMatchObject({
        code: "gitFailed",
        params: {
          detail: expect.stringMatching(
            /does not appear to be a git repository/u,
          ),
        },
      });
      // The address is not kept anywhere by a call that failed.
      expect(w.list()).toEqual([]);
      expect(readdirSync(w.dataDir)).not.toContain("skills");
      // A ref that is not there.
      const repo = repository(join(w.dir, "repo"));
      const missing = await refused(
        w.client().call("add", {
          source: "git",
          url: local(repo),
          ref: "no-such-branch",
        }),
      );
      expect(missing).toMatchObject({
        code: "gitFailed",
        detail: expect.stringMatching(
          /couldn't find remote ref|no such|not found/u,
        ),
      });
      expect(w.list()).toEqual([]);
      expect(fetchesLeft(w)).toEqual([]);
    }));

  it("is refused before anything is fetched, with the reason under the code on the reply a client reads", async () =>
    on(async (w) => {
      const client = w.client();
      // A client shows its own sentence for the code, and under it what the host put in the
      // reply's `detail`; the message is for a log. So the reason has to be there.
      const option = await refused(
        client.call("add", {
          source: "git",
          url: "--upload-pack=touch /tmp/x",
        }),
      );
      expect(option).toEqual({
        code: "gitAddress",
        message: expect.stringContaining("does not start with `-`"),
        params: { detail: expect.stringContaining("does not start with `-`") },
        detail: expect.stringContaining("does not start with `-`"),
      });
      const transport = await refused(
        client.call("add", { source: "git", url: "ext::sh -c id" }),
      );
      expect(transport.detail).toMatch(/run a command/u);
      const password = await refused(
        client.call("add", {
          source: "git",
          url: "https://user:secret@github.com/o/r",
        }),
      );
      expect(password.detail).toMatch(/password/u);
      expect(password.message).not.toContain("secret");
      // Nothing was asked of git for any of them: no folder was made to fetch into.
      expect(fetchesLeft(w)).toEqual([]);
      expect(existsSync(join(w.dataDir, "skills-tmp"))).toBe(false);
    }));

  it("is given up on when git does not answer in time", async () =>
    on(
      async (w) => {
        const repo = repository(join(w.dir, "repo"));
        const why = await refused(
          w.client().call("add", { source: "git", url: local(repo) }),
        );
        expect(why).toMatchObject({
          code: "gitFailed",
          detail: expect.stringContaining("did not answer"),
        });
        expect(w.list()).toEqual([]);
        expect(fetchesLeft(w)).toEqual([]);
      },
      { timeouts: { fetchMs: 1 } },
    ));
});

describe("a look at the repository", () => {
  it("finds nothing newer at the same head, and an update when the skill's files changed at another", async () =>
    on(async (w) => {
      // The skill is one folder of the repository: what changes outside it is not the skill's.
      const repo = folder(join(w.dir, "repo"));
      git(repo, ["init", "--quiet", "--initial-branch=main"]);
      skillFolder(join(repo, "skills", "one"), {
        name: "one",
        description: "the first",
      });
      file(join(repo, "README.md"), "not the skill\n");
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "first"]);
      const skill = await addGit(w, {
        url: local(repo),
        subPath: "skills/one",
      });
      const client = w.client();
      const look = async () =>
        (await client.call<{ skill: Skill }>("checkUpdate", { id: skill.id }))
          .skill;
      expect((await look()).update).toEqual({ state: "current", note: null });
      // The head moved, and the skill's files with it not: the skill is where the head is now.
      file(join(repo, "README.md"), "still not the skill\n");
      git(repo, ["add", "."]);
      const readme = commit(repo, "readme");
      expect((await look()).update).toEqual({ state: "current", note: null });
      // The skill changed: what waits is named by the commit that has it, past the one before.
      redescribe(repo, "newer", "skills/one");
      const newer = headOf(repo);
      expect(readme).not.toBe(newer);
      expect((await look()).update).toEqual({
        state: "available",
        note: newer.slice(0, 7),
      });
      // Nothing of the library's changed by a look.
      expect(now(w, skill)).toMatchObject({
        description: "the first",
        edited: false,
      });
    }));

  it("finds the skill gone when its folder is no longer in the repository", async () =>
    on(async (w) => {
      const repo = folder(join(w.dir, "repo"));
      git(repo, ["init", "--quiet", "--initial-branch=main"]);
      skillFolder(join(repo, "skills", "one"), { name: "one" });
      git(repo, ["add", "."]);
      git(repo, ["commit", "--quiet", "-m", "first"]);
      const skill = await addGit(w, {
        url: local(repo),
        subPath: "skills/one",
      });
      rmSync(join(repo, "skills", "one"), { recursive: true });
      git(repo, ["add", "-A"]);
      commit(repo, "gone");
      const client = w.client();
      expect(
        (await client.call<{ skill: Skill }>("checkUpdate", { id: skill.id }))
          .skill.update,
      ).toEqual({ state: "gone", note: null });
      // What is gone cannot be brought in, and the library keeps what it has.
      expect(
        (await refused(client.call("applyUpdate", { id: skill.id }))).code,
      ).toBe("noSkill");
      expect(now(w, skill)).toMatchObject({ name: "one", missing: false });
    }));

  it("fails, with git's words, when the repository cannot be reached; and only a git skill has one", async () =>
    on(async (w) => {
      const client = w.client();
      const repo = repository(join(w.dir, "repo"));
      const skill = await addGit(w, { url: local(repo) });
      rmSync(repo, { recursive: true, force: true });
      const checked = await client.call<{ skill: Skill }>("checkUpdate", {
        id: skill.id,
      });
      const note: unknown = expect.stringMatching(
        /does not appear to be a git repository/u,
      );
      expect(checked.skill.update).toEqual({ state: "failed", note });
      const fromFolder = await client.call<{ skill: Skill }>("add", {
        source: "folder",
        path: skillFolder(join(w.dir, "of-mine", "mine"), { name: "mine" }),
      });
      expect(
        (await refused(client.call("checkUpdate", { id: fromFolder.skill.id })))
          .code,
      ).toBe("notGit");
      expect(
        (await refused(client.call("applyUpdate", { id: fromFolder.skill.id })))
          .code,
      ).toBe("notGit");
    }));

  it("fails when git does not answer in time", async () =>
    on(
      async (w) => {
        const repo = repository(join(w.dir, "repo"));
        const skill = await addGit(w, { url: local(repo) });
        expect(
          (
            await w
              .client()
              .call<{ skill: Skill }>("checkUpdate", { id: skill.id })
          ).skill.update,
        ).toEqual({
          state: "failed",
          note: expect.stringContaining("did not answer"),
        });
      },
      { timeouts: { remoteMs: 1 } },
    ));
});

describe("an update brought in", () => {
  it("replaces the library's folder with the repository's, and leaves nothing else changed", async () =>
    on(async (w) => {
      w.agents.push(agent("ada", "claude"));
      const repo = repository(join(w.dir, "repo"));
      const client = w.client();
      const skill = await addGit(w, { url: local(repo) });
      await client.call("setAgents", { id: skill.id, agents: ["ada"] });
      file(join(repo, "reference.md"), "added upstream\n");
      redescribe(repo, "the second version");
      const { skill: after } = await client.call<{ skill: Skill }>(
        "applyUpdate",
        {
          id: skill.id,
        },
      );
      expect(after).toMatchObject({
        description: "the second version",
        edited: false,
        update: { state: "current", note: null },
      });
      expect(existsSync(join(w.library(skill.id), "reference.md"))).toBe(true);
      // The link is the same link: the library's folder is what changed.
      expect(after.placements.map((one) => one.state)).toEqual(["linked"]);
      // Nothing was kept of what was as it was fetched: git has it.
      expect(w.backups()).toEqual([]);
      // The skill is at the head that was brought in: a look finds it current.
      expect(
        (await client.call<{ skill: Skill }>("checkUpdate", { id: skill.id }))
          .skill.update,
      ).toEqual({ state: "current", note: null });
      // The folder the repository was fetched to always goes.
      expect(fetchesLeft(w)).toEqual([]);
    }));

  it("is refused while the skill was changed in the library, until what was changed is let go to the backups", async () =>
    on(async (w) => {
      w.agents.push(agent("ada", "claude"));
      const repo = repository(join(w.dir, "repo"));
      const client = w.client();
      const skill = await addGit(w, { url: local(repo) });
      await client.call("setAgents", { id: skill.id, agents: ["ada"] });
      const mine =
        "---\nname: from-git\ndescription: changed here\n---\n# written in the library\n";
      await client.call("save", { id: skill.id, text: mine });
      redescribe(repo, "the second version");
      const why = await refused(client.call("applyUpdate", { id: skill.id }));
      expect(why).toMatchObject({ code: "edited" });
      expect(await client.call("read", { id: skill.id })).toEqual({
        text: mine,
      });
      expect(now(w, skill)).toMatchObject({
        edited: true,
        description: "changed here",
      });
      expect(w.backups()).toEqual([]);
      // Asked to: what was changed goes to the backups first, then the update takes its place.
      const { skill: after } = await client.call<{ skill: Skill }>(
        "applyUpdate",
        {
          id: skill.id,
          replaceEdited: true,
        },
      );
      expect(after).toMatchObject({
        description: "the second version",
        edited: false,
      });
      expect(w.backups()).toEqual([
        expect.stringMatching(/-library-from-git$/u),
      ]);
      const backup = expectPresent(w.backups()[0]);
      expect(
        readFileSync(
          join(w.dataDir, "skill-backups", backup, "SKILL.md"),
          "utf8",
        ),
      ).toBe(mine);
      expect(
        readFileSync(join(w.library(skill.id), "SKILL.md"), "utf8"),
      ).not.toBe(mine);
    }));

  it("writes the copies again where a link could not be made", async () =>
    on(
      async (w) => {
        w.agents.push(agent("ada", "claude"));
        const repo = repository(join(w.dir, "repo"));
        const client = w.client();
        const skill = await addGit(w, { url: local(repo) });
        await client.call("setAgents", { id: skill.id, agents: ["ada"] });
        const copy = join(w.root("claude"), "from-git");
        expect(now(w, skill).placements[0]).toMatchObject({ state: "copied" });
        redescribe(repo, "the second version");
        await client.call("applyUpdate", { id: skill.id });
        expect(readFileSync(join(copy, "SKILL.md"), "utf8")).toContain(
          "description: the second version",
        );
        expect(
          JSON.parse(readFileSync(join(copy, ".yuki-skill.json"), "utf8")),
        ).toEqual({ id: skill.id });
        // The copy that was there is kept, as every copy taken away is.
        expect(w.backups()).toEqual([
          expect.stringMatching(/-claude-from-git$/u),
        ]);
        const backup = expectPresent(w.backups()[0]);
        expect(
          readFileSync(
            join(w.dataDir, "skill-backups", backup, "SKILL.md"),
            "utf8",
          ),
        ).toContain("description: came from git");
      },
      { symlink: noLinks },
    ));

  it("follows the skill to the name the repository now calls it, and refuses one another skill has", async () =>
    on(async (w) => {
      w.agents.push(agent("ada", "claude"));
      const repo = repository(join(w.dir, "repo"), "old-name");
      const client = w.client();
      const skill = await addGit(w, { url: local(repo) });
      await client.call("setAgents", { id: skill.id, agents: ["ada"] });
      // The repository renamed it.
      writeFileSync(
        join(repo, "SKILL.md"),
        readFileSync(join(repo, "SKILL.md"), "utf8").replace(
          "name: old-name",
          "name: new-name",
        ),
      );
      git(repo, ["add", "."]);
      commit(repo, "renamed");
      const { skill: after } = await client.call<{ skill: Skill }>(
        "applyUpdate",
        { id: skill.id },
      );
      expect(after.name).toBe("new-name");
      expect(existsSync(join(w.root("claude"), "old-name"))).toBe(false);
      expect(after.placements).toEqual([
        expect.objectContaining({
          where: "user:claude",
          state: "linked",
          directory: join(w.root("claude"), "new-name"),
        }),
      ]);
      // The library already has a skill of the name the repository now uses.
      await client.call("add", {
        source: "folder",
        path: skillFolder(join(w.dir, "of-mine", "docx"), { name: "docx" }),
      });
      writeFileSync(
        join(repo, "SKILL.md"),
        readFileSync(join(repo, "SKILL.md"), "utf8").replace(
          "name: new-name",
          "name: docx",
        ),
      );
      git(repo, ["add", "."]);
      commit(repo, "renamed again");
      expect(
        (await refused(client.call("applyUpdate", { id: skill.id }))).code,
      ).toBe("nameTaken");
      expect(now(w, skill)).toMatchObject({ name: "new-name", edited: false });
      expect(existsSync(join(w.root("claude"), "new-name"))).toBe(true);
      expect(w.list().map((one) => one.name)).toEqual(["docx", "new-name"]);
    }));

  it("brings nothing in when the repository is where the skill is, and says it is current", async () =>
    on(async (w) => {
      const repo = repository(join(w.dir, "repo"));
      const client = w.client();
      const skill = await addGit(w, { url: local(repo) });
      // A commit moves and comes back: the head is the one the skill is at.
      file(join(repo, "README.md"));
      git(repo, ["add", "."]);
      commit(repo, "readme");
      git(repo, ["reset", "--hard", "--quiet", "main~1"]);
      await client.call("checkUpdate", { id: skill.id });
      const { skill: after } = await client.call<{ skill: Skill }>(
        "applyUpdate",
        { id: skill.id },
      );
      expect(after.update).toEqual({ state: "current", note: null });
      expect(after).toMatchObject({
        edited: false,
        description: "came from git",
      });
    }));
});
