import { existsSync, globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));

export interface HostRegistrationSource {
  readonly file: string;
  readonly text: string;
}

interface BloodFnMatch {
  readonly file: string;
  readonly body: string;
}

interface BloodStateTarget {
  readonly target: string;
  readonly sections: readonly string[];
}

function sortStrings(values: Iterable<string>): string[] {
  const out: string[] = [];
  for (const item of values) {
    let pos = out.length;
    while (pos > 0 && (out[pos - 1] ?? "") > item) {
      out[pos] = out[pos - 1] ?? "";
      pos -= 1;
    }
    out[pos] = item;
  }
  return out;
}

function skipBalanced(
  text: string,
  openIdx: number,
  openCh: string,
  closeCh: string,
): number {
  let depth = 1;
  let idx = openIdx + 1;
  while (idx < text.length && depth > 0) {
    const ch = text[idx];
    if (ch === "/" && text[idx + 1] === "/") {
      while (idx < text.length && text[idx] !== "\n") {
        idx += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      idx += 1;
      while (idx < text.length && text[idx] !== quote) {
        if (text[idx] === "\\") {
          idx += 1;
        }
        idx += 1;
      }
      idx += 1;
      continue;
    }
    if (ch === openCh) {
      depth += 1;
    } else if (ch === closeCh) {
      depth -= 1;
    }
    idx += 1;
  }
  return idx;
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
}

function extractBloodFnBody(text: string, fnName: string): string | null {
  const pattern = new RegExp(
    `(?:^|\\n)(?:pub\\s+|priv\\s+)?fn\\s+${escapeRegExp(fnName)}\\s*\\(`,
    "u",
  );
  const match = pattern.exec(text);
  if (match === null) {
    return null;
  }
  let idx = skipBalanced(text, match.index + match[0].length - 1, "(", ")");
  while (idx < text.length) {
    const rest = text.slice(idx);
    const clause = /^\s*(?:needs|fails)\s*\{/u.exec(rest);
    if (clause !== null) {
      idx = skipBalanced(text, idx + clause[0].length - 1, "{", "}");
      continue;
    }
    if (text[idx] === "{") {
      const end = skipBalanced(text, idx, "{", "}");
      return text.slice(idx + 1, end - 1);
    }
    idx += 1;
  }
  return null;
}

function collectStrConsts(
  domainTexts: ReadonlyMap<string, string>,
): Map<string, string> {
  const consts = new Map<string, string>();
  const re =
    /(?:pub\s+|priv\s+)?const\s+([A-Z0-9_]+)\s*:\s*str\s*=\s*"([^"]+)"/gu;
  for (const text of domainTexts.values()) {
    for (const match of text.matchAll(re)) {
      const [, name = "", value = ""] = match;
      if (name !== "" && value !== "") {
        consts.set(name, value);
      }
    }
  }
  return consts;
}

function findBloodFn(
  domainTexts: ReadonlyMap<string, string>,
  fnName: string,
): BloodFnMatch | null {
  for (const [file, text] of domainTexts) {
    const body = extractBloodFnBody(text, fnName);
    if (body !== null) {
      return { file, body };
    }
  }
  return null;
}

