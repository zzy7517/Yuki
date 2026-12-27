export type SequenceParticipantKind = "participant" | "actor";

export interface SequenceParticipant {
  id: string;
  label: string;
  kind: SequenceParticipantKind;
}

export type SequenceArrowHead = "filled" | "open" | "cross";

export interface SequenceMessage {
  type: "message";
  from: string;
  to: string;
  text: string;
  dashed: boolean;
  head: SequenceArrowHead;
  bidirectional: boolean;
  activation?: "activate" | "deactivate";
  number?: number;
}

export type SequenceNotePlacement = "over" | "left" | "right";

export interface SequenceNote {
  type: "note";
  placement: SequenceNotePlacement;
  participants: string[];
  text: string;
}

export type SequenceBlockOperator =
  | "alt"
  | "opt"
  | "loop"
  | "par"
  | "critical"
  | "break"
  | "rect";

export interface SequenceBlockSection {
  keyword: string;
  label: string;
  items: SequenceItem[];
}

export interface SequenceBlock {
  type: "block";
  operator: SequenceBlockOperator;
  sections: SequenceBlockSection[];
}

export type SequenceItem = SequenceMessage | SequenceNote | SequenceBlock;

export interface SequenceDiagram {
  title?: string;
  autonumber: boolean;
  participants: SequenceParticipant[];
  items: SequenceItem[];
}

export type MermaidParseResult =
  | { ok: true; kind: "sequence"; diagram: SequenceDiagram }
  | { ok: false; reason: "empty" | "unsupported" | "syntax" };

const PARTICIPANT_RE =
  /^(?:create\s+)?(participant|actor)\s+([^\s]+)(?:\s+as\s+(.+))?$/iu;
const NOTE_RE = /^note\s+(over|left\s+of|right\s+of)\s+([^:]+?)\s*:\s*(.*)$/iu;
const ARROW_RE =
  /^(.+?)\s*(<<-->>|<<->>|-->>|->>|-->|->|--x|-x|--\)|-\))([+-]?)\s*(.+)$/u;
const BLOCK_START_RE = /^(alt|opt|loop|par|critical|break|rect)(?:\s+(.*))?$/iu;
const BLOCK_DIVIDER_RE = /^(else|and|option)(?:\s+(.*))?$/iu;
const ACTIVATE_RE = /^(activate|deactivate)\s+([^\s]+)$/iu;
const DESTROY_RE = /^destroy\s+([^\s]+)$/iu;
const TITLE_RE = /^title(?:\s*:\s*|\s+)(.+)$/iu;
const BOX_RE = /^box(?:\s+.*)?$/iu;
const LINK_RE = /^links?\s+/iu;

const VALID_DIVIDER: Record<SequenceBlockOperator, string | undefined> = {
  alt: "else",
  par: "and",
  critical: "option",
  opt: undefined,
  loop: undefined,
  break: undefined,
  rect: undefined,
};

