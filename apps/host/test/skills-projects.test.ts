/**
 * A skill given to a project: placed in the two folders inside the project that runtimes read,
 * kept out of the project's git by one block in the repository's `info/exclude`, taken away
 * again, and what is refused.
 */
import { expectPresent } from "../../../test/expect-present";
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  agent,
  file,
  folder,
  git,
  project,
  refused,
  skillFolder,
  tick,
  world,
  type PlacementOnWire,
  type World,
} from "./skills-harness";

/** A skill as a test reads it. */
interface Skill {
  id: string;
  name: string;
  placements: PlacementOnWire[];
  projects: string[];
  [more: string]: unknown;
}

/** Run a test on a world of its own, and take the world away after it. */
async function on(run: (w: World) => Promise<void>): Promise<void> {
  const w = await world();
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
      path: skillFolder(join(w.dir, "of-mine", name), { name }),
    })
  ).skill;
}

/** The skill as the library lists it now. */
const now = (w: World, skill: Skill): Skill =>
  w.list().find((one) => one.id === skill.id) as unknown as Skill;

/** How one placement stands, by its key. */
const at = (skill: Skill, where: string): PlacementOnWire | undefined =>
  skill.placements.find((one) => one.where === where);

/** What the block in a repository's `info/exclude` names. */
function excluded(repo: string): string[] {
  const text = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
  const block = /# yuki:skills:begin\n([\s\S]*?)# yuki:skills:end/u.exec(text);
  return block === null
    ? []
    : expectPresent(block[1])
        .split("\n")
        .filter((line) => line !== "");
}

