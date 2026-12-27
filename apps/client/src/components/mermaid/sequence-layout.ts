import type {
  SequenceArrowHead,
  SequenceBlock,
  SequenceBlockOperator,
  SequenceDiagram,
  SequenceItem,
  SequenceMessage,
  SequenceNote,
  SequenceParticipantKind,
} from "./sequence-parser";

export interface PlacedParticipant {
  id: string;
  label: string;
  lines: string[];
  kind: SequenceParticipantKind;
  x: number;
  boxX: number;
  boxWidth: number;
  topBoxY: number;
  bottomBoxY: number;
  boxHeight: number;
  actorY?: number;
}

export interface PlacedMessage {
  key: string;
  fromX: number;
  toX: number;
  y: number;
  selfLoop: boolean;
  loopWidth: number;
  loopHeight: number;
  dashed: boolean;
  head: SequenceArrowHead;
  bidirectional: boolean;
  lines: string[];
  labelX: number;
  labelY: number;
  labelWidth: number;
  labelHeight: number;
  align: "center" | "left";
}

export interface PlacedNote {
  key: string;
  x: number;
  y: number;
  width: number;
  height: number;
  lines: string[];
}

export interface PlacedBlockSection {
  key: string;
  keyword: string;
  label: string;
  lines: string[];
  dividerY?: number;
  labelX: number;
  labelY: number;
  labelWidth: number;
  labelHeight: number;
}

export interface PlacedBlock {
  key: string;
  operator: SequenceBlockOperator;
  depth: number;
  x: number;
  y: number;
  width: number;
  height: number;
  badgeWidth: number;
  badgeHeight: number;
  sections: PlacedBlockSection[];
}

export interface SequenceLayout {
  title?: string;
  titleY?: number;
  width: number;
  height: number;
  lifelineTop: number;
  lifelineBottom: number;
  participants: PlacedParticipant[];
  blocks: PlacedBlock[];
  messages: PlacedMessage[];
  notes: PlacedNote[];
}

const OUTER_PAD_X = 24;
const OUTER_PAD_Y = 20;
const COLUMN_GAP = 224;
const PARTICIPANT_MAX_WIDTH = 188;
const PARTICIPANT_MIN_WIDTH = 112;
const PARTICIPANT_PAD_X = 12;
const PARTICIPANT_PAD_Y = 8;
const ACTOR_FIGURE_HEIGHT = 28;
const ACTOR_FIGURE_GAP = 4;

const LABEL_FONT_SIZE = 12;
const LABEL_LINE_HEIGHT = 20;
const PARTICIPANT_FONT_SIZE = 13;
const PARTICIPANT_LINE_HEIGHT = 20;
const TITLE_HEIGHT = 28;

const MESSAGE_PAD_TOP = 12;
const MESSAGE_ARROW_GAP = 8;
const MESSAGE_PAD_BOTTOM = 12;
const SELF_LOOP_WIDTH = 36;
const SELF_LOOP_HEIGHT = 28;
const SELF_LABEL_GAP = 12;
const SELF_LABEL_MAX_WIDTH = 240;

const NOTE_PAD_X = 12;
const NOTE_PAD_Y = 8;
const NOTE_MAX_WIDTH = 264;
const NOTE_SIDE_GAP = 16;
const NOTE_MARGIN_Y = 8;

const BLOCK_PAD_X = 16;
const BLOCK_NEST_INSET = 12;
const BLOCK_BADGE_HEIGHT = 24;
const BLOCK_SECTION_PAD_TOP = 8;
const BLOCK_SECTION_PAD_BOTTOM = 12;
const BLOCK_MARGIN_Y = 8;