function extractPairKeys(block: string, out: Set<string>): void {
  const pairRe = /\(\s*"([a-zA-Z0-9_]+)"\s*,/gu;
  for (const match of block.matchAll(pairRe)) {
    const [, key = ""] = match;
    if (key !== "") {
      out.add(key);
    }
  }
}

function extractSectionsFromBloodBody(
  body: string,
  domainTexts: ReadonlyMap<string, string>,
  depth = 0,
): string[] {
  if (depth > 3) {
    return [];
  }
  const sections = new Set<string>();
  const fromPairsRe = /WireTargetSnapshot\.from_pairs\(\s*\[/gu;
  for (const match of body.matchAll(fromPairsRe)) {
    const openIdx = match.index + match[0].length - 1;
    const endIdx = skipBalanced(body, openIdx, "[", "]");
    extractPairKeys(body.slice(openIdx + 1, endIdx - 1), sections);
  }
  const pairsDeclRe = /let\s+pairs\b[^=]*=\s*\[/gu;
  for (const match of body.matchAll(pairsDeclRe)) {
    const openIdx = match.index + match[0].length - 1;
    const endIdx = skipBalanced(body, openIdx, "[", "]");
    extractPairKeys(body.slice(openIdx + 1, endIdx - 1), sections);
  }
  const pushRe = /\bpairs\.push\(\s*\(\s*"([a-zA-Z0-9_]+)"\s*,/gu;
  for (const match of body.matchAll(pushRe)) {
    const [, key = ""] = match;
    if (key !== "") {
      sections.add(key);
    }
  }
  if (sections.size === 0) {
    const helperRe =
      /\b([a-zA-Z0-9_]*(?:project|snapshot)[a-zA-Z0-9_]*)\s*\(/gu;
    for (const match of body.matchAll(helperRe)) {
      const [, helperName = ""] = match;
      if (helperName === "") {
        continue;
      }
      const helper =
        findBloodFn(domainTexts, helperName) ??
        findBloodFn(domainTexts, `DomainPluginsManager.${helperName}`);
      if (helper !== null) {
        for (const key of extractSectionsFromBloodBody(
          helper.body,
          domainTexts,
          depth + 1,
        )) {
          sections.add(key);
        }
      }
    }
  }
  return sortStrings(sections);
}

function resolveLiteralOrConst(
  token: string,
  strConsts: ReadonlyMap<string, string>,
): string | null {
  const trimmed = token.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return strConsts.get(trimmed) ?? null;
}

function extractNegatedPrefixTargets(
  prefix: string,
  rest: string,
  domainTexts: ReadonlyMap<string, string>,
): BloodStateTarget[] {
  if (prefix === "sessions." && rest.includes(".nativeChild.")) {
    const out: BloodStateTarget[] = [];
    const ncHelper = findBloodFn(
      domainTexts,
      "domain_sess_project_native_child",
    );
    const sessHelper = findBloodFn(domainTexts, "domain_sess_project_session");
    if (ncHelper !== null) {
      out.push({
        target: "sessions.*.nativeChild.*",
        sections: extractSectionsFromBloodBody(ncHelper.body, domainTexts),
      });
    }
    if (sessHelper !== null) {
      out.push({
        target: "sessions.*",
        sections: extractSectionsFromBloodBody(sessHelper.body, domainTexts),
      });
    }
    return out;
  }
  const sections = extractSectionsFromBloodBody(rest, domainTexts);
  return sections.length > 0 ? [{ target: `${prefix}*`, sections }] : [];
}

function extractTargetsFromProjectState(
  body: string,
  domainTexts: ReadonlyMap<string, string>,
  strConsts: ReadonlyMap<string, string>,
): BloodStateTarget[] {
  const results: BloodStateTarget[] = [];
  let idx = 0;
  while (idx < body.length) {
    const ifMatch = /\bif\b/u.exec(body.slice(idx));
    if (ifMatch === null) {
      break;
    }
    const ifPos = idx + ifMatch.index;
    const bracePos = body.indexOf("{", ifPos);
    if (bracePos === -1) {
      break;
    }
    const cond = body.slice(ifPos + 2, bracePos).trim();
    const blockEnd = skipBalanced(body, bracePos, "{", "}");
    const block = body.slice(bracePos + 1, blockEnd - 1);
    idx = blockEnd;

    const neq = /^target\s*!=\s*"([^"]+)"$/u.exec(cond);
    if (neq !== null && block.includes("return .None")) {
      const [, name = ""] = neq;
      const sections = extractSectionsFromBloodBody(
        body.slice(blockEnd),
        domainTexts,
      );
      if (name !== "" && sections.length > 0) {
        results.push({ target: name, sections });
      }
      return results;
    }

    const notStarts =
      /^!(?:host_starts_with\(\s*target\s*,\s*([^)]+)\)|target\.starts_with\(\s*([^)]+)\)|reg_starts_with\(\s*target\s*,\s*([^)]+)\))/u.exec(
        cond,
      );
    const notStartsToken = notStarts?.[1] ?? notStarts?.[2] ?? notStarts?.[3];
    if (notStartsToken !== undefined && block.includes("return .None")) {
      const prefix = resolveLiteralOrConst(notStartsToken, strConsts);
      if (prefix !== null) {
        return extractNegatedPrefixTargets(
          prefix,
          body.slice(blockEnd),
          domainTexts,
        );
      }
    }

    const eq = /^target\s*==\s*"([^"]+)"$/u.exec(cond);
    if (eq !== null) {
      const [, name = ""] = eq;
      const sections = extractSectionsFromBloodBody(block, domainTexts);
      if (name !== "" && sections.length > 0) {
        results.push({ target: name, sections });
      }
      continue;
    }

    const starts =
      /^(?:host_starts_with\(\s*target\s*,\s*([^)]+)\)|target\.starts_with\(\s*([^)]+)\)|reg_starts_with\(\s*target\s*,\s*([^)]+)\))/u.exec(
        cond,
      );
    const startsToken = starts?.[1] ?? starts?.[2] ?? starts?.[3];
    if (startsToken !== undefined) {
      const prefix = resolveLiteralOrConst(startsToken, strConsts);
      if (prefix !== null) {
        const sections = extractSectionsFromBloodBody(block, domainTexts);
        if (sections.length > 0) {
          results.push({ target: `${prefix}*`, sections });
        }
      }
    }
  }
  return results;
}

/**
 * Scan Blood's canonical host registry (`native/server/host_registry.blood` + wired
 * `native/server/domain_*.blood` modules) and project its registered ops and state targets
 * into the `op(wire, ...)` / `publish(wire, ...)` AST surface verified by contract tests.
 */