/** Everything a repository's `info/exclude` says outside the block. */
function besideTheBlock(repo: string): string {
  return readFileSync(join(repo, ".git", "info", "exclude"), "utf8")
    .replace(/\n?# yuki:skills:begin\n[\s\S]*?# yuki:skills:end\n?/u, "")
    .replace(/\n$/u, "");
}

describe("a skill given to a project", () => {
  it("is placed in both of the folders inside the project that runtimes read, and in no other project", async () =>
    on(async (w) => {
      const site = folder(join(w.dir, "site"));
      const other = folder(join(w.dir, "other"));
      w.projects.push(project("site", site), project("other", other));
      const client = w.client();
      const skill = await add(w, "docx");
      const { skill: given } = await client.call<{ skill: Skill }>(
        "addToProject",
        {
          projectId: "site",
          id: skill.id,
        },
      );
      expect(given.projects).toEqual(["site"]);
      expect(given.placements).toEqual([
        {
          where: "project:site:.claude/skills",
          scope: "project",
          runtime: "claude",
          directory: join(site, ".claude", "skills", "docx"),
          agents: [],
          state: "linked",
          conflict: null,
          detail: null,
        },
        {
          where: "project:site:.agents/skills",
          scope: "project",
          runtime: null,
          directory: join(site, ".agents", "skills", "docx"),
          agents: [],
          state: "linked",
          conflict: null,
          detail: null,
        },
      ]);
      expect(realpathSync(join(site, ".agents", "skills", "docx"))).toBe(
        realpathSync(w.library(skill.id)),
      );
      // Given twice is given once.
      await client.call("addToProject", { projectId: "site", id: skill.id });
      expect(now(w, skill).placements).toHaveLength(2);
      // The other project has nothing in it, and is not shown as given.
      expect(readdirSync(other)).toEqual([]);
      expect(Object.keys(w.section("projects"))).toEqual(["site"]);
      // A link the user took away is made again when the library next looks.
      rmSync(join(site, ".claude", "skills", "docx"));
      await w.restart();
      await w.skills.reconcileAll();
      expect(now(w, skill).placements.map((one) => one.state)).toEqual([
        "linked",
        "linked",
      ]);
    }));

  it("is kept out of the project's git by one block in the repository's exclude file, and never by its `.gitignore`", async () =>
    on(async (w) => {
      const site = folder(join(w.dir, "site"));
      git(site, ["init", "--quiet", "--initial-branch=main"]);
      // The user's own: a tracked `.gitignore`, and a line of theirs in the exclude file.
      file(join(site, ".gitignore"), "build/\n");
      file(join(site, ".git", "info", "exclude"), "*.local\n");
      git(site, ["add", ".gitignore"]);
      git(site, ["commit", "--quiet", "-m", "first"]);
      w.projects.push(project("site", site));
      const client = w.client();
      const docx = await add(w, "docx");
      await client.call("addToProject", { projectId: "site", id: docx.id });
      expect(excluded(site)).toEqual([
        ".claude/skills/docx",
        ".agents/skills/docx",
      ]);
      expect(besideTheBlock(site)).toBe("*.local");
      expect(readFileSync(join(site, ".gitignore"), "utf8")).toBe("build/\n");
      // Which is what git goes by: the skill's folder is not an untracked file of the project's.
      expect(
        git(site, ["status", "--porcelain", "--untracked-files=all"]),
      ).toBe("");
      // A second skill is one more line each; the first stays where it was.
      const pdf = await add(w, "pdf");
      await client.call("addToProject", { projectId: "site", id: pdf.id });
      expect(excluded(site)).toEqual([
        ".claude/skills/docx",
        ".agents/skills/docx",
        ".claude/skills/pdf",
        ".agents/skills/pdf",
      ]);
      expect(besideTheBlock(site)).toBe("*.local");
      // Only what this host placed there is named: a folder of the user's that took a link's
      // place is theirs, and is not kept out of the project's git by this host.
      rmSync(join(site, ".agents", "skills", "pdf"));
      file(join(site, ".agents", "skills", "pdf", "theirs.txt"), "theirs\n");
      await client.call("setAgents", { id: pdf.id, agents: [] });
      expect(at(now(w, pdf), "project:site:.agents/skills")).toMatchObject({
        state: "conflict",
        conflict: "folder",
      });
      expect(excluded(site)).toEqual([
        ".claude/skills/docx",
        ".agents/skills/docx",
        ".claude/skills/pdf",
      ]);
      expect(besideTheBlock(site)).toBe("*.local");
      // The last one taken away takes the block with it, and nothing else.
      await client.call("removeFromProject", { projectId: "site", id: pdf.id });
      await client.call("removeFromProject", {
        projectId: "site",
        id: docx.id,
      });
      expect(excluded(site)).toEqual([]);
      expect(readFileSync(join(site, ".git", "info", "exclude"), "utf8")).toBe(
        "*.local\n",
      );
      expect(
        existsSync(join(site, ".agents", "skills", "pdf", "theirs.txt")),
      ).toBe(true);
    }));

  it("is named in the exclude file from the work tree's root when the project is a folder inside a repository", async () =>
    on(async (w) => {
      const monorepo = folder(join(w.dir, "monorepo"));
      const site = folder(join(monorepo, "apps", "site"));
      git(monorepo, ["init", "--quiet", "--initial-branch=main"]);
      file(join(monorepo, "README.md"), "the repository\n");
      git(monorepo, ["add", "."]);
      git(monorepo, ["commit", "--quiet", "-m", "first"]);
      w.projects.push(project("site", site));
      const client = w.client();
      const skill = await add(w, "docx");
      await client.call("addToProject", { projectId: "site", id: skill.id });
      expect(existsSync(join(site, ".claude", "skills", "docx"))).toBe(true);
      expect(existsSync(join(site, ".git"))).toBe(false);
      expect(excluded(monorepo)).toEqual([
        "apps/site/.claude/skills/docx",
        "apps/site/.agents/skills/docx",
      ]);
      expect(
        git(monorepo, ["status", "--porcelain", "--untracked-files=all"]),
      ).toBe("");
      // And taken away with it.
      await client.call("removeFromProject", {
        projectId: "site",
        id: skill.id,
      });
      expect(excluded(monorepo)).toEqual([]);
    }));

  it("is placed in a project that is no repository without anything being written to a git of its own", async () =>
    on(async (w) => {
      const plain = folder(join(w.dir, "plain"));
      w.projects.push(project("plain", plain));
      const client = w.client();
      const skill = await add(w, "docx");
      await client.call("addToProject", { projectId: "plain", id: skill.id });
      expect(now(w, skill).placements.map((one) => one.state)).toEqual([
        "linked",
        "linked",
      ]);
      expect(readdirSync(plain).sort()).toEqual([".agents", ".claude"]);
      expect(
        w.warned.filter((line) => line.includes("out of its git")),
      ).toEqual([]);
    }));

  it("is taken away from both folders when it is removed from the project, and what is not this host's stays", async () =>
    on(async (w) => {
      const site = folder(join(w.dir, "site"));
      w.projects.push(project("site", site));
      const client = w.client();
      const skill = await add(w, "docx");
      // Something of the user's of the same name where the skill would be placed: kept.
      const theirs = file(
        join(folder(join(site, ".agents", "skills")), "docx"),
        "theirs\n",
      );
      await client.call("addToProject", { projectId: "site", id: skill.id });
      expect(at(now(w, skill), "project:site:.agents/skills")).toMatchObject({
        state: "conflict",
        conflict: "file",
      });
      await client.call("resolve", {
        id: skill.id,
        where: "project:site:.agents/skills",
        choice: "keep",
      });
      expect(at(now(w, skill), "project:site:.agents/skills")).toMatchObject({
        state: "kept",
      });
      const { skill: taken } = await client.call<{ skill: Skill }>(
        "removeFromProject",
        {
          projectId: "site",
          id: skill.id,
        },
      );
      expect(taken.placements).toEqual([]);
      expect(taken.projects).toEqual([]);
      expect(existsSync(join(site, ".claude", "skills", "docx"))).toBe(false);
      expect(readFileSync(theirs, "utf8")).toBe("theirs\n");
      expect(w.section("projects")).toEqual({});
      // The choice to keep was about that giving: given again, what stands is in the way.
      await client.call("addToProject", { projectId: "site", id: skill.id });
      expect(at(now(w, skill), "project:site:.agents/skills")).toMatchObject({
        state: "conflict",
        conflict: "file",
      });
      // And the library's can take its place, as anywhere else.
      await client.call("resolve", {
        id: skill.id,
        where: "project:site:.agents/skills",
        choice: "library",
      });
      expect(at(now(w, skill), "project:site:.agents/skills")).toMatchObject({
        state: "linked",
      });
      expect(w.backups()).toEqual([expect.stringMatching(/-project-docx$/u)]);
    }));

  it("follows the skill when it is renamed in the library, and goes when the skill is removed", async () =>
    on(async (w) => {
      const site = folder(join(w.dir, "site"));
      w.projects.push(project("site", site));
      const client = w.client();
      const skill = await add(w, "docx");
      await client.call("addToProject", { projectId: "site", id: skill.id });
      await client.call("save", {
        id: skill.id,
        text: "---\nname: pdf\n---\n# pdf\n",
      });
      expect(existsSync(join(site, ".claude", "skills", "docx"))).toBe(false);
      expect(existsSync(join(site, ".agents", "skills", "pdf"))).toBe(true);
      await client.call("remove", { id: skill.id });
      expect(readdirSync(join(site, ".claude", "skills"))).toEqual([]);
      expect(readdirSync(join(site, ".agents", "skills"))).toEqual([]);
    }));

  it("is not given to a project on another machine, nor to one that is not; and is said, not placed, when its folder is gone", async () =>
    on(async (w) => {
      const site = folder(join(w.dir, "site"));
      w.projects.push(
        project("site", site),
        project("far", "/on/another/machine", "some-ssh-host"),
      );
      const client = w.client();
      const skill = await add(w, "docx");
      expect(
        await refused(
          client.call("addToProject", { projectId: "far", id: skill.id }),
        ),
      ).toEqual({
        code: "remoteProject",
        message: expect.stringContaining("another machine"),
        params: { projectId: "far" },
        detail: undefined,
      });
      expect(
        (
          await refused(
            client.call("addToProject", { projectId: "nope", id: skill.id }),
          )
        ).code,
      ).toBe("unknown_project");
      expect(existsSync("/on/another/machine")).toBe(false);
      expect(now(w, skill).projects).toEqual([]);
      // A project whose folder the user took away: nothing is made in its place.
      await client.call("addToProject", { projectId: "site", id: skill.id });
      rmSync(site, { recursive: true });
      await client.call("setAgents", { id: skill.id, agents: [] });
      const after = now(w, skill);
      expect(after.placements.map((one) => one.state)).toEqual([
        "error",
        "error",
      ]);
      expect(expectPresent(after.placements[0]).detail).toMatch(
        /not a folder/u,
      );
      expect(existsSync(site)).toBe(false);
      await tick();
      expect(existsSync(site)).toBe(false);
    }));
});

describe("a skill ticked for an agent and given to a project", () => {
  it("is placed in both scopes, each where it is wanted", async () =>
    on(async (w) => {
      w.agents.push(agent("ada", "claude"));
      const site = folder(join(w.dir, "site"));
      w.projects.push(project("site", site));
      const client = w.client();
      const skill = await add(w, "docx");
      await client.call("setAgents", { id: skill.id, agents: ["ada"] });
      await client.call("addToProject", { projectId: "site", id: skill.id });
      expect(
        now(w, skill).placements.map((one) => [
          one.scope,
          one.where,
          one.agents,
        ]),
      ).toEqual([
        ["user", "user:claude", ["ada"]],
        ["project", "project:site:.claude/skills", []],
        ["project", "project:site:.agents/skills", []],
      ]);
      // Unticking the agent takes the user's placement only.
      await client.call("setAgents", { id: skill.id, agents: [] });
      expect(now(w, skill).placements.map((one) => one.scope)).toEqual([
        "project",
        "project",
      ]);
    }));
});