/** Approximate pixel width of a single Unicode character at `fontSize`. */
function charWidth(char: string, fontSize: number): number {
  const code = char.codePointAt(0) ?? 0;
  // CJK Unified Ideographs, punctuation, fullwidth forms, Hiragana/Katakana/Hangul.
  if (
    (code >= 0x2e80 && code <= 0x9f_ff) ||
    (code >= 0xac_00 && code <= 0xd7_af) ||
    (code >= 0xf9_00 && code <= 0xfa_ff) ||
    (code >= 0xfe_30 && code <= 0xfe_6f) ||
    (code >= 0xff00 && code <= 0xff_60) ||
    (code >= 0xff_e0 && code <= 0xff_e6) ||
    (code >= 0x30_00 && code <= 0x30_3f)
  ) {
    return fontSize * 1.04;
  }
  if (char === " " || char === "\t") {
    return fontSize * 0.34;
  }
  if ("ilI1.,:;|!'`()[]{}".includes(char)) {
    return fontSize * 0.38;
  }
  if ("mwMW@%#".includes(char)) {
    return fontSize * 0.82;
  }
  if (code >= 0x41 && code <= 0x5a) {
    return fontSize * 0.66;
  }
  return fontSize * 0.58;
}

export function estimateTextWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const ch of text) {
    width += charWidth(ch, fontSize);
  }
  return Math.ceil(width);
}

const NO_LINE_START = new Set([
  "]",
  ">",
  ")",
  "）",
  "】",
  "」",
  "”",
  "。",
  "，",
  "、",
  "；",
  "：",
  ".",
  ",",
  ";",
  ":",
  "?",
  "!",
  "？",
  "！",
]);

function breakAfterIndex(
  chars: readonly string[],
  index: number,
): number | undefined {
  const ch = chars[index]!;
  const next = chars[index + 1];
  if (ch === " ") {
    return index;
  }
  if (next && NO_LINE_START.has(next)) {
    return undefined;
  }
  // Never split double hyphens like `--spec` or `--body`.
  if (ch === "-" && (next === "-" || chars[index - 1] === "-")) {
    return undefined;
  }
  // Prefer breaking before an opening bracket/paren tag such as `[模型]` or `（...`.
  if (next === "[" || next === "（") {
    return index + 1;
  }
  if (
    ch === "/" ||
    ch === "-" ||
    ch === "、" ||
    ch === "，" ||
    ch === "。" ||
    ch === "；" ||
    ch === "：" ||
    ch === "）" ||
    ch === "]" ||
    ch === ">"
  ) {
    return index + 1;
  }
  const code = ch.codePointAt(0) ?? 0;
  // Avoid splitting short bracketed Chinese tags like `[模型]` or `<答复>`.
  if (
    code >= 0x2e_80 &&
    code <= 0x9f_ff &&
    chars[index - 1] !== "[" &&
    chars[index - 1] !== "<"
  ) {
    return index + 1;
  }
  return undefined;
}

/**
 * Wrap `text` into lines that fit within `maxWidth` without truncating any characters.
 * Respects explicit `\n` breaks and prefers CJK / whitespace / punctuation boundaries.
 */
export function wrapLabelText(
  text: string,
  maxWidth: number,
  fontSize: number,
): string[] {
  const budget = Math.max(fontSize * 4, maxWidth);
  const paragraphs = text.split("\n");
  const result: string[] = [];

  for (const paragraph of paragraphs) {
    const clean = paragraph.trim();
    if (!clean) {
      result.push("");
      continue;
    }
    const chars = [...clean];
    let start = 0;
    while (start < chars.length) {
      // Skip leading spaces on wrapped continuation lines.
      while (start < chars.length && chars[start] === " ") {
        start++;
      }
      if (start >= chars.length) {
        break;
      }

      let width = 0;
      let end = start;
      let lastBreak = -1;

      while (end < chars.length) {
        const ch = chars[end]!;
        const nextWidth = width + charWidth(ch, fontSize);
        if (nextWidth > budget && end > start) {
          break;
        }
        width = nextWidth;
        const candidate = breakAfterIndex(chars, end);
        if (candidate !== undefined && candidate > start) {
          lastBreak = candidate;
        }
        end++;
      }

      if (end < chars.length && lastBreak > start) {
        const slice = chars.slice(start, lastBreak).join("").trim();
        if (slice) {
          result.push(slice);
          start = lastBreak;
          continue;
        }
      }

      const slice = chars.slice(start, end).join("").trim();
      if (slice) {
        result.push(slice);
      }
      start = end;
    }
  }

  return result.length > 0 ? result : [""];
}