function stripFrontmatter(source: string): { title?: string; body: string } {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  let index = 0;
  while (index < lines.length && !lines[index]!.trim()) {
    index++;
  }
  if (lines[index]?.trim() !== "---") {
    return { body: source };
  }
  let end = index + 1;
  let title: string | undefined;
  while (end < lines.length && lines[end]!.trim() !== "---") {
    const match = /^title\s*:\s*(.+)$/iu.exec(lines[end]!.trim());
    if (match) {
      title = match[1]!.trim().replace(/^["']|["']$/gu, "");
    }
    end++;
  }
  if (end >= lines.length) {
    return { body: source };
  }
  return { title, body: lines.slice(end + 1).join("\n") };
}

function unescapeBreak(text: string): string {
  return text.replaceAll(/<br\s*\/?>/giu, "\n").trim();
}

/**
 * Parse a Mermaid diagram source. Currently supports `sequenceDiagram` with
 * strict syntax validation so incomplete, invalid, or unsupported diagrams
 * fall back safely to copyable source code.
 */
export function parseMermaid(source: string): MermaidParseResult {
  const trimmed = source.trim();
  if (!trimmed) {
    return { ok: false, reason: "empty" };
  }

  const { title: frontmatterTitle, body } = stripFrontmatter(trimmed);
  const rawLines = body.split(/\r?\n/u);

  let start = 0;
  while (start < rawLines.length) {
    const line = rawLines[start]!.trim();
    if (!line || line.startsWith("%%")) {
      start++;
      continue;
    }
    break;
  }
  if (start >= rawLines.length) {
    return { ok: false, reason: "empty" };
  }

  const header = rawLines[start]!.trim();
  if (!/^sequenceDiagram(?:\s|$)/u.test(header)) {
    return { ok: false, reason: "unsupported" };
  }

  const participants: SequenceParticipant[] = [];
  const byId = new Map<string, SequenceParticipant>();
  const ensureParticipant = (
    id: string,
    kind: SequenceParticipantKind = "participant",
    label?: string,
  ): SequenceParticipant => {
    const cleanId = id.trim();
    const existing = byId.get(cleanId);
    if (existing) {
      if (label !== undefined) {
        existing.label = unescapeBreak(label);
        existing.kind = kind;
      }
      return existing;
    }
    const created: SequenceParticipant = {
      id: cleanId,
      label: unescapeBreak(label ?? cleanId),
      kind,
    };
    byId.set(cleanId, created);
    participants.push(created);
    return created;
  };

  let title = frontmatterTitle;
  let autonumber = false;
  let stepNumber = 0;
  const rootItems: SequenceItem[] = [];

  type Frame = { kind: "block"; block: SequenceBlock } | { kind: "box" };
  const stack: Frame[] = [];

  const currentItems = (): SequenceItem[] => {
    for (let i = stack.length - 1; i >= 0; i--) {
      const frame = stack[i]!;
      if (frame.kind === "block") {
        const sections = frame.block.sections;
        return sections[sections.length - 1]!.items;
      }
    }
    return rootItems;
  };

  for (let i = start + 1; i < rawLines.length; i++) {
    const line = rawLines[i]!.trim();
    if (!line || line.startsWith("%%")) {
      continue;
    }

    if (/^autonumber$/iu.test(line)) {
      autonumber = true;
      continue;
    }

    const titleMatch = TITLE_RE.exec(line);
    if (titleMatch) {
      title = titleMatch[1]!.trim();
      continue;
    }

    if (BOX_RE.test(line)) {
      stack.push({ kind: "box" });
      continue;
    }

    if (/^end$/iu.test(line)) {
      if (stack.length === 0) {
        return { ok: false, reason: "syntax" };
      }
      stack.pop();
      continue;
    }

    const dividerMatch = BLOCK_DIVIDER_RE.exec(line);
    if (dividerMatch) {
      const top = stack[stack.length - 1];
      if (!top || top.kind !== "block") {
        return { ok: false, reason: "syntax" };
      }
      const keyword = dividerMatch[1]!.toLowerCase();
      if (VALID_DIVIDER[top.block.operator] !== keyword) {
        return { ok: false, reason: "syntax" };
      }
      top.block.sections.push({
        keyword,
        label: unescapeBreak(dividerMatch[2] ?? ""),
        items: [],
      });
      continue;
    }

    const blockMatch = BLOCK_START_RE.exec(line);
    if (blockMatch) {
      const operator = blockMatch[1]!.toLowerCase() as SequenceBlockOperator;
      const block: SequenceBlock = {
        type: "block",
        operator,
        sections: [
          {
            keyword: operator,
            label: unescapeBreak(blockMatch[2] ?? ""),
            items: [],
          },
        ],
      };
      currentItems().push(block);
      stack.push({ kind: "block", block });
      continue;
    }

    const participantMatch = PARTICIPANT_RE.exec(line);
    if (participantMatch) {
      const kind =
        participantMatch[1]!.toLowerCase() === "actor"
          ? "actor"
          : "participant";
      ensureParticipant(
        participantMatch[2]!,
        kind,
        participantMatch[3] ?? participantMatch[2]!,
      );
      continue;
    }

    const activateMatch = ACTIVATE_RE.exec(line);
    if (activateMatch) {
      ensureParticipant(activateMatch[2]!);
      continue;
    }

    const destroyMatch = DESTROY_RE.exec(line);
    if (destroyMatch) {
      ensureParticipant(destroyMatch[1]!);
      continue;
    }

    if (LINK_RE.test(line)) {
      continue;
    }

    const noteMatch = NOTE_RE.exec(line);
    if (noteMatch) {
      const rawPlacement = noteMatch[1]!.toLowerCase().replaceAll(/\s+/gu, " ");
      const placement: SequenceNotePlacement =
        rawPlacement === "left of"
          ? "left"
          : rawPlacement === "right of"
            ? "right"
            : "over";
      const ids = noteMatch[2]!
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      if (ids.length === 0) {
        return { ok: false, reason: "syntax" };
      }
      if (placement !== "over" && ids.length !== 1) {
        return { ok: false, reason: "syntax" };
      }
      for (const id of ids) {
        ensureParticipant(id);
      }
      currentItems().push({
        type: "note",
        placement,
        participants: ids,
        text: unescapeBreak(noteMatch[3] ?? ""),
      });
      continue;
    }

    const colonIndex = line.indexOf(":");
    if (colonIndex < 0) {
      return { ok: false, reason: "syntax" };
    }
    const lhs = line.slice(0, colonIndex).trim();
    const messageText = unescapeBreak(line.slice(colonIndex + 1));
    const arrowMatch = ARROW_RE.exec(lhs);
    if (!arrowMatch) {
      return { ok: false, reason: "syntax" };
    }

    const from = arrowMatch[1]!.trim();
    const arrow = arrowMatch[2]!;
    const suffix = arrowMatch[3]!;
    const to = arrowMatch[4]!.trim();
    if (!from || !to) {
      return { ok: false, reason: "syntax" };
    }

    ensureParticipant(from);
    ensureParticipant(to);

    const dashed = arrow.startsWith("--") || arrow.startsWith("<<--");
    const bidirectional = arrow.startsWith("<<");
    const head: SequenceArrowHead = arrow.endsWith("x")
      ? "cross"
      : arrow.endsWith(">>")
        ? "filled"
        : "open";
    const activation =
      suffix === "+" ? "activate" : suffix === "-" ? "deactivate" : undefined;
    if (autonumber) {
      stepNumber++;
    }

    currentItems().push({
      type: "message",
      from,
      to,
      text: messageText,
      dashed,
      head,
      bidirectional,
      ...(activation ? { activation } : {}),
      ...(autonumber ? { number: stepNumber } : {}),
    });
  }

  if (stack.length > 0) {
    return { ok: false, reason: "syntax" };
  }
  if (participants.length === 0 || rootItems.length === 0) {
    return { ok: false, reason: "syntax" };
  }

  return {
    ok: true,
    kind: "sequence",
    diagram: {
      ...(title !== undefined && title !== "" ? { title } : {}),
      autonumber,
      participants,
      items: rootItems,
    },
  };
}
