/**
 * Token-efficient ARIA YAML snapshot builder with short `@eN` references,
 * interactive-only filtering, password-value redaction, strict node/character
 * budgets, and ordered LCS incremental delta computation.
 */

import {
  isRecord,
  readArray,
  readBoolean,
  readNumber,
  readRecord,
  readString,
} from "./json-guards";
import type { SnapshotOptions, SnapshotRefEntry } from "./types";

export const DEFAULT_MAX_SNAPSHOT_REFS = 500;
export const DEFAULT_MAX_SNAPSHOT_CHARS = 60_000;

export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
  "menubar",
  "file",
]);

const STRUCTURAL_NOISE_ROLES: ReadonlySet<string> = new Set([
  "none",
  "presentation",
  "generic",
  "InlineTextBox",
  "LineBreak",
  "LayoutTable",
  "LayoutTableRow",
  "LayoutTableCell",
]);

const IMPORTANT_PROPERTIES: ReadonlySet<string> = new Set([
  "level",
  "checked",
  "disabled",
  "expanded",
  "selected",
  "pressed",
  "focused",
  "required",
  "readonly",
  "invalid",
  "multiselectable",
  "modal",
  "haspopup",
  "protected",
]);

export interface RawAxNode {
  readonly nodeId: string;
  readonly ignored: boolean;
  readonly role: string;
  readonly name: string;
  readonly value?: string;
  readonly description?: string;
  readonly backendDOMNodeId?: number;
  readonly childIds: readonly string[];
  readonly properties: Readonly<Record<string, string | number | boolean>>;
}

export interface BuiltSnapshot {
  readonly yaml: string;
  readonly lines: readonly string[];
  readonly refs: readonly SnapshotRefEntry[];
  readonly isDelta: boolean;
  readonly changed: boolean;
  readonly truncated: boolean;
  readonly totalRefs: number;
  readonly charCount: number;
}

function readAxFieldValue(
  node: Readonly<Record<string, unknown>>,
  key: string,
): string | number | boolean | undefined {
  const field = readRecord(node, key);
  if (field === undefined) {
    return undefined;
  }
  const value = field.value;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  return undefined;
}