function collectParticipantRange(
  items: readonly SequenceItem[],
  indexById: ReadonlyMap<string, number>,
): { min: number; max: number } | undefined {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  const include = (id: string): void => {
    const idx = indexById.get(id);
    if (idx === undefined) {
      return;
    }
    if (idx < min) {
      min = idx;
    }
    if (idx > max) {
      max = idx;
    }
  };
  const visit = (list: readonly SequenceItem[]): void => {
    for (const item of list) {
      if (item.type === "message") {
        include(item.from);
        include(item.to);
      } else if (item.type === "note") {
        for (const id of item.participants) {
          include(id);
        }
      } else {
        for (const section of item.sections) {
          visit(section.items);
        }
      }
    }
  };
  visit(items);
  return min <= max ? { min, max } : undefined;
}

/**
 * Compute deterministic pixel geometry for a parsed Mermaid `sequenceDiagram`.
 */
export function layoutSequenceDiagram(
  diagram: SequenceDiagram,
): SequenceLayout {
  const hasActor = diagram.participants.some((p) => p.kind === "actor");
  const participantWrapped = diagram.participants.map((p) => {
    const lines = wrapLabelText(
      p.label,
      PARTICIPANT_MAX_WIDTH - PARTICIPANT_PAD_X * 2,
      PARTICIPANT_FONT_SIZE,
    );
    const widest = Math.max(
      ...lines.map((line) => estimateTextWidth(line, PARTICIPANT_FONT_SIZE)),
    );
    const boxWidth = Math.min(
      PARTICIPANT_MAX_WIDTH,
      Math.max(PARTICIPANT_MIN_WIDTH, widest + PARTICIPANT_PAD_X * 2 + 8),
    );
    const boxHeight =
      lines.length * PARTICIPANT_LINE_HEIGHT + PARTICIPANT_PAD_Y * 2;
    return { participant: p, lines, boxWidth, boxHeight };
  });

  const maxBoxHeight = Math.max(...participantWrapped.map((p) => p.boxHeight));
  const actorOverhead = hasActor ? ACTOR_FIGURE_HEIGHT + ACTOR_FIGURE_GAP : 0;

  let cursorY = OUTER_PAD_Y;
  let titleY: number | undefined;
  if (diagram.title !== undefined && diagram.title !== "") {
    titleY = cursorY;
    cursorY += TITLE_HEIGHT + 8;
  }

  const topHeaderY = cursorY;
  const topBoxY = topHeaderY + actorOverhead;
  const lifelineTop = topBoxY + maxBoxHeight;

  const indexById = new Map<string, number>();
  const columnCenters: number[] = [];
  let nextCenter = OUTER_PAD_X + Math.ceil(participantWrapped[0]!.boxWidth / 2);

  participantWrapped.forEach((entry, index) => {
    indexById.set(entry.participant.id, index);
    if (index > 0) {
      const prev = participantWrapped[index - 1]!;
      const minSpacing =
        Math.ceil(prev.boxWidth / 2) + Math.ceil(entry.boxWidth / 2) + 32;
      nextCenter += Math.max(COLUMN_GAP, minSpacing);
    }
    columnCenters.push(nextCenter);
  });

  const participants: PlacedParticipant[] = participantWrapped.map(
    (entry, index) => {
      const x = columnCenters[index]!;
      return {
        id: entry.participant.id,
        label: entry.participant.label,
        lines: entry.lines,
        kind: entry.participant.kind,
        x,
        boxX: Math.round(x - entry.boxWidth / 2),
        boxWidth: entry.boxWidth,
        topBoxY,
        bottomBoxY: 0,
        boxHeight: maxBoxHeight,
        ...(entry.participant.kind === "actor" ? { actorY: topHeaderY } : {}),
      };
    },
  );

  const blocks: PlacedBlock[] = [];
  const messages: PlacedMessage[] = [];
  const notes: PlacedNote[] = [];

  let minX = Math.min(...participants.map((p) => p.boxX));
  let maxX = Math.max(...participants.map((p) => p.boxX + p.boxWidth));
  const trackBounds = (left: number, right: number): void => {
    if (left < minX) {
      minX = left;
    }
    if (right > maxX) {
      maxX = right;
    }
  };

  cursorY = lifelineTop + 16;
  let counter = 0;

  const placeMessage = (item: SequenceMessage): void => {
    const fromIdx = indexById.get(item.from) ?? 0;
    const toIdx = indexById.get(item.to) ?? 0;
    const fromX = columnCenters[fromIdx]!;
    const toX = columnCenters[toIdx]!;
    const displayText =
      item.number !== undefined ? `${item.number}. ${item.text}` : item.text;

    if (fromIdx === toIdx) {
      const lines = wrapLabelText(
        displayText,
        SELF_LABEL_MAX_WIDTH,
        LABEL_FONT_SIZE,
      );
      const textWidth = Math.min(
        SELF_LABEL_MAX_WIDTH,
        Math.max(
          48,
          ...lines.map((line) => estimateTextWidth(line, LABEL_FONT_SIZE)),
        ) + 12,
      );
      const textHeight = lines.length * LABEL_LINE_HEIGHT;
      const loopHeight = Math.max(SELF_LOOP_HEIGHT, textHeight + 4);
      const y = cursorY + MESSAGE_PAD_TOP;
      const labelX = fromX + SELF_LOOP_WIDTH + SELF_LABEL_GAP;
      const labelY = y + Math.round((loopHeight - textHeight) / 2);

      messages.push({
        key: `msg-${counter++}`,
        fromX,
        toX,
        y,
        selfLoop: true,
        loopWidth: SELF_LOOP_WIDTH,
        loopHeight,
        dashed: item.dashed,
        head: item.head,
        bidirectional: item.bidirectional,
        lines,
        labelX,
        labelY,
        labelWidth: textWidth,
        labelHeight: textHeight,
        align: "left",
      });
      trackBounds(fromX, labelX + textWidth);
      cursorY = y + loopHeight + MESSAGE_PAD_BOTTOM;
      return;
    }

    const leftX = Math.min(fromX, toX);
    const rightX = Math.max(fromX, toX);
    const span = rightX - leftX;
    const maxLabelWidth = Math.max(180, span - 24);
    const lines = wrapLabelText(displayText, maxLabelWidth, LABEL_FONT_SIZE);
    const textWidth = Math.min(
      maxLabelWidth,
      Math.max(
        48,
        ...lines.map((line) => estimateTextWidth(line, LABEL_FONT_SIZE)),
      ) + 16,
    );
    const textHeight = lines.length * LABEL_LINE_HEIGHT;
    const labelY = cursorY + MESSAGE_PAD_TOP;
    const arrowY = labelY + textHeight + MESSAGE_ARROW_GAP;
    const labelX = Math.round((leftX + rightX - textWidth) / 2);

    messages.push({
      key: `msg-${counter++}`,
      fromX,
      toX,
      y: arrowY,
      selfLoop: false,
      loopWidth: 0,
      loopHeight: 0,
      dashed: item.dashed,
      head: item.head,
      bidirectional: item.bidirectional,
      lines,
      labelX,
      labelY,
      labelWidth: textWidth,
      labelHeight: textHeight,
      align: "center",
    });
    trackBounds(Math.min(leftX, labelX), Math.max(rightX, labelX + textWidth));
    cursorY = arrowY + MESSAGE_PAD_BOTTOM;
  };

  const placeNote = (item: SequenceNote): void => {
    const indices = item.participants
      .map((id) => indexById.get(id) ?? 0)
      .sort((a, b) => a - b);
    const firstX = columnCenters[indices[0]!]!;
    const lastX = columnCenters[indices[indices.length - 1]!]!;

    const maxBoxWidth =
      item.placement === "over" && indices.length > 1
        ? Math.max(NOTE_MAX_WIDTH, lastX - firstX + 120)
        : NOTE_MAX_WIDTH;
    const lines = wrapLabelText(
      item.text,
      maxBoxWidth - NOTE_PAD_X * 2,
      LABEL_FONT_SIZE,
    );
    const widest = Math.max(
      ...lines.map((line) => estimateTextWidth(line, LABEL_FONT_SIZE)),
    );
    const width = Math.min(
      maxBoxWidth,
      Math.max(120, widest + NOTE_PAD_X * 2 + 8),
    );
    const height = lines.length * LABEL_LINE_HEIGHT + NOTE_PAD_Y * 2;
    const y = cursorY + NOTE_MARGIN_Y;

    let x: number;
    if (item.placement === "left") {
      x = Math.round(firstX - NOTE_SIDE_GAP - width);
    } else if (item.placement === "right") {
      x = Math.round(firstX + NOTE_SIDE_GAP);
    } else {
      x = Math.round((firstX + lastX) / 2 - width / 2);
    }

    notes.push({
      key: `note-${counter++}`,
      x,
      y,
      width,
      height,
      lines,
    });
    trackBounds(x, x + width);
    cursorY = y + height + NOTE_MARGIN_Y;
  };

  const placeBlock = (item: SequenceBlock, depth: number): void => {
    const blockStart = cursorY + BLOCK_MARGIN_Y;
    const range = collectParticipantRange(
      item.sections.flatMap((s) => s.items),
      indexById,
    ) ?? { min: 0, max: participants.length - 1 };

    // Outermost block uses wider margin; nested blocks sit neatly inside parent frames.
    const extraMargin = Math.max(8, 28 - depth * BLOCK_NEST_INSET);
    const leftParticipant = participants[range.min]!;
    const rightParticipant = participants[range.max]!;
    let frameLeft = Math.min(
      leftParticipant.boxX - extraMargin,
      leftParticipant.x - 96 - extraMargin,
    );
    let frameRight = Math.max(
      rightParticipant.boxX + rightParticipant.boxWidth + extraMargin,
      rightParticipant.x + 96 + extraMargin,
    );

    const badgeText = item.operator;
    const badgeWidth = Math.max(
      44,
      estimateTextWidth(badgeText, LABEL_FONT_SIZE) + 20,
    );

    const placedSections: PlacedBlockSection[] = [];
    cursorY = blockStart;

    item.sections.forEach((section, sectionIndex) => {
      const isFirst = sectionIndex === 0;
      const dividerY = isFirst ? undefined : cursorY;
      const headerLabelText = section.label
        ? isFirst
          ? `[${section.label}]`
          : `${section.keyword} [${section.label}]`
        : isFirst
          ? ""
          : section.keyword;

      const labelStartX = isFirst
        ? frameLeft + badgeWidth + 10
        : frameLeft + BLOCK_PAD_X;
      const availableLabelWidth = Math.max(
        160,
        frameRight - labelStartX - BLOCK_PAD_X,
      );
      const lines = headerLabelText
        ? wrapLabelText(headerLabelText, availableLabelWidth, LABEL_FONT_SIZE)
        : [];
      const labelHeight = lines.length * LABEL_LINE_HEIGHT;
      const labelY = isFirst ? cursorY + 4 : cursorY + BLOCK_SECTION_PAD_TOP;
      const headerBottom = isFirst
        ? Math.max(cursorY + BLOCK_BADGE_HEIGHT, labelY + labelHeight)
        : labelY + labelHeight;

      placedSections.push({
        key: `sec-${counter++}`,
        keyword: section.keyword,
        label: headerLabelText,
        lines,
        ...(dividerY !== undefined ? { dividerY } : {}),
        labelX: labelStartX,
        labelY,
        labelWidth: availableLabelWidth,
        labelHeight,
      });

      cursorY = headerBottom + 6;
      const itemStartMessages = messages.length;
      const itemStartNotes = notes.length;
      const itemStartBlocks = blocks.length;

      placeItems(section.items, depth + 1);

      // Expand frame horizontally if any child message/note/nested block extends further.
      for (let m = itemStartMessages; m < messages.length; m++) {
        const msg = messages[m]!;
        const left = Math.min(msg.fromX, msg.toX, msg.labelX) - BLOCK_PAD_X;
        const right =
          Math.max(msg.fromX, msg.toX, msg.labelX + msg.labelWidth) +
          BLOCK_PAD_X;
        if (left < frameLeft) {
          frameLeft = left;
        }
        if (right > frameRight) {
          frameRight = right;
        }
      }
      for (let n = itemStartNotes; n < notes.length; n++) {
        const note = notes[n]!;
        if (note.x - BLOCK_PAD_X < frameLeft) {
          frameLeft = note.x - BLOCK_PAD_X;
        }
        if (note.x + note.width + BLOCK_PAD_X > frameRight) {
          frameRight = note.x + note.width + BLOCK_PAD_X;
        }
      }
      for (let b = itemStartBlocks; b < blocks.length; b++) {
        const nested = blocks[b]!;
        if (nested.x - BLOCK_NEST_INSET < frameLeft) {
          frameLeft = nested.x - BLOCK_NEST_INSET;
        }
        if (nested.x + nested.width + BLOCK_NEST_INSET > frameRight) {
          frameRight = nested.x + nested.width + BLOCK_NEST_INSET;
        }
      }

      cursorY += BLOCK_SECTION_PAD_BOTTOM;
    });

    // Re-align section labels if frameLeft expanded to the left during child layout.
    placedSections.forEach((section, sectionIndex) => {
      section.labelX =
        sectionIndex === 0
          ? frameLeft + badgeWidth + 10
          : frameLeft + BLOCK_PAD_X;
      section.labelWidth = Math.max(
        160,
        frameRight - section.labelX - BLOCK_PAD_X,
      );
    });

    const blockHeight = cursorY - blockStart;
    blocks.push({
      key: `blk-${counter++}`,
      operator: item.operator,
      depth,
      x: frameLeft,
      y: blockStart,
      width: frameRight - frameLeft,
      height: blockHeight,
      badgeWidth,
      badgeHeight: BLOCK_BADGE_HEIGHT,
      sections: placedSections,
    });
    trackBounds(frameLeft, frameRight);
    cursorY += BLOCK_MARGIN_Y;
  };

  const placeItems = (items: readonly SequenceItem[], depth: number): void => {
    for (const item of items) {
      if (item.type === "message") {
        placeMessage(item);
      } else if (item.type === "note") {
        placeNote(item);
      } else {
        placeBlock(item, depth);
      }
    }
  };

  placeItems(diagram.items, 0);

  const lifelineBottom = cursorY + 16;
  const bottomBoxY = lifelineBottom;
  for (const participant of participants) {
    participant.bottomBoxY = bottomBoxY;
  }

  // Shift every X coordinate right if notes or frames extended past the left padding.
  const shiftX = minX < OUTER_PAD_X ? Math.ceil(OUTER_PAD_X - minX) : 0;
  if (shiftX > 0) {
    for (const p of participants) {
      p.x += shiftX;
      p.boxX += shiftX;
    }
    for (const m of messages) {
      m.fromX += shiftX;
      m.toX += shiftX;
      m.labelX += shiftX;
    }
    for (const n of notes) {
      n.x += shiftX;
    }
    for (const b of blocks) {
      b.x += shiftX;
      for (const s of b.sections) {
        s.labelX += shiftX;
      }
    }
    maxX += shiftX;
  }

  // Sort blocks shallowest-first so nested frames paint cleanly on top of outer frames.
  blocks.sort((a, b) => a.depth - b.depth);

  const width = Math.ceil(maxX + OUTER_PAD_X);
  const height = Math.ceil(bottomBoxY + maxBoxHeight + OUTER_PAD_Y);

  return {
    ...(diagram.title !== undefined && diagram.title !== ""
      ? { title: diagram.title, titleY }
      : {}),
    width,
    height,
    lifelineTop,
    lifelineBottom,
    participants,
    blocks,
    messages,
    notes,
  };
}

