import { expectPresent } from "../../../test/expect-present";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, it, expect } from "vitest";
import { workspaceFile, type WorkspaceOp } from "@yuki/reposcan/workspace-file";
import {
  workspaceFilesFs,
  walkProjectFiles,
} from "@yuki/reposcan/project-files";
import { TaskWorkspace } from "../src/tasks/task-workspace";
import { machineAt, type MachineDeps } from "../src/machine-work";

let root: string;
const chat = { conversationId: "chat" };
const file = "same.txt";
const path = (id: string) => join(root, id);
const at = (id: string) => join(path(id), file);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "workspace-edit-"));
  for (const id of ["project", "second", "home", "worktree"]) {
    mkdirSync(path(id));
    writeFileSync(at(id), "first\n");
  }
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function panel(
  ids = ["project", "second"],
  members = ["agent", "peer"],
  taskId?: string,
) {
  const deps = { primary: { id: "local" }, git: "git" } as MachineDeps;
  return new TaskWorkspace({
    primaryId: "local",
    machineOf: (id) => machineAt(id, deps),
    machineForAgent: (id) => (id === "remote" ? "other" : "local"),
    warn: () => {},
    projects: () =>
      ["project", "second", "home", "elsewhere"].map((id) => {
        const one = {
          id,
          machineId: id === "elsewhere" ? "other" : "local",
          path: path(id),
          git: true,
          position: 0,
          createdAt: 0,
          updatedAt: 0,
        };
        return {
          id,
          machineId: one.machineId,
          path: path(id),
          name: id,
          kind: id === "home" ? "agent_home" : "project",
          ownerAgentId: id === "home" ? "agent" : null,
          archived: false,
          description: "",
          directories: [one],
          primary: one,
          createdAt: 0,
          updatedAt: 0,
        };
      }),
    chat: () => ({
      directoryIds: ids,
      projectId: expectPresent(ids[0]),
      kind: "group",
      members,
      ...(taskId !== undefined && taskId !== "" ? { taskId } : {}),
    }),
    tasks: () => [
      {
        id: "task",
        projectId: "project",
        workspaceMode: "worktree",
        workspaces: [{ directoryId: "project", path: path("worktree") }],
      },
    ],
  });
}

it("keeps identical files separate across chat projects and task checkout", async () => {
  const api = panel();
  const fileState = await api.file(chat, file, "second");
  const version = expectPresent(fileState.edit).version;
  await expect(
    api.save(chat, file, version, "other", "project"),
  ).rejects.toMatchObject({ problem: { code: "file_changed" } });
  await api.save(chat, file, version, "second", "second");
  const task = await api.file("task", file);
  await api.save("task", file, expectPresent(task.edit).version, "task");
  expect(readFileSync(at("project"), "utf8")).toBe("first\n");
  expect(readFileSync(at("second"), "utf8")).toBe("second");
  expect(readFileSync(at("worktree"), "utf8")).toBe("task");
  await expect(api.file(chat, file, "home")).rejects.toThrow();
  await expect(api.status("task", "second")).rejects.toThrow();
  rmSync(path("worktree"), { recursive: true });
  await expect(api.status("task")).rejects.toMatchObject({
    problem: { code: "no_workspace" },
  });
});

it("checks agent_home membership, execution chats and machines", async () => {
  const api = panel(["home"], ["agent"]);
  expect((await api.status(chat)).isGit).toBe(false);
  const before = await api.file(chat, file);
  await expect(
    api.save(chat, file, expectPresent(before.edit).version, "\uFEFFtext"),
  ).rejects.toMatchObject({ problem: { code: "read_only" } });
  expect(readFileSync(at("home"), "utf8")).toBe("first\n");
  await api.save(chat, file, expectPresent(before.edit).version, "");
  expect(readFileSync(at("home"), "utf8")).toBe("");
  for (const denied of [
    panel(["home"]),
    panel(["home"], ["peer"]),
    panel(["project"], ["remote"]),
    panel(["project"], ["agent"], "task"),
  ]) {
    await expect(denied.file(chat, file)).rejects.toMatchObject({
      problem: { code: "no_workspace" },
    });
  }
  await expect(
    panel(["project", "elsewhere"]).status(chat, "elsewhere"),
  ).rejects.toThrow();
});

