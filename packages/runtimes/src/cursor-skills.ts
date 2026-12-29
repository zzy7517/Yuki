/*
 * Local Cursor workspace & user skills directory discovery (no SDK import, no process spawn).
 * Reads only SKILL.md frontmatter metadata, never exposing body contents.
 */
import { isUtf8 } from "node:buffer";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type {
  AvailableInstallation,
  InventoryOptions,
  InventoryResult,
  SkillEntry,
} from "./contracts";

const SKILL_BRANDS = [
  ".cursor",
  ".claude",
  ".codex",
  ".grok",
  ".agents",
] as const;
const SKILL_BRANDS_SET = new Set<string>(SKILL_BRANDS);
const DIRECT_SKIP = new Set(["node_modules", "__pycache__", "dist", "build"]);
const CODEX_SKIP = new Set([
  "imagegen",
  "openai-docs",
  "opneai-docs",
  "plugin-creator",
  "skill-creator",
  "skill-installer",
]);

interface ScanState {
  partial: boolean;
  readonly signal: AbortSignal;
}

function within(root: string, target: string): boolean {
  const child = relative(root, target);
  return (
    child === "" ||
    (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child))
  );
}

function ignoredSkill(filePath: string): boolean {
  const parts = filePath.replaceAll("\\", "/").split("/");
  const root = parts.findIndex(
    (part, index) =>
      SKILL_BRANDS_SET.has(part) &&
      (parts[index + 1] === "skills" || parts[index + 1] === "skills-cursor"),
  );
  if (
    root !== -1 &&
    parts.slice(root + 2).some((part) => part.startsWith("."))
  ) {
    return true;
  }
  const codex = parts.lastIndexOf(".codex");
  return (
    codex !== -1 &&
    parts[codex + 1] === "skills" &&
    CODEX_SKIP.has(parts.at(-2) ?? "")
  );
}

function isMissingError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) {
    return false;
  }
  const code = error.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function canonical(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return target;
  }
}