export interface SequenceVectorPalette {
  lifeline: string;
  arrow: string;
  blockBorder: string;
  blockDivider: string;
  actor: string;
}

/**
 * Render all pure-vector geometry (lifelines, actor icons, message arrows,
 * arrowheads, self-loops, and branch dividers) into a single SVG markup string.
 * Text is rendered separately via native `nsh` `<Label>` elements so CJK fonts
 * and theme contrast stay crisp across every platform.
 */
export function buildSequenceVectorSvg(
  layout: SequenceLayout,
  palette: SequenceVectorPalette,
): string {
  const parts: string[] = [];

  // 1. Vertical dashed lifelines.
  for (const p of layout.participants) {
    parts.push(
      `<line x1="${p.x}" y1="${layout.lifelineTop}" x2="${p.x}" y2="${layout.lifelineBottom}" stroke="${palette.lifeline}" stroke-width="1.25" stroke-dasharray="5 4"/>`,
    );
    if (p.kind === "actor" && p.actorY !== undefined) {
      const cx = p.x;
      const top = p.actorY;
      parts.push(
        `<circle cx="${cx}" cy="${top + 6}" r="5" fill="none" stroke="${palette.actor}" stroke-width="1.5"/>` +
          `<line x1="${cx}" y1="${top + 11}" x2="${cx}" y2="${top + 20}" stroke="${palette.actor}" stroke-width="1.5"/>` +
          `<line x1="${cx - 7}" y1="${top + 15}" x2="${cx + 7}" y2="${top + 15}" stroke="${palette.actor}" stroke-width="1.5"/>` +
          `<line x1="${cx}" y1="${top + 20}" x2="${cx - 6}" y2="${top + 27}" stroke="${palette.actor}" stroke-width="1.5"/>` +
          `<line x1="${cx}" y1="${top + 20}" x2="${cx + 6}" y2="${top + 27}" stroke="${palette.actor}" stroke-width="1.5"/>`,
      );
    }
  }

  // 2. Block section dividers.
  for (const block of layout.blocks) {
    for (const section of block.sections) {
      if (section.dividerY === undefined) {
        continue;
      }
      parts.push(
        `<line x1="${block.x}" y1="${section.dividerY}" x2="${block.x + block.width}" y2="${section.dividerY}" stroke="${palette.blockDivider}" stroke-width="1" stroke-dasharray="4 4"/>`,
      );
    }
  }

  // 3. Message arrows and self-call loops.
  const arrowHead = (
    x: number,
    y: number,
    dir: 1 | -1,
    head: SequenceArrowHead,
  ): string => {
    const tipX = x;
    const baseX = x - dir * 8;
    if (head === "cross") {
      return `<path d="M${x - 4} ${y - 4}L${x + 4} ${y + 4}M${x - 4} ${y + 4}L${x + 4} ${y - 4}" stroke="${palette.arrow}" stroke-width="1.5" fill="none"/>`;
    }
    if (head === "open") {
      return `<path d="M${baseX} ${y - 4.5}L${tipX} ${y}L${baseX} ${y + 4.5}" stroke="${palette.arrow}" stroke-width="1.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    return `<polygon points="${tipX},${y} ${baseX},${y - 4.5} ${baseX},${y + 4.5}" fill="${palette.arrow}"/>`;
  };

  for (const msg of layout.messages) {
    const dashAttr = msg.dashed ? ' stroke-dasharray="6 4"' : "";
    if (msg.selfLoop) {
      const right = msg.fromX + msg.loopWidth;
      const bottom = msg.y + msg.loopHeight;
      parts.push(
        `<path d="M${msg.fromX} ${msg.y}L${right} ${msg.y}L${right} ${bottom}L${msg.fromX + 2} ${bottom}" fill="none" stroke="${palette.arrow}" stroke-width="1.5"${dashAttr}/>`,
      );
      parts.push(arrowHead(msg.fromX + 1, bottom, -1, msg.head));
      continue;
    }

    const dir: 1 | -1 = msg.toX >= msg.fromX ? 1 : -1;
    const lineEnd = msg.head === "filled" ? msg.toX - dir * 6 : msg.toX;
    const lineStart =
      msg.bidirectional && msg.head === "filled"
        ? msg.fromX + dir * 6
        : msg.fromX;
    parts.push(
      `<line x1="${lineStart}" y1="${msg.y}" x2="${lineEnd}" y2="${msg.y}" stroke="${palette.arrow}" stroke-width="1.5"${dashAttr}/>`,
    );
    parts.push(arrowHead(msg.toX, msg.y, dir, msg.head));
    if (msg.bidirectional) {
      parts.push(arrowHead(msg.fromX, msg.y, (dir * -1) as 1 | -1, msg.head));
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}">${parts.join("")}</svg>`;
}