it("round trips UTF-8 BOM, CRLF and missing final newline; refuses partial or ambiguous text", async () => {
  const api = panel();
  writeFileSync(at("project"), "\uFEFFone\r\ntwo");
  const before = await api.file(chat, file);
  expect(before.edit?.finalNewline).toBe(false);
  await api.save(chat, file, expectPresent(before.edit).version, "一\n二");
  expect(readFileSync(at("project"), "utf8")).toBe("\uFEFF一\r\n二");
  for (const bytes of [
    "a\r\nb\n",
    "a\0b",
    Buffer.from([255]),
    "a".repeat(2001),
    "x\n".repeat(8001),
    "a".repeat(600_000),
  ]) {
    writeFileSync(at("project"), bytes);
    expect((await api.file(chat, file)).edit).toBeUndefined();
    await expect(
      api.save(chat, file, expectPresent(before.edit).version, "no"),
    ).rejects.toThrow();
  }
});

it("rejects an external write, a competing save and deletion without recreating the file", async () => {
  const api = panel();
  const before = await api.file(chat, file);
  writeFileSync(at("project"), "agent");
  await expect(
    api.save(chat, file, expectPresent(before.edit).version, "lost"),
  ).rejects.toMatchObject({ problem: { code: "file_changed" } });
  expect(readFileSync(at("project"), "utf8")).toBe("agent");
  const fileState = await api.file(chat, file);
  const ver = expectPresent(fileState.edit).version;
  const results = await Promise.allSettled(
    ["a", "b"].map((value) => api.save(chat, file, ver, value)),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const afterSave = await api.file(chat, file);
  const next = expectPresent(afterSave.edit).version;
  rmSync(at("project"));
  await expect(api.save(chat, file, next, "gone")).rejects.toThrow();
  expect((await api.file(chat, file)).kind).toBe("missing");
});

it("lists and edits only regular files under the root", async () => {
  const api = panel();
  symlinkSync(path("home"), join(path("project"), "linked"));
  symlinkSync(at("home"), join(path("project"), "alias"));
  expect((await api.tree(chat)).files).toEqual([file]);
  for (const name of [
    "alias",
    "linked/same.txt",
    "../home/same.txt",
    ".git/config",
  ]) {
    await expect(api.file(chat, name)).rejects.toMatchObject({
      problem: { code: "bad_path" },
    });
  }
});

it("refreshes HEAD-to-disk changes after a save including staged and new nested files", async () => {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: path("project") });
  git("init", "-q", "-b", "main");
  git("add", ".");
  expect((await panel().status(chat)).changes).toMatchObject([
    { change: "added", staged: true, plus: 1, minus: 0 },
  ]);
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "-qm",
    "base",
  );
  writeFileSync(at("project"), "staged\n");
  git("add", file);
  mkdirSync(join(path("project"), "src"));
  writeFileSync(join(path("project"), "src/new"), "hello");
  const api = panel();
  const base = await api.file(chat, file);
  await api.save(chat, file, expectPresent(base.edit).version, "saved\n");
  const status = await api.status(chat);
  expect(status.changes).toMatchObject([
    { staged: true, unstaged: true, plus: 1, minus: 1 },
    { path: "src/new", change: "untracked", plus: 1 },
  ]);
  expect((await api.diff(chat, file)).hunks[0]?.lines).toEqual([
    { kind: "del", text: "first" },
    { kind: "add", text: "saved" },
  ]);
  writeFileSync(at("project"), "first\n");
  expect(await api.diff(chat, file)).toMatchObject({
    hunks: [],
    plus: 0,
    minus: 0,
  });
});