async function directSkillFiles(
  root: string,
  scan: ScanState,
): Promise<string[]> {
  const pending: { directory: string; depth: number }[] = [
    { directory: root, depth: 0 },
  ];
  const seen = new Set<string>();
  const files: string[] = [];
  while (pending.length > 0) {
    scan.signal.throwIfAborted();
    const entry = pending.pop();
    if (entry === undefined || entry.depth > 10) {
      continue;
    }
    try {
      const resolvedDir = await realpath(entry.directory);
      if (seen.has(resolvedDir)) {
        continue;
      }
      seen.add(resolvedDir);
      for (const child of await readdir(entry.directory, {
        withFileTypes: true,
      })) {
        scan.signal.throwIfAborted();
        const childPath = join(entry.directory, child.name);
        const info = child.isSymbolicLink()
          ? await stat(childPath).catch(() => null)
          : child;
        if (
          info?.isDirectory() === true &&
          !child.name.startsWith(".") &&
          !DIRECT_SKIP.has(child.name)
        ) {
          pending.push({ directory: childPath, depth: entry.depth + 1 });
        }
        if (info?.isFile() === true && child.name === "SKILL.md") {
          files.push(childPath);
        }
      }
    } catch (error) {
      if (!isMissingError(error)) {
        scan.partial = true;
      }
    }
  }
  return files.toSorted((left, right) => left.localeCompare(right));
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function appendInlineSurfaces(raw: string, surfaces: string[]): void {
  const source =
    raw.startsWith("[") && raw.endsWith("]")
      ? raw.slice(1, -1).split(",")
      : unquoteYamlValue(raw).split(",");
  for (const part of source) {
    const entry = unquoteYamlValue(part);
    if (entry !== "") {
      surfaces.push(entry);
    }
  }
}

interface ParsedFrontmatter {
  readonly description?: string;
  readonly disableModelInvocation: boolean;
  readonly alwaysApply: boolean;
  readonly surfaces: readonly string[];
}

interface BlockScalarHeader {
  readonly style: ">" | "|";
  readonly chomp: "clip" | "strip" | "keep";
  readonly indent: number | null;
}

function parseBlockScalarHeader(val: string): BlockScalarHeader | null {
  const match = /^([>|])(?:([+-])([1-9])?|([1-9])([+-])?)?(?:\s+#.*)?$/u.exec(
    val,
  );
  if (match === null) {
    return null;
  }
  const style = match[1] === "|" ? "|" : ">";
  const chompFlag = match[2] ?? match[5];
  const indentFlag = match[3] ?? match[4];
  let chomp: BlockScalarHeader["chomp"] = "clip";
  if (chompFlag === "-") {
    chomp = "strip";
  } else if (chompFlag === "+") {
    chomp = "keep";
  }
  const indent = indentFlag === undefined ? null : Number(indentFlag);
  return { style, chomp, indent };
}

function formatBlockScalar(
  rawLines: readonly string[],
  header: BlockScalarHeader,
): string {
  let blockIndent = header.indent;
  if (blockIndent === null) {
    for (const line of rawLines) {
      if (line.trim() !== "") {
        blockIndent = line.length - line.trimStart().length;
        break;
      }
    }
  }
  const baseIndent = blockIndent ?? 0;
  let trailingEmpty = 0;
  let contentEnd = rawLines.length;
  while (contentEnd > 0 && (rawLines[contentEnd - 1] ?? "").trim() === "") {
    contentEnd -= 1;
    trailingEmpty += 1;
  }
  const contentLines = rawLines.slice(0, contentEnd).map((line) => {
    if (line.trim() === "") {
      return "";
    }
    return line.length >= baseIndent
      ? line.slice(baseIndent)
      : line.trimStart();
  });

  let body = "";
  if (header.style === "|") {
    body = contentLines.join("\n");
  } else {
    const parts: string[] = [];
    for (let index = 0; index < contentLines.length; index += 1) {
      const line = contentLines[index] ?? "";
      if (index === 0) {
        parts.push(line);
        continue;
      }
      const prev = contentLines[index - 1] ?? "";
      const currMoreIndented = line !== "" && /^\s/u.test(line);
      const prevMoreIndented = prev !== "" && /^\s/u.test(prev);
      if (line === "" || prev === "" || currMoreIndented || prevMoreIndented) {
        parts.push("\n", line);
      } else {
        parts.push(" ", line);
      }
    }
    body = parts.join("");
  }

  if (body === "") {
    return header.chomp === "keep" ? "\n".repeat(trailingEmpty) : "";
  }
  if (header.chomp === "strip") {
    return body;
  }
  if (header.chomp === "keep") {
    return `${body}${"\n".repeat(trailingEmpty + 1)}`;
  }
  return `${body}\n`;
}

function collectBlockScalar(
  lines: readonly string[],
  startIndex: number,
  header: BlockScalarHeader,
): { readonly value: string; readonly endIndex: number } {
  const scalarLines: string[] = [];
  let cursor = startIndex;
  while (cursor + 1 < lines.length) {
    const nextLine = lines[cursor + 1] ?? "";
    const nextIndent = nextLine.length - nextLine.trimStart().length;
    if (nextLine.trim() !== "" && nextIndent === 0) {
      break;
    }
    scalarLines.push(nextLine);
    cursor += 1;
  }
  return {
    value: formatBlockScalar(scalarLines, header),
    endIndex: cursor,
  };
}

function parseFrontmatter(text: string): ParsedFrontmatter {
  const normalized = text.replace(/^\uFEFF/u, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(normalized);
  if (match === null) {
    return { disableModelInvocation: false, alwaysApply: false, surfaces: [] };
  }
  const block = match[1] ?? "";
  const lines = block.split(/\r?\n/u);
  let description: string | null = null;
  let disableModelInvocation = false;
  let alwaysApply = false;
  const surfaces: string[] = [];
  let inMetadata = false;
  let inSurfacesList = false;

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0) {
      inMetadata = false;
      inSurfacesList = false;
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(rawLine);
      if (kv === null) {
        continue;
      }
      const key = kv[1] ?? "";
      const val = (kv[2] ?? "").trim();
      if (key === "description") {
        const header = parseBlockScalarHeader(val);
        if (header !== null) {
          const collected = collectBlockScalar(lines, index, header);
          description = collected.value;
          index = collected.endIndex;
        } else {
          description = unquoteYamlValue(val);
        }
      } else if (key === "disable-model-invocation") {
        disableModelInvocation = val === "true";
      } else if (key === "alwaysApply") {
        alwaysApply = val === "true";
      } else if (key === "metadata" && val === "") {
        inMetadata = true;
      }
      continue;
    }
    if (!inMetadata) {
      continue;
    }
    if (inSurfacesList) {
      const item = /^\s*-\s+(.+)$/u.exec(rawLine);
      if (item !== null) {
        const entry = unquoteYamlValue(item[1] ?? "");
        if (entry !== "") {
          surfaces.push(entry);
        }
        continue;
      }
      inSurfacesList = false;
    }
    const nested = /^\s+surfaces\s*:\s*(.*)$/u.exec(rawLine);
    if (nested === null) {
      continue;
    }
    const val = (nested[1] ?? "").trim();
    if (val === "") {
      inSurfacesList = true;
    } else {
      appendInlineSurfaces(val, surfaces);
    }
  }

  return {
    ...(description === null ? {} : { description }),
    disableModelInvocation,
    alwaysApply,
    surfaces,
  };
}

