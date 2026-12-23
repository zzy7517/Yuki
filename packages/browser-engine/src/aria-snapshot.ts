/**
 * Token-efficient ARIA YAML snapshot builder with short `@eN` references,
 * interactive-only filtering, strict node/character budgets, and incremental
 * delta computation against the previous snapshot.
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
  if (node.value !== undefined && node.value.length > 0) {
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

function computeLineDelta(
  previousLines: readonly string[],
  currentLines: readonly string[],
): { readonly lines: string[]; readonly changed: boolean } {
  if (
    previousLines.length === currentLines.length &&
    previousLines.every((line, idx) => line === currentLines[idx])
  ) {
    return { lines: ["(no changes)"], changed: false };
  }

  // Build frequency maps / LCS-like ordered diff over normalized lines.
  const prevCounts = new Map<string, number>();
  for (const line of previousLines) {
    prevCounts.set(line, (prevCounts.get(line) ?? 0) + 1);
  }
  const currCounts = new Map<string, number>();
  for (const line of currentLines) {
    currCounts.set(line, (currCounts.get(line) ?? 0) + 1);
  }

  const diffLines: string[] = [];
  const consumedPrev = new Map<string, number>();
  for (const line of previousLines) {
    const remaining = currCounts.get(line) ?? 0;
    const seen = consumedPrev.get(line) ?? 0;
    if (seen < remaining) {
      consumedPrev.set(line, seen + 1);
    } else {
      diffLines.push(`- ${line}`);
    }
  }

  const consumedCurr = new Map<string, number>();
  for (const line of currentLines) {
    const remaining = prevCounts.get(line) ?? 0;
    const seen = consumedCurr.get(line) ?? 0;
    if (seen < remaining) {
      consumedCurr.set(line, seen + 1);
    } else {
      diffLines.push(`+ ${line}`);
    }
  }

  if (diffLines.length === 0) {
    // Same multiset of lines, order changed: emit ordered snapshot diff marker.
    return {
      lines: currentLines.map((line) => `~ ${line}`),
      changed: true,
    };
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
    if (isTruncated() || visited.has(node.nodeId)) {
      return;
    }
    visited.add(node.nodeId);

    const emit = shouldEmitNode(node, interactiveOnly);
    let nextDepth = depth;

    if (emit) {
      const interactive = isInteractiveRole(node.role);
      let ref: string | undefined = undefined;
      if (interactive && node.backendDOMNodeId !== undefined) {
        totalRefs += 1;
        if (refs.length < maxRefs) {
          ref = `@e${String(refs.length + 1)}`;
          refs.push({
            ref,
            backendDOMNodeId: node.backendDOMNodeId,
            role: node.role,
            name: node.name,
            ...(node.value !== undefined ? { value: node.value } : {}),
          });
        } else {
          truncated = true;
          return;
        }
      }

      const indent = "  ".repeat(interactiveOnly ? 0 : depth);
      const roleLabel = node.role === "StaticText" ? "text" : node.role;
      const namePart =
        node.name.trim().length > 0 ? ` ${escapeQuoted(node.name)}` : "";
      const attrPart = formatAttributes(node, ref);
      const line = `${indent}- ${roleLabel}${namePart}${attrPart}`;
      if (!appendLine(line)) {
        return;
      }
      nextDepth = depth + 1;
    }

    for (const childId of node.childIds) {
      if (isTruncated()) {
        break;
      }
      const child = byId.get(childId);
      if (child !== undefined) {
        visit(child, nextDepth);
      }
    }
  };

  for (const root of roots) {
    if (isTruncated()) {
      break;
    }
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