it("routes a remote task's tree, read, save and stale version through the SSH machine", async () => {
  const calls: string[] = [];
  const deps = {
    primary: { id: "local" },
    ssh: {
      requireMachine: (machineId: string) => ({ machineId }),
      workspace: (id: string, op: WorkspaceOp) => {
        expect(id).toBe("ssh");
        expect(op.root).toBe(path("worktree"));
        const target =
          op.path !== undefined && op.path !== "" ? "file" : "root";
        calls.push(op.save ? "save" : target);
        return workspaceFile(op);
      },
      files: (id: string, dir: string, limit: number, confined: boolean) => {
        expect([id, dir, confined]).toEqual(["ssh", path("worktree"), true]);
        return walkProjectFiles(workspaceFilesFs, dir, limit);
      },
    },
  } as unknown as MachineDeps;
  const api = new TaskWorkspace({
    primaryId: "local",
    machineOf: (id) => machineAt(id, deps),
    warn: () => {},
    projects: () => [
      {
        id: "project",
        machineId: "ssh",
        path: path("project"),
        name: "project",
        kind: "project",
        archived: false,
        directories: [
          {
            id: "project",
            machineId: "ssh",
            path: path("project"),
            git: true,
            position: 0,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
        primary: {
          id: "project",
          machineId: "ssh",
          path: path("project"),
          git: true,
          position: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      },
    ],
    tasks: () => [
      {
        id: "task",
        projectId: "project",
        workspaceMode: "worktree",
        workspaces: [{ directoryId: "project", path: path("worktree") }],
      },
    ],
  });
  expect((await api.tree("task")).files).toEqual([file]);
  const { edit } = await api.file("task", file);
  await api.save("task", file, expectPresent(edit).version, "remote");
  await expect(
    api.save("task", file, expectPresent(edit).version, "stale"),
  ).rejects.toMatchObject({ problem: { code: "file_changed" } });
  expect(readFileSync(at("worktree"), "utf8")).toBe("remote");
  expect(readFileSync(at("project"), "utf8")).toBe("first\n");
  // `tree` probes root once; `file` and `save` validate root inside `workspaceFile` directly
  // without an extra remote round-trip.
  expect(calls).toEqual(["root", "file", "save", "save"]);
});

it("returns the task PNG pixels for a read-only preview", async () => {
  const data =
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGP8z8DAwMAAAAYIAQHLR3Z1AAAAAElFTkSuQmCC";
  writeFileSync(path("worktree/picker.png"), Buffer.from(data, "base64"));
  const api = panel();
  expect((await api.file("task", "picker.png")).image).toBeUndefined();
  const preview = await api.file("task", "picker.png", undefined, true);
  expect(preview).toMatchObject({
    kind: "binary",
    image: { mime: "image/png", width: 2, height: 1, data },
  });
  expect(preview.edit).toBeUndefined();
  await expect(
    api.save("task", "picker.png", "unknown", "changed"),
  ).rejects.toMatchObject({ problem: { code: "read_only" } });
  const read = (name: string) => api.file("task", name, undefined, true);
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    chmodSync(path("worktree/picker.png"), 0);
    await expect(read("picker.png")).rejects.toMatchObject({
      problem: { code: "file_io" },
    });
  }
  expect(await read("missing.png")).toMatchObject({ kind: "missing" });
  await expect(
    api.file("task", "picker.png", "second", true),
  ).rejects.toThrow();
  symlinkSync(path("worktree/picker.png"), path("worktree/link.png"));
  symlinkSync(path("project"), path("worktree/dir"));
  for (const name of [
    "link.png",
    "dir/picker.png",
    "../picker.png",
    ".git/picker.png",
  ]) {
    await expect(read(name)).rejects.toMatchObject({
      problem: { code: "bad_path" },
    });
  }
  writeFileSync(path("worktree/raw.bin"), Buffer.from(data, "base64"));
  expect(await read("raw.bin")).toEqual({
    path: "raw.bin",
    kind: "binary",
    lines: [],
    truncated: false,
  });
});

it("searches only visible workspace text and distinguishes definitions from references", async () => {
  const api = panel();
  const code = join(path("project"), "main.ts");
  writeFileSync(
    code,
    "\uFEFFexport function greet() {}\r\n// 👋 greet()\r\ngreetLonger();\r\n",
  );
  writeFileSync(join(path("project"), "bytes"), "greet\0");
  writeFileSync(at("second"), "greet()");
  symlinkSync(at("second"), join(path("project"), "outside"));
  const find = async (mode: "definition" | "references" | "text") =>
    api.search(chat, { query: "greet", mode }, "project");
  expect(await find("definition")).toEqual({
    matches: [
      {
        path: "main.ts",
        line: 1,
        column: 16,
        text: "export function greet() {}",
      },
    ],
    truncated: false,
  });
  expect(await find("references")).toEqual({
    matches: [{ path: "main.ts", line: 2, column: 6, text: "// 👋 greet()" }],
    truncated: false,
  });
  const text = await find("text");
  expect(text.matches.map((hit) => hit.line)).toEqual([1, 2, 3]);
  await expect(
    api.search(chat, { query: "greet", mode: "text" }, "home"),
  ).rejects.toThrow();
  await expect(api.search(chat, { query: "", mode: "text" })).rejects.toThrow();
  writeFileSync(code, "greet()\n".repeat(140));
  const many = await find("text");
  expect(many.truncated).toBe(true);
  expect(many.matches).toHaveLength(100);
});
