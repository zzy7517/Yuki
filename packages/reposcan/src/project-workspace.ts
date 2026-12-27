import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readlink,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, isAbsolute, join, normalize } from "node:path";

export interface ProjectWorkspace {
  cwd: string;
  links: { name: string; path: string }[];
}

const guide = `# Project workspace

Each linked directory points to the original files. Edits affect the original immediately.
Work inside the relevant directory and follow its local instructions. Check each repository's
branch and status separately. Keep the workspace root for navigation.
`;

function exists(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

async function ensureDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!exists(error)) {
      throw error;
    }
    const found = await lstat(path);
    if (!found.isDirectory()) {
      throw error;
    }
  }
}

// Sort before allocating aliases so reordering a project cannot swap two checkouts.
// Avoid special files like .git, .cursor and AGENTS.md even on case-insensitive volumes.
function aliases(paths: string[]): { name: string; path: string }[] {
  const used = new Set(["agents.md"]);
  return paths.map((path) => {
    const base = Array.from(basename(path).normalize("NFC"), (char) =>
      (char.codePointAt(0) ?? 0) < 32 ? "_" : char,
    ).join("");
    const stem =
      !base || base.startsWith(".") || Buffer.byteLength(base) > 220
        ? "folder"
        : base;
    let name = stem;
    for (let i = 2; used.has(name.toLowerCase()); i++) {
      name = `${stem}-${i}`;
    }
    used.add(name.toLowerCase());
    return { name, path };
  });
}

/** Prepare on the machine that owns the files. A different set of folders gets a
 * different cwd, so we never have to repoint or unlink a live session's paths. */
export async function prepareProjectWorkspace(
  dataDir: string,
  projectId: string,
  directories: readonly string[],
): Promise<ProjectWorkspace> {
  const paths = [...new Set(directories)].sort();
  if (
    !projectId ||
    paths.length < 2 ||
    !paths.every((path) => isAbsolute(path))
  ) {
    throw new Error(
      "A project workspace needs distinct absolute directory paths.",
    );
  }
  const key = createHash("sha256")
    .update(JSON.stringify([projectId, paths]))
    .digest("hex")
    .slice(0, 24);
  const root = join(dataDir, "projects");
  const cwd = join(root, key);
  const links = aliases(paths);
  await ensureDirectory(root);
  await ensureDirectory(cwd);
  for (const { name, path } of links) {
    const found = await stat(path);
    if (!found.isDirectory()) {
      throw new Error(`Not a directory: ${path}`);
    }
    const entry = join(cwd, name);
    try {
      await symlink(
        path,
        entry,
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (error) {
      if (!exists(error)) {
        throw error;
      }
      if (
        !(await lstat(entry)).isSymbolicLink() ||
        normalize(await readlink(entry)) !== normalize(path)
      ) {
        throw new Error(`Project workspace entry already in use: ${entry}`);
      }
    }
  }
  const instructions = join(cwd, "AGENTS.md");
  try {
    await writeFile(instructions, guide, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!exists(error)) {
      throw error;
    }
    const found = await lstat(instructions);
    if (!found.isFile()) {
      throw error;
    }
  }
  return { cwd, links };
}
