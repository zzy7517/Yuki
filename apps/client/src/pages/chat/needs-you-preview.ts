import type { IconName } from "../../ui/icons";
import { uiText } from "../../i18n";
import {
  computerUseActionWord,
  computerUseAskTitle,
} from "../../services/computer-use";
import type { Need } from "./needs-you-model";

export const needKindLabel = {
  permission: "needsPermission",
  decision: "needsDecision",
  draft: "needsDraft",
  review: "needsReview",
  report: "needsReport",
} as const;

export const needKindIcon: Record<Need["kind"], IconName> = {
  permission: "lock",
  decision: "chat",
  draft: "tasks",
  review: "check",
  report: "lines",
};

const TABLE_DELIMITER_ROW =
  /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/u;
const HORIZONTAL_RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/u;

/**
 * Strip Markdown syntax into clean single-paragraph plain text for compact
 * 1-line and 3-line previews in the Needs You rail.
 */
export function stripMarkdownPreview(text: string): string {
  if (!text) {
    return "";
  }
  const lines = text.replaceAll(/\r\n?/gu, "\n").split("\n");
  const cleaned: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    // Skip fenced code delimiters (```lang / ~~~), table separator rows, and thematic breaks.
    if (/^(?:`{3,}|~{3,})/u.test(trimmed)) {
      continue;
    }
    if (TABLE_DELIMITER_ROW.test(trimmed)) {
      continue;
    }
    if (HORIZONTAL_RULE.test(trimmed)) {
      continue;
    }

    let line = trimmed;
    // Strip leading blockquote markers (> > ...).
    line = line.replace(/^(?:>\s*)+/u, "");
    // Strip ATX heading markers (# ... ######) and optional closing hashes.
    line = line.replace(/^#{1,6}\s+/u, "").replace(/\s+#{1,6}$/u, "");
    // Strip unordered/ordered list bullets and task-list checkboxes.
    line = line.replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/u, "");
    // Flatten Markdown table pipes into clean separators.
    if (line.includes("|") && (line.startsWith("|") || line.endsWith("|"))) {
      line = line
        .replace(/^\|/u, "")
        .replace(/\|$/u, "")
        .split("|")
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join(" · ");
    }

    // Images: ![alt](url) -> alt
    line = line.replaceAll(/!\[([^\]]*)\]\([^)]*\)/gu, "$1");
    // Links: [label](url) -> label, [label][ref] -> label
    line = line.replaceAll(/\[([^\]]+)\]\([^)]*\)/gu, "$1");
    line = line.replaceAll(/\[([^\]]+)\]\[[^\]]*\]/gu, "$1");
    // Autolinks: <https://example.com> -> https://example.com
    line = line.replaceAll(/<(https?:\/\/[^>]+)>/gu, "$1");
    // Inline code: `code` -> code
    line = line.replaceAll(/(?<!\\)`+([^`]+)(?<!\\)`+/gu, "$1");
    // Bold / italic / strikethrough while preserving escaped punctuation and snake_case identifiers.
    line = line.replaceAll(/(?<!\\)\*\*\*([^*]+)(?<!\\)\*\*\*/gu, "$1");
    line = line.replaceAll(/(?<!\\)\*\*([^*]+)(?<!\\)\*\*/gu, "$1");
    line = line.replaceAll(/(?<!\\)~~([^~]+)(?<!\\)~~/gu, "$1");
    line = line.replaceAll(
      /(^|[\s([{"'「（])__([^_]+)__(?=[\s)\]}"'」），。,.!?;:]|$)/gu,
      "$1$2",
    );
    line = line.replaceAll(/(?<!\\)\*([^*\n]+)(?<!\\)\*/gu, "$1");
    line = line.replaceAll(
      /(^|[\s([{"'「（])_([^_\n]+)_(?=[\s)\]}"'」），。,.!?;:]|$)/gu,
      "$1$2",
    );
    // Unescape common backslash-escaped punctuation.
    line = line.replaceAll(/\\([\\`*_{}[\]()#+\-.!~|>])/gu, "$1");

    const normalized = line.replaceAll(/\s+/gu, " ").trim();
    if (normalized) {
      cleaned.push(normalized);
    }
  }

  return cleaned.join(" ").replaceAll(/\s+/gu, " ").trim();
}

/**
 * Split a `Project · #123 Title` origin string into its leading context
 * (`Project`) and subject (`#123 Title`).
 */
export function splitNeedOrigin(origin: string): {
  source: string;
  subject: string;
} {
  const sep = origin.indexOf(" · ");
  if (sep === -1) {
    return { source: origin, subject: "" };
  }
  return {
    source: origin.slice(0, sep),
    subject: origin.slice(sep + 3),
  };
}

/**
 * Keep the currently focused item selected across live snapshots, and when the
 * focused item disappears (resolved, expired, or cancelled), retain its list
 * slot by clamping to the next available item.
 */
export function resolveNeedSelection(
  ids: readonly string[],
  selectedId: string | undefined,
  fallbackIndex: number,
): { id: string | undefined; index: number } {
  if (ids.length === 0) {
    return { id: undefined, index: -1 };
  }
  if (selectedId !== undefined) {
    const found = ids.indexOf(selectedId);
    if (found !== -1) {
      return { id: selectedId, index: found };
    }
  }
  const index = Math.max(0, Math.min(fallbackIndex, ids.length - 1));
  return { id: ids[index], index };
}

export interface NeedPresentation {
  eyebrowOrigin: string;
  title: string;
  preview: string;
  body: string;
  isLong: boolean;
}

/** Derive consistent titles, origins, and plain-text previews for each Need kind. */
export function describeNeed(item: Need): NeedPresentation {
  switch (item.kind) {
    case "review": {
      const { source, subject } = splitNeedOrigin(item.origin);
      const preview = stripMarkdownPreview(item.summary);
      return {
        eyebrowOrigin: subject ? source : item.origin,
        title: subject || item.origin,
        preview,
        body: item.summary,
        isLong: item.summary.length > 90 || item.summary.includes("\n"),
      };
    }
    case "draft": {
      const preview = stripMarkdownPreview(item.body);
      return {
        eyebrowOrigin: item.origin,
        title: item.title,
        preview,
        body: item.body,
        isLong: item.body.length > 90 || item.body.includes("\n"),
      };
    }
    case "decision": {
      const approval = item.question.computerUse;
      // An approval to operate an app names the app; what follows is what the agent wanted to do.
      if (approval !== undefined) {
        return {
          eyebrowOrigin: item.origin,
          title: computerUseAskTitle(approval),
          preview: [
            computerUseActionWord(approval.tool),
            approval.bundleId,
          ].join(" · "),
          body: "",
          isLong: true,
        };
      }
      const askQuestions = item.question.ask?.questions;
      const firstAsk = askQuestions?.[0];
      const title = firstAsk?.question ?? item.question.prompt;
      const rawContext = item.question.context ?? firstAsk?.header ?? "";
      return {
        eyebrowOrigin: item.origin,
        title,
        preview: stripMarkdownPreview(rawContext),
        body: rawContext,
        isLong: true,
      };
    }
    case "permission": {
      return {
        eyebrowOrigin: item.origin,
        title: uiText("needsScope", {
          sender: item.request.senderId,
          agent: item.agent,
        }),
        preview: "",
        body: "",
        isLong: false,
      };
    }
    case "report": {
      const { source, subject } = splitNeedOrigin(item.origin);
      const preview = stripMarkdownPreview(item.body);
      return {
        eyebrowOrigin: subject ? source : item.origin,
        title: subject || item.origin,
        preview,
        body: item.body,
        isLong: item.body.length > 90 || item.body.includes("\n"),
      };
    }
  }
}

/** Format compact and full timestamps for a Need item (remaining time for pairing permissions, elapsed age otherwise). */
export function formatNeedTime(
  item: Need,
  now: number,
): { short: string; full: string } {
  if (item.kind === "permission") {
    const remaining = Math.max(0, item.at - now);
    if (remaining < 60_000) {
      const label = uiText("needsExpiresUnderOneMin");
      return { short: label, full: label };
    }
    if (remaining < 3_600_000) {
      const label = uiText("needsExpiresMin", {
        count: Math.ceil(remaining / 60_000),
      });
      return { short: label, full: label };
    }
    const label = uiText("needsExpiresHour", {
      count: Math.ceil(remaining / 3_600_000),
    });
    return { short: label, full: label };
  }

  const minutes = Math.floor(Math.max(0, now - item.at) / 60_000);
  if (minutes < 1) {
    return {
      short: uiText("leaderTaskJustNowShort"),
      full: uiText("taskJustNow"),
    };
  }
  if (minutes < 60) {
    return {
      short: uiText("leaderTaskMinShort", { count: minutes }),
      full: uiText("taskAgo", {
        time: uiText("taskMinutes", { count: minutes }),
      }),
    };
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return {
      short: uiText("leaderTaskHourShort", { count: hours }),
      full: uiText("taskAgo", { time: uiText("taskHours", { count: hours }) }),
    };
  }
  const days = Math.floor(hours / 24);
  return {
    short: uiText("leaderTaskDayShort", { count: days }),
    full: uiText("taskAgo", { time: uiText("subDays", { n: days }) }),
  };
}
