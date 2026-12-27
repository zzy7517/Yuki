import { expectPresent } from "../../../test/expect-present";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { prepareProjectWorkspace } from "../src/project-workspace";

const roots: string[] = [];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "yuki-workspace-"));
  roots.push(home);
  const folders = [
    "apps/web",
    "vendor/Web",
    "lib/web",
    "docs/AGENTS.md",
    "demo/.git",
  ].map((name) => {
    const path = join(home, name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "state.txt"), name);
    return path;
  });
  const data = join(home, "data");
  mkdirSync(data);
  return {
    home,
    data,
    folders,
    open: (dirs = folders, id = "p") => prepareProjectWorkspace(data, id, dirs),
  };
}
afterEach(() => {
  for (const home of roots.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});

it("reuses a workspace across concurrent opens and reorders without mixing same-name checkouts", async () => {
  const { folders, open } = fixture();
  const [one, two] = await Promise.all([open(), open([...folders].reverse())]);
  expect(one).toEqual(two);
  expect(new Set(one.links.map((link) => link.name.toLowerCase())).size).toBe(
    folders.length,
  );
  for (const { name, path } of one.links) {
    expect(name.startsWith(".")).toBe(false);
    expect(realpathSync(join(one.cwd, name))).toBe(realpathSync(path));
  }
  const guide = join(one.cwd, "AGENTS.md");
  expect(readFileSync(guide, "utf8")).toContain("original");
  writeFileSync(guide, "user instructions");
  const link = expectPresent(one.links[0]);
  writeFileSync(join(one.cwd, link.name, "state.txt"), "in progress");
  expect(readFileSync(join(link.path, "state.txt"), "utf8")).toBe(
    "in progress",
  );
  unlinkSync(join(one.cwd, link.name));
  expect(await open()).toEqual(one);
  expect(readFileSync(guide, "utf8")).toBe("user instructions");
  expect(realpathSync(join(one.cwd, link.name))).toBe(realpathSync(link.path));
});

it("isolates projects and changed directory sets without repointing a live workspace", async () => {
  const { folders, open } = fixture();
  const before = await open();
  const after = await open(folders.slice(1));
  expect(after.cwd).not.toBe(before.cwd);
  expect(after.links.map((link) => link.path)).not.toContain(folders[0]);
  expect((await open(folders, "other")).cwd).not.toBe(before.cwd);
  for (const { name, path } of before.links) {
    expect(realpathSync(join(before.cwd, name))).toBe(realpathSync(path));
  }
});

it("leaves collisions and mismatched links untouched and refuses redirected workspace roots", async () => {
  const { open, data, home } = fixture();
  const { cwd, links } = await open();
  const entry = join(cwd, expectPresent(links[0]).name);
  unlinkSync(entry);
  writeFileSync(entry, "local file");
  await expect(open()).rejects.toThrow("already in use");
  expect(readFileSync(entry, "utf8")).toBe("local file");
  unlinkSync(entry);
  symlinkSync(
    expectPresent(links[1]).path,
    entry,
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(open()).rejects.toThrow("already in use");
  expect(realpathSync(entry)).toBe(realpathSync(expectPresent(links[1]).path));
  const sibling = join(home, "fresh");
  mkdirSync(sibling);
  symlinkSync(
    data,
    join(sibling, "projects"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(
    prepareProjectWorkspace(
      sibling,
      "test",
      links.map((link) => link.path),
    ),
  ).rejects.toThrow();
});
