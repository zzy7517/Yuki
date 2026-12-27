import { space } from "../../ui";
import type { MessageView } from "@yuki/client-contracts";

import { stripMarkdownPreview } from "./needs-you-preview";

type Row = Pick<MessageView, "id" | "author" | "kind" | "text">;
export interface Turn {
  id: string;
  prompt: string;
  reply: string;
  length: number;
  number: number;
}

const minPrompts = 4;

/** Only rows the timeline actually lays out can be jump targets. A partial page
 * can start with an answer. It gets a tick but does not count as a prompt. */
export function indexTurns(rows: readonly Row[]): {
  turns: Turn[];
  byRow: Map<string, number>;
  visible: boolean;
} {
  const turns: Turn[] = [];
  const byRow = new Map<string, number>();
  let prompts = 0;
  let turn: Turn | undefined;
  for (const row of rows) {
    if (row.kind === "message" && row.author !== "system") {
      const user = row.author === "user";
      if (user || !turn) {
        turn = {
          id: row.id,
          prompt: user ? row.text : "",
          reply: "",
          number: user ? ++prompts : 0,
          length: 0,
        };
        turns.push(turn);
      }
      turn.length += row.text.length;
      if (!user && !turn.reply) {
        turn.reply = row.text;
      }
    }
    if (turn) {
      byRow.set(row.id, turns.length - 1);
    }
  }
  return { turns, byRow, visible: prompts >= minPrompts };
}

// Character counts are constant-time even for a streaming answer. Only the
// hovered turn needs a plain-text excerpt, never the tool log or thinking.
export function turnExcerpt(text: string): string {
  return stripMarkdownPreview(text.slice(0, 320));
}

const hoverWidths = [space[32] + space[4], space[32], space[24], space[16]];
export function tickWidth(
  length: number,
  active: boolean,
  distance: number,
): number {
  const rest =
    length >= 3000
      ? space[20]
      : length >= 1500
        ? space[16]
        : length >= 700
          ? space[12]
          : space[8] + space[2];
  const nearby = hoverWidths[distance] ?? 0;
  return Math.max(nearby, active ? space[24] : rest);
}