export function bloodHostRegistrationSources(): HostRegistrationSource[] {
  const registryRel = "native/server/host_registry.blood";
  const registryPath = join(root, registryRel);
  if (!existsSync(registryPath)) {
    return [];
  }
  const registryText = readFileSync(registryPath, "utf8");
  const domainFiles = sortStrings(
    globSync("native/server/domain_*.blood", { cwd: root })
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => !file.endsWith("_tests.blood")),
  );
  const domainTexts = new Map<string, string>(
    domainFiles.map((file) => [file, readFileSync(join(root, file), "utf8")]),
  );
  const strConsts = collectStrConsts(domainTexts);

  const linesByFile = new Map<string, string[]>();
  const appendLine = (file: string, line: string): void => {
    const existing = linesByFile.get(file);
    if (existing !== undefined) {
      existing.push(line);
    } else {
      linesByFile.set(file, [line]);
    }
  };

  const opsRegistryBody = extractBloodFnBody(registryText, "host_registry_ops");
  if (opsRegistryBody !== null) {
    const opFnRe = /\b(domain_[a-z0-9_]+_ops)\s*\(/gu;
    const opHelperRe = /\b(domain_[a-z0-9_]+_ops_[a-z0-9_]+)\s*\(/gu;
    const opDescRe =
      /HostWireOpDesc\s*\{\s*name:\s*"([^"]+)",\s*target:\s*"([^"]+)",\s*action:\s*"([^"]+)"/gu;
    for (const match of opsRegistryBody.matchAll(opFnRe)) {
      const [, fnName = ""] = match;
      if (fnName === "") {
        continue;
      }
      const fnInfo = findBloodFn(domainTexts, fnName);
      if (fnInfo === null) {
        continue;
      }
      let emitted = 0;
      for (const opMatch of fnInfo.body.matchAll(opDescRe)) {
        const target = opMatch[2];
        const action = opMatch[3];
        if (target !== "" && action !== "") {
          appendLine(
            fnInfo.file,
            `op(wire, ${JSON.stringify(target)}, ${JSON.stringify(action)});`,
          );
          emitted += 1;
        }
      }
      if (emitted === 0) {
        for (const helperMatch of fnInfo.body.matchAll(opHelperRe)) {
          const [, helperName = ""] = helperMatch;
          if (helperName === "") {
            continue;
          }
          const helperInfo = findBloodFn(domainTexts, helperName);
          if (helperInfo === null) {
            continue;
          }
          for (const opMatch of helperInfo.body.matchAll(opDescRe)) {
            const target = opMatch[2];
            const action = opMatch[3];
            if (target !== "" && action !== "") {
              appendLine(
                helperInfo.file,
                `op(wire, ${JSON.stringify(target)}, ${JSON.stringify(action)});`,
              );
            }
          }
        }
      }
    }
  }

  const projRegistryBody = extractBloodFnBody(
    registryText,
    "host_registry_project_state",
  );
  if (projRegistryBody !== null) {
    const projFnRe = /\b(domain_[a-z0-9_]+_project_state)\s*\(/gu;
    const seenFns = new Set<string>();
    for (const match of projRegistryBody.matchAll(projFnRe)) {
      const [, fnName = ""] = match;
      if (fnName === "" || seenFns.has(fnName)) {
        continue;
      }
      seenFns.add(fnName);
      const fnInfo = findBloodFn(domainTexts, fnName);
      if (fnInfo === null) {
        continue;
      }
      for (const state of extractTargetsFromProjectState(
        fnInfo.body,
        domainTexts,
        strConsts,
      )) {
        const sectionProps = state.sections
          .map((section) => `${JSON.stringify(section)}: 0`)
          .join(", ");
        appendLine(
          fnInfo.file,
          `publish(wire, ${JSON.stringify(state.target)}, { ${sectionProps} });`,
        );
      }
    }
  }

  return [...linesByFile.entries()].map(([file, lines]) => ({
    file,
    text: `${lines.join("\n")}\n`,
  }));
}

/** Legacy TypeScript host + machine-library registration sources (pre-Phase 5). */
export function legacyHostRegistrationSources(): HostRegistrationSource[] {
  const files = globSync(
    ["apps/host/src/**/*.ts", "packages/machine-library/src/**/*.ts"],
    { cwd: root },
  );
  return files.map((file) => ({
    file: file.replaceAll("\\", "/"),
    text: readFileSync(join(root, file), "utf8"),
  }));
}

/**
 * Host registration sources validated by contract parity tests.
 *
 * Uses Blood's `native/server/host_registry.blood` whenever legacy `apps/host/src/product.ts`
 * has been deleted (Phase 5) or `YUKI_CONTRACT_HOST_SOURCE=blood` is set; otherwise validates
 * the legacy TypeScript host sources alongside Blood readiness.
 */
export function hostRegistrationSources(): HostRegistrationSource[] {
  const mode = process.env.YUKI_CONTRACT_HOST_SOURCE?.trim().toLowerCase();
  const legacyExists = existsSync(join(root, "apps/host/src/product.ts"));
  if (mode === "blood" || !legacyExists) {
    return bloodHostRegistrationSources();
  }
  return legacyHostRegistrationSources();
}
