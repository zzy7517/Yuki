/*
 * Places over the wire: the machine's directories as the machine answers them, with what is the
 * host's added: which are projects, which were used lately, and a clone from a URL, whose
 * progress is published until it is done. The repository cloned is real git, in a temporary
 * directory.
 */
import { expectPresent } from "../../../test/expect-present";
import type {
  CloneView,
  MachinePlaceResults,
  PlacesResults,
  RecentPlace,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Places as MachinePlaces } from "@yuki/places";
import { section, until } from "./client";
import { CLAUDE, World, registryOf, refused } from "./world";

describe("places", () => {
  it("rejects mismatched results before using a machine path or its entries", async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    const serve = vi.spyOn(MachinePlaces.prototype, "serve");
    try {
      const ref = { path: world.dataDir, display: "~" };
      serve.mockResolvedValueOnce({ ok: true, value: ref });
      await refused(
        world.call("places", "resolve", { path: ref.path }),
        "other",
      );
      serve.mockResolvedValueOnce({
        ok: true,
        value: {
          ...ref,
          parent: null,
          crumbs: [],
          drives: [],
          truncated: false,
          entries: [
            { ...ref, name: "bad", git: "no", hidden: false, projectId: null },
          ],
        },
      });
      await refused(world.call("places", "list", { path: ref.path }), "other");
      await expect(
        world.call("places", "resolve", { path: ref.path }),
      ).resolves.toMatchObject({ directory: true, exists: true });
    } finally {
      serve.mockRestore();
      await world.stop();
    }
  });

  it("lists, searches and makes directories on this machine, and says which are projects", async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    try {
      const caps = await world.call<PlacesResults["capabilities"]>(
        "places",
        "capabilities",
        {},
      );
      expect(caps).toMatchObject({ mkdir: true, flavor: "posix" });
      expect(caps.home).toBeTruthy();
      // Where a clone goes when nothing else was chosen is the host's to say, of any machine the
      // same: the home, shown as `~`.
      expect(caps.cloneParent).toEqual({ path: caps.home, display: "~" });
      // What git and gh can do is answered from the machine, not assumed.
      expect(typeof caps.git).toBe("boolean");
      expect(["ready", "signed_out", "missing"]).toContain(caps.gh);

      // A typed path is read by the machine's rules: `~` is the home.
      const home = await world.call<MachinePlaceResults["resolve"]>(
        "places",
        "resolve",
        { path: "~" },
      );
      expect(home).toMatchObject({
        path: caps.home,
        exists: true,
        directory: true,
      });
      const missing = await world.call<MachinePlaceResults["resolve"]>(
        "places",
        "resolve",
        {
          path: join(world.dataDir, "not-there"),
        },
      );
      expect(missing).toMatchObject({ exists: false });
      await refused(
        world.call("places", "list", {
          path: join(world.dataDir, "not-there"),
        }),
        "not_found",
      );

      // One level of a directory: only directories, with the project there when there is one.
      mkdirSync(join(world.dataDir, "code", "alpha"), { recursive: true });
      mkdirSync(join(world.dataDir, "code", "beta"));
      const { project } = await world.project(
        join(world.dataDir, "code", "alpha"),
      );
      const listed = await world.call<MachinePlaceResults["list"]>(
        "places",
        "list",
        {
          path: join(world.dataDir, "code"),
        },
      );
      expect(
        listed.entries.map((entry) => [entry.name, entry.projectId]),
      ).toEqual([
        ["alpha", project.id],
        ["beta", null],
      ]);
      expect(listed.crumbs.at(-1)?.name).toBe("code");
      // A typed path is searched where it points: the directories beside where it ends, whose
      // names match its last part, with the same said of them.
      const found = await world.call<MachinePlaceResults["search"]>(
        "places",
        "search",
        {
          query: join(world.dataDir, "code", "al"),
          limit: 50,
        },
      );
      const hit = found.matches.find((match) => match.name === "alpha");
      expect(hit).toMatchObject({
        path: join(world.dataDir, "code", "alpha"),
        projectId: project.id,
      });
      expect(found.truncated).toBe(false);

      // A new directory inside one that is there; a name that is not a name is refused.
      const made = await world.call<MachinePlaceResults["mkdir"]>(
        "places",
        "mkdir",
        {
          parent: join(world.dataDir, "code"),
          name: "gamma",
        },
      );
      expect(made.path).toBe(join(world.dataDir, "code", "gamma"));
      await refused(
        world.call("places", "mkdir", {
          parent: join(world.dataDir, "code"),
          name: "gamma",
        }),
        "exists",
      );
      await refused(
        world.call("places", "mkdir", {
          parent: join(world.dataDir, "code"),
          name: "a/b",
        }),
        "invalid",
      );
    } finally {
      await world.stop();
    }
  });

  it("names the files beside the directories when asked, after them, and a file is never a project", async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    try {
      const code = join(world.dataDir, "code");
      mkdirSync(join(code, "alpha"), { recursive: true });
      mkdirSync(join(code, "beta"));
      writeFileSync(join(code, "readme.md"), "# Code\n");
      writeFileSync(join(code, ".env.local"), "A=1\n");
      // A link to a file is a file; a project is made of a directory that is then a file.
      symlinkSync(join(code, "readme.md"), join(code, "link.md"));
      const { project } = await world.project(join(code, "alpha"));
      rmSync(join(code, "alpha"), { recursive: true });
      writeFileSync(join(code, "alpha"), "not a directory any more\n");
      // Without `files`, a file is not listed, and the listing is as it was.
      const directories = await world.call<MachinePlaceResults["list"]>(
        "places",
        "list",
        { path: code },
      );
      expect(
        directories.entries.map((entry) => [entry.name, entry.kind]),
      ).toEqual([["beta", undefined]]);
      // With `files`: the directories first, then the files by name.
      const listed = await world.call<MachinePlaceResults["list"]>(
        "places",
        "list",
        { path: code, files: true },
      );
      expect(
        listed.entries.map((entry) => [
          entry.name,
          entry.kind,
          entry.git,
          entry.hidden,
          entry.projectId,
        ]),
      ).toEqual([
        ["beta", undefined, false, false, null],
        [".env.local", "file", false, true, null],
        // What was a project's path is a file: a page is not offered it as one.
        ["alpha", "file", false, false, null],
        ["link.md", "file", false, false, null],
        ["readme.md", "file", false, false, null],
      ]);
      expect(listed.truncated).toBe(false);
      expect(listed.crumbs.at(-1)?.name).toBe("code");
      // A directory that is a project still says so.
      mkdirSync(join(code, "gamma"), { recursive: true });
      const made = await world.project(join(code, "gamma"));
      const withProject = await world.call<MachinePlaceResults["list"]>(
        "places",
        "list",
        { path: code, files: true },
      );
      expect(
        withProject.entries.map((entry) => [entry.name, entry.projectId]),
      ).toEqual([
        ["beta", null],
        ["gamma", made.project.id],
        [".env.local", null],
        ["alpha", null],
        ["link.md", null],
        ["readme.md", null],
      ]);
      expect(
        world.projects().find((one) => one.id === project.id),
      ).toBeDefined();
    } finally {
      await world.stop();
    }
  });

  it("says a failure of a place on this machine as it always did: the code, and what the filesystem said in the detail", async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    try {
      // Each op is the machine's answer to the same op the remote program answers
      // (`MachinePlaceOp`), and a failure comes back as the error thrown here: a path the places
      // have a word for is that word, and one they have not is `other` with the filesystem's own.
      await expect(
        world.call("places", "resolve", { path: "relative/nothing" }),
      ).rejects.toMatchObject({
        message: "places: not_absolute",
        problem: { code: "not_absolute" },
      });
      const tooLong = world.call("places", "resolve", {
        path: `/${"a".repeat(300)}`,
      });
      await expect(tooLong).rejects.toMatchObject({
        problem: { code: "other" },
      });
      await expect(tooLong).rejects.toHaveProperty(
        "message",
        expect.stringMatching(/^places: other: ENAMETOOLONG/u),
      );
      await expect(tooLong).rejects.toHaveProperty(
        "problem.params.detail",
        expect.stringContaining("ENAMETOOLONG"),
      );
      await expect(
        world.call("places", "mkdir", {
          parent: world.dataDir,
          name: "a/b",
        }),
      ).rejects.toMatchObject({
        message: "places: invalid",
        problem: { code: "invalid" },
      });
    } finally {
      await world.stop();
    }
  });

  it("clones a repository from a URL into the parent asked for, and says when that is taken", async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    try {
      // A repository to clone: a bare one beside the data, with a commit in it.
      const origin = join(world.dataDir, "remotes", "toolkit.git");
      const source = join(world.dataDir, "remotes", "source");
      const who = [
        "-c",
        "user.name=Tests",
        "-c",
        "user.email=tests@example.invalid",
      ];
      mkdirSync(source, { recursive: true });
      writeFileSync(join(source, "README.md"), "# Toolkit\n");
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...who, ...args], { encoding: "utf8" });
      git(source, "init", "--quiet", "-b", "main");
      git(source, "add", ".");
      git(source, "commit", "--quiet", "-m", "First");
      git(world.dataDir, "clone", "--quiet", "--bare", source, origin);
      const parent = join(world.dataDir, "clones");
      mkdirSync(parent);

      const started = await world.call<PlacesResults["clone"]>(
        "places",
        "clone",
        { url: `file://${origin}`, parent },
      );
      expect(started.clone).toMatchObject({
        status: "running",
        repo: `file://${origin}`,
        target: { path: join(parent, "toolkit") },
      });
      // Its end is published with the places, and it is kept there a moment for a page to see.
      const clones = () =>
        section<CloneView[]>(world.client, "places", "clones") ?? [];
      await until(
        () =>
          clones().some(
            (one) => one.id === started.clone.id && one.status !== "running",
          ),
        "the clone to end",
      );
      const ended = expectPresent(
        clones().find((one) => one.id === started.clone.id),
      );
      expect(ended.status).toBe("done");
      expect(ended.failure).toBeNull();
      expect(existsSync(join(parent, "toolkit", "README.md"))).toBe(true);
      expect(
        git(join(parent, "toolkit"), "log", "--format=%s", "-1").trim(),
      ).toBe("First");
      // The directory it would go into is taken: said by the call, before anything is run.
      await refused(
        world.call("places", "clone", { url: `file://${origin}`, parent }),
        "exists",
      );
    } finally {
      await world.stop();
    }
  });

  it("refuses a clone whose name is not one folder's, and a URL git would run a program for", async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    try {
      const parent = join(world.dataDir, "clones");
      mkdirSync(parent, { recursive: true });
      // The name asked for is one folder inside the parent: never a way out of it.
      for (const name of ["../out", "a/b", String.raw`a\b`, "..", "."]) {
        await refused(
          world.call("places", "clone", {
            url: "https://example.com/a/toolkit.git",
            parent,
            name,
          }),
          "invalid",
        );
      }
      expect(existsSync(join(world.dataDir, "out"))).toBe(false);
      // A remote helper is no repository: git would be told to run a program.
      await refused(
        world.call("places", "clone", { url: "ext::sh -c id", parent }),
        "invalid",
      );
      // Nothing ran, and no clone is shown.
      expect(readdirSync(parent)).toEqual([]);
      expect(
        section<CloneView[]>(world.client, "places", "clones") ?? [],
      ).toEqual([]);
    } finally {
      await world.stop();
    }
  });

  it("keeps the directories used lately, most recent first, as the host is told of them", async () => {
    const world = await World.start({ runtimes: registryOf(CLAUDE) });
    try {
      const a = join(world.dataDir, "a");
      const b = join(world.dataDir, "b");
      mkdirSync(a);
      mkdirSync(b);
      const recent = () =>
        section<RecentPlace[]>(world.client, "places", "recent") ?? [];
      // Nothing was used yet: nothing is recent.
      await until(
        () => (world.client.state().targets.places?.version ?? 0) > 0,
        "places to be followed",
      );
      expect(recent()).toEqual([]);

      mkdirSync(join(world.dataDir, "c"));
      const { project } = await world.project(a);
      await world.call("places", "remember", { path: a });
      await world.call("places", "remember", { path: b });
      // Using `a` again puts it first.
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      await world.call("places", "remember", { path: a });
      const kept = recent();
      expect(kept.map((one) => one.path)).toEqual([a, b]);
      expect(kept[0]).toMatchObject({
        projectId: project.id,
        machineId: expectPresent(kept[0]).machineId,
      });
      expect(expectPresent(kept[0]).parent?.path).toBe(world.dataDir);
      expect(expectPresent(kept[0]).usedAt).toBeGreaterThanOrEqual(
        expectPresent(kept[1]).usedAt,
      );
      // A project made but never used here still counts, from when it was made.
      const { project: later } = await world.project(join(world.dataDir, "c"));
      expect(recent().map((one) => one.path)).toContain(
        join(world.dataDir, "c"),
      );
      expect(
        recent().find((one) => one.path === join(world.dataDir, "c"))
          ?.projectId,
      ).toBe(later.id);
    } finally {
      await world.stop();
    }
  });
});