function descriptionText(value: string | undefined): string {
  if (value === undefined) {
    return "";
  }
  const boundary = value.codePointAt(1535) ?? 0;
  return value.slice(0, boundary > 65_535 ? 1535 : 1536);
}

async function skillMetadata(
  filePath: string,
  scan: ScanState,
): Promise<Omit<SkillEntry, "source" | "scope"> | null | undefined> {
  scan.signal.throwIfAborted();
  try {
    const bytes = await readFile(filePath, { signal: scan.signal });
    if (!isUtf8(bytes) || bytes.includes(0)) {
      scan.partial = true;
      return null;
    }
    const parsed = parseFrontmatter(bytes.toString("utf8"));
    if (
      (parsed.surfaces.length > 0 && !parsed.surfaces.includes("sdk")) ||
      parsed.alwaysApply
    ) {
      return undefined;
    }
    const description = descriptionText(parsed.description);
    if (description.length === 0 && !parsed.disableModelInvocation) {
      scan.partial = true;
      return null;
    }
    return {
      name: basename(dirname(filePath)),
      path: filePath,
      description,
      disableModelInvocation: parsed.disableModelInvocation,
    };
  } catch {
    scan.partial = true;
    return null;
  }
}

function skillIdentity(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/");
  for (const brand of SKILL_BRANDS) {
    const offset = normalized.toLowerCase().indexOf(`/${brand}/`);
    if (offset !== -1) {
      return `${normalized.slice(0, offset)}::${normalized.slice(offset + brand.length + 2)}`;
    }
  }
  return filePath;
}

function applyOverlay(overlay: InventoryOptions["env"]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(overlay ?? {})) {
    if (value === null) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

/** Discover workspace and user Cursor skills from SKILL.md frontmatter only. */
export async function cursorSkills(
  _installation: AvailableInstallation,
  options: InventoryOptions = {},
): Promise<InventoryResult<SkillEntry>> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = applyOverlay(options.env);
  const home =
    (env.HOME !== undefined && env.HOME !== "" ? env.HOME : undefined) ??
    (env.USERPROFILE !== undefined && env.USERPROFILE !== ""
      ? env.USERPROFILE
      : undefined) ??
    homedir();
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs;
  const timer =
    timeoutMs !== undefined && timeoutMs > 0
      ? setTimeout(() => {
          controller.abort();
        }, timeoutMs)
      : undefined;
  timer?.unref();

  try {
    const scan: ScanState = { partial: false, signal: controller.signal };
    const roots = [
      join(cwd, ".cursor", "rules"),
      ...SKILL_BRANDS.map((brand) => join(cwd, brand, "skills")),
      ...SKILL_BRANDS.map((brand) => join(home, brand, "skills")),
    ];
    const files: string[] = [];
    for (const root of roots) {
      files.push(...(await directSkillFiles(root, scan)));
    }
    const realCwd = await canonical(cwd);
    const realHome = await canonical(home);
    const managed = await canonical(join(home, ".cursor", "skills-cursor"));
    const seenPaths = new Set<string>();
    const seenKeys = new Set<string>();
    const items: SkillEntry[] = [];

    for (const filePath of files) {
      scan.signal.throwIfAborted();
      if (ignoredSkill(filePath)) {
        continue;
      }
      const real = await canonical(filePath);
      if (seenPaths.has(real)) {
        continue;
      }
      seenPaths.add(real);
      if (
        (!within(realCwd, real) && !within(realHome, real)) ||
        within(managed, real)
      ) {
        continue;
      }
      const key = skillIdentity(filePath);
      if (seenKeys.has(key)) {
        continue;
      }
      const item = await skillMetadata(filePath, scan);
      if (item === undefined) {
        continue;
      }
      seenKeys.add(key);
      if (item === null) {
        continue;
      }
      const user = SKILL_BRANDS.some((brand) =>
        within(join(home, brand, "skills"), filePath),
      );
      items.push({
        ...item,
        source: user ? "user" : "workspace",
        scope: user ? "user" : "project",
      });
    }

    return {
      kind: "ok",
      scope: { kind: "workspace", cwd },
      observedAt: new Date().toISOString(),
      view: "discovered",
      items: items.toSorted(
        (left, right) =>
          Number(left.scope === "project") - Number(right.scope === "project"),
      ),
      partial: scan.partial,
    };
  } catch (error) {
    if (controller.signal.aborted) {
      return {
        kind: "unavailable",
        code: "timeout",
        reason: "Skill discovery timed out",
      };
    }
    return {
      kind: "unavailable",
      code: "query_failed",
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