export function parseRawAxNodes(nodesArray: readonly unknown[]): RawAxNode[] {
  const parsed: RawAxNode[] = [];
  for (const item of nodesArray) {
    if (!isRecord(item)) {
      continue;
    }
    const nodeId = readString(item, "nodeId");
    if (nodeId === undefined) {
      continue;
    }
    const ignored = readBoolean(item, "ignored") ?? false;
    const rawRole = readAxFieldValue(item, "role");
    const role = typeof rawRole === "string" ? rawRole : "";
    const rawName = readAxFieldValue(item, "name");
    const name = typeof rawName === "string" ? rawName : "";
    const rawValue = readAxFieldValue(item, "value");
    const value = rawValue !== undefined ? String(rawValue) : undefined;
    const rawDescription = readAxFieldValue(item, "description");
    const description =
      typeof rawDescription === "string" && rawDescription.length > 0
        ? rawDescription
        : undefined;
    const backendDOMNodeId = readNumber(item, "backendDOMNodeId");

    const childIdsRaw = readArray(item, "childIds") ?? [];
    const childIds: string[] = [];
    for (const childId of childIdsRaw) {
      if (typeof childId === "string") {
        childIds.push(childId);
      }
    }

    const properties: Record<string, string | number | boolean> = {};
    const propsRaw = readArray(item, "properties") ?? [];
    for (const propItem of propsRaw) {
      if (!isRecord(propItem)) {
        continue;
      }
      const propName = readString(propItem, "name");
      if (propName === undefined || !IMPORTANT_PROPERTIES.has(propName)) {
        continue;
      }
      const propVal = readAxFieldValue(propItem, "value");
      if (propVal !== undefined) {
        properties[propName] = propVal;
      }
    }

    parsed.push({
      nodeId,
      ignored,
      role,
      name,
      ...(value !== undefined ? { value } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(backendDOMNodeId !== undefined ? { backendDOMNodeId } : {}),
      childIds,
      properties,
    });
  }
  return parsed;
}

function escapeQuoted(text: string): string {
  const collapsed = text.replaceAll(/\s+/gu, " ").trim();
  const clipped =
    collapsed.length > 200 ? `${collapsed.slice(0, 197)}...` : collapsed;
  return JSON.stringify(clipped);
}

function formatAttributes(node: RawAxNode, ref: string | undefined): string {
  const attrs: string[] = [];
  if (ref !== undefined) {
    attrs.push(`ref=${ref}`);
  }
  const isProtected = node.properties.protected === true;
  for (const [key, val] of Object.entries(node.properties)) {
    if (val === false || val === "false" || val === "none") {
      continue;
    }
    if (val === true) {
      attrs.push(key);
    } else {
      attrs.push(`${key}=${String(val)}`);
    }
  }
  if (!isProtected && node.value !== undefined && node.value.length > 0) {
    attrs.push(`value=${escapeQuoted(node.value)}`);
  }
  return attrs.length > 0 ? ` [${attrs.join(" ")}]` : "";
}

function isInteractiveRole(role: string): boolean {
  return INTERACTIVE_ROLES.has(role.toLowerCase());
}

function shouldEmitNode(node: RawAxNode, interactiveOnly: boolean): boolean {
  if (node.ignored) {
    return false;
  }
  if (node.role.length === 0) {
    return false;
  }
  if (interactiveOnly) {
    return isInteractiveRole(node.role);
  }
  if (STRUCTURAL_NOISE_ROLES.has(node.role)) {
    return false;
  }
  if (node.role === "StaticText") {
    return node.name.trim().length > 0;
  }
  return true;
}

export const LINE_DELTA_LCS_CELL_LIMIT = 250_000;

export interface LineDeltaResult {
  readonly lines: string[];
  readonly changed: boolean;
}

export interface InternedLinePair {
  readonly prevIds: Uint32Array;
  readonly currIds: Uint32Array;
  readonly uniquePrevCount: number;
}

/**
 * Maps exact-equal lines in `prevLines[prevStart..prevEnd)` to positive `u32` IDs (`1..U`),
 * and resolves `currLines[currStart..currEnd)` against the same map (`0` for lines absent from
 * `prev`, which can never match any `prevIds[i] >= 1`).
 */
export function internLineSlices(
  prevLines: readonly string[],
  prevStart: number,
  prevEnd: number,
  currLines: readonly string[],
  currStart: number,
  currEnd: number,
): InternedLinePair {
  const prevLen = prevEnd - prevStart;
  const currLen = currEnd - currStart;
  const prevIds = new Uint32Array(prevLen);
  const currIds = new Uint32Array(currLen);
  const byText = new Map<string, number>();
  let nextId = 1;

  for (let i = 0; i < prevLen; i += 1) {
    const text = prevLines[prevStart + i] ?? "";
    let id = byText.get(text);
    if (id === undefined) {
      id = nextId;
      nextId += 1;
      byText.set(text, id);
    }
    prevIds[i] = id;
  }

  for (let j = 0; j < currLen; j += 1) {
    const text = currLines[currStart + j] ?? "";
    currIds[j] = byText.get(text) ?? 0;
  }

  return {
    prevIds,
    currIds,
    uniquePrevCount: nextId - 1,
  };
}

/**
 * Pure numeric LCS edit-script kernel over pre-interned integer line IDs.
 *
 * Writes tagged `u32` edit operations into `outOps` (length `>= prevIds.length + currIds.length`):
 * - `(i << 1) | 0`: delete `prev[i]`
 * - `(j << 1) | 1`: insert `curr[j]`
 *
 * When `m * n > cellLimit`, emits all deletes followed by all inserts to bound memory.
 * On equal-length LCS ties (`dp[i + 1][j] >= dp[i][j + 1]`), deletion precedes insertion.
 */
export function computeLineDiffOps(
  prevIds: Uint32Array,
  currIds: Uint32Array,
  outOps: Uint32Array,
  cellLimit: number = LINE_DELTA_LCS_CELL_LIMIT,
): number {
  const m = prevIds.length;
  const n = currIds.length;
  let count = 0;

  if (m * n > cellLimit) {
    for (let i = 0; i < m; i += 1) {
      outOps[count] = i * 2;
      count += 1;
    }
    for (let j = 0; j < n; j += 1) {
      outOps[count] = j * 2 + 1;
      count += 1;
    }
    return count;
  }

  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i -= 1) {
    const prevId = prevIds[i];
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (prevId === currIds[j]) {
        dp[row + j] = (dp[nextRow + j + 1] ?? 0) + 1;
      } else {
        const down = dp[nextRow + j] ?? 0;
        const right = dp[row + j + 1] ?? 0;
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (prevIds[i] === currIds[j]) {
      i += 1;
      j += 1;
    } else if (
      (dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)
    ) {
      outOps[count] = i * 2;
      count += 1;
      i += 1;
    } else {
      outOps[count] = j * 2 + 1;
      count += 1;
      j += 1;
    }
  }
  while (i < m) {
    outOps[count] = i * 2;
    count += 1;
    i += 1;
  }
  while (j < n) {
    outOps[count] = j * 2 + 1;
    count += 1;
    j += 1;
  }

  return count;
}

/**
 * Computes an ordered line diff using trimmed-prefix/suffix LCS so both
 * insertions/deletions AND reorders are accurately represented.
 */
export function computeLineDelta(
  previousLines: readonly string[],
  currentLines: readonly string[],
): LineDeltaResult {
  // Trim identical prefix & suffix for fast O(diff^2) LCS.
  let prefix = 0;
  const minLen = Math.min(previousLines.length, currentLines.length);
  while (prefix < minLen && previousLines[prefix] === currentLines[prefix]) {
    prefix += 1;
  }
  let prevEnd = previousLines.length;
  let currEnd = currentLines.length;
  while (
    prevEnd > prefix &&
    currEnd > prefix &&
    previousLines[prevEnd - 1] === currentLines[currEnd - 1]
  ) {
    prevEnd -= 1;
    currEnd -= 1;
  }

  const m = prevEnd - prefix;
  const n = currEnd - prefix;
  if (m === 0 && n === 0) {
    return { lines: ["(no changes)"], changed: false };
  }

  // For pure insertions/deletions or very large changed regions, emit directly without DP.
  if (m === 0 || n === 0 || m * n > LINE_DELTA_LCS_CELL_LIMIT) {
    const out: string[] = [];
    for (let i = prefix; i < prevEnd; i += 1) {
      const removed = previousLines[i];
      if (removed !== undefined) {
        out.push(`- ${removed}`);
      }
    }
    for (let j = prefix; j < currEnd; j += 1) {
      const added = currentLines[j];
      if (added !== undefined) {
        out.push(`+ ${added}`);
      }
    }
    return { lines: out, changed: true };
  }

  const { prevIds, currIds } = internLineSlices(
    previousLines,
    prefix,
    prevEnd,
    currentLines,
    prefix,
    currEnd,
  );
  const outOps = new Uint32Array(m + n);
  const opCount = computeLineDiffOps(prevIds, currIds, outOps);
  const diffLines: string[] = [];

  for (let k = 0; k < opCount; k += 1) {
    const op = outOps[k];
    if (op === undefined) {
      continue;
    }
    const index = Math.floor(op / 2);
    if (op % 2 === 0) {
      const removed = previousLines[prefix + index];
      if (removed !== undefined) {
        diffLines.push(`- ${removed}`);
      }
    } else {
      const added = currentLines[prefix + index];
      if (added !== undefined) {
        diffLines.push(`+ ${added}`);
      }
    }
  }

  return { lines: diffLines, changed: true };
}

export function buildAriaSnapshot(
  nodes: readonly RawAxNode[],
  options: SnapshotOptions = {},
  context?: {
    readonly rootBackendNodeId?: number;
    readonly previousLines?: readonly string[] | null;
  },
): BuiltSnapshot {
  const interactiveOnly = options.interactive === true;
  const maxRefs = Math.max(
    1,
    Math.floor(options.maxRefs ?? DEFAULT_MAX_SNAPSHOT_REFS),
  );
  const maxChars = Math.max(
    128,
    Math.floor(options.maxChars ?? DEFAULT_MAX_SNAPSHOT_CHARS),
  );

  const byId = new Map<string, RawAxNode>();
  const referencedChildren = new Set<string>();
  for (const node of nodes) {
    byId.set(node.nodeId, node);
    for (const childId of node.childIds) {
      referencedChildren.add(childId);
    }
  }

  let roots: RawAxNode[] = [];
  if (context?.rootBackendNodeId !== undefined) {
    const scoped = nodes.find(
      (node) => node.backendDOMNodeId === context.rootBackendNodeId,
    );
    if (scoped !== undefined) {
      roots = [scoped];
    }
  } else {
    roots = nodes.filter((node) => !referencedChildren.has(node.nodeId));
    if (roots.length === 0 && nodes[0] !== undefined) {
      roots = [nodes[0]];
    }
  }

  const lines: string[] = [];
  const refs: SnapshotRefEntry[] = [];
  const visited = new Set<string>();
  let totalRefs = 0;
  let totalChars = 0;
  let truncated = false;

  const appendLine = (line: string): boolean => {
    const projected = totalChars + (lines.length > 0 ? 1 : 0) + line.length;
    if (projected > maxChars) {
      truncated = true;
      return false;
    }
    lines.push(line);
    totalChars = projected;
    return true;
  };

  const isTruncated = (): boolean => truncated;

  const visit = (node: RawAxNode, depth: number): void => {
    if (visited.has(node.nodeId)) {
      return;
    }
    visited.add(node.nodeId);

    const emit = shouldEmitNode(node, interactiveOnly);
    let nextDepth = depth;

    if (emit) {
      const interactive = isInteractiveRole(node.role);
      const isProtected = node.properties.protected === true;
      let ref: string | undefined = undefined;
      let pendingRefEntry: SnapshotRefEntry | undefined = undefined;
      if (interactive && node.backendDOMNodeId !== undefined) {
        totalRefs += 1;
        if (!isTruncated() && refs.length < maxRefs) {
          ref = `@e${String(refs.length + 1)}`;
          pendingRefEntry = {
            ref,
            backendDOMNodeId: node.backendDOMNodeId,
            role: node.role,
            name: node.name,
            ...(!isProtected && node.value !== undefined
              ? { value: node.value }
              : {}),
          };
        } else {
          truncated = true;
        }
      }

      if (!isTruncated()) {
        const indent = "  ".repeat(interactiveOnly ? 0 : depth);
        const roleLabel = node.role === "StaticText" ? "text" : node.role;
        const namePart =
          node.name.trim().length > 0 ? ` ${escapeQuoted(node.name)}` : "";
        const attrPart = formatAttributes(node, ref);
        const line = `${indent}- ${roleLabel}${namePart}${attrPart}`;
        if (appendLine(line)) {
          if (pendingRefEntry !== undefined) {
            refs.push(pendingRefEntry);
          }
          nextDepth = depth + 1;
        }
      }
    }

    for (const childId of node.childIds) {
      const child = byId.get(childId);
      if (child !== undefined) {
        visit(child, nextDepth);
      }
    }
  };

  for (const root of roots) {
    visit(root, 0);
  }

  const fullLines = lines;
  const previousLines = context?.previousLines;
  const shouldComputeDelta =
    options.delta === true &&
    previousLines !== undefined &&
    previousLines !== null;

  if (shouldComputeDelta) {
    const delta = computeLineDelta(previousLines, fullLines);
    let deltaText = delta.lines.join("\n");
    let deltaTruncated = truncated;
    if (deltaText.length > maxChars) {
      deltaText = `${deltaText.slice(0, Math.max(0, maxChars - 16))}\n... (truncated)`;
      deltaTruncated = true;
    }
    return {
      yaml: deltaText,
      lines: fullLines,
      refs,
      isDelta: true,
      changed: delta.changed,
      truncated: deltaTruncated,
      totalRefs,
      charCount: deltaText.length,
    };
  }

  const yaml = fullLines.join("\n");
  return {
    yaml,
    lines: fullLines,
    refs,
    isDelta: false,
    changed: true,
    truncated,
    totalRefs,
    charCount: yaml.length,
  };
}
