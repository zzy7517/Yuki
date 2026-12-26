import type {
  MemoryCacheEntry,
  MemorySessionSummary,
} from "@yuki/client-contracts";
import type { ViewStyle } from "nsh";
import type { light } from "../../../components/theme";
import { row } from "../../../components/theme";
import { border, radius, space } from "../../../components/tokens";
import { uiText } from "../../../i18n";

export const spreadRow: ViewStyle = {
  ...row,
  justifyContent: "space-between",
  gap: space[8],
};

const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));

export function formatShortDate(ts: number): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime())
    ? ""
    : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function formatShortDateTime(ts: number): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime())
    ? ""
    : `${formatShortDate(ts)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"] as const;
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${i === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

export function speakerLabel(role: string, kind: string): string {
  if (role === "user") return uiText("memoryBrowserRoleUser");
  if (kind === "task_activity" || kind === "note") {
    return uiText("memoryBrowserRoleTask");
  }
  if (role === "assistant") return uiText("memoryBrowserRoleAssistant");
  if (role === "system") return uiText("memoryBrowserRoleSystem");
  return uiText("memoryBrowserToolGeneric");
}

export const boxStyle = (
  c: typeof light,
  surface: "canvas" | "surface" = "canvas",
  extra?: ViewStyle,
): ViewStyle => ({
  borderWidth: border.hair,
  borderColor: c.border,
  borderRadius: radius.md,
  backgroundColor: c[surface],
  padding: space[12],
  ...extra,
});

/** Read-only in-memory Markdown formatter for a memory scope (never writes `.md` files). */
export function buildScopeMarkdown(input: {
  scopeName: string;
  notes: readonly MemoryCacheEntry[];
  longTermText: string;
  sessions: readonly MemorySessionSummary[];
}): string {
  const lines: string[] = [`# ${input.scopeName}`];
  const lt = input.longTermText.trim();
  if (!input.notes.length && !lt && !input.sessions.length) {
    return `${lines[0]}\n\n${uiText("memoryBrowserMarkdownEmpty")}`;
  }
  if (input.notes.length || lt) {
    lines.push("", `## ${uiText("memoryBrowserTabNotes")}`);
    if (input.notes.length) {
      lines.push(
        "",
        ...input.notes.map((n) => {
          const d = n.sourceDate ?? formatShortDate(n.updatedAt);
          return `- **${n.key}**: ${n.value}${d ? ` (${d})` : ""}`;
        }),
      );
    }
    if (lt) {
      lines.push("", `### ${uiText("memoryBrowserLongTermHeading")}`, "", lt);
    }
  }
  if (input.sessions.length) {
    lines.push("", `## ${uiText("memoryBrowserTabSessions")}`);
    for (const s of input.sessions) {
      const d = formatShortDate(s.updatedAt);
      const cnt = uiText("memoryBrowserSessionCount", { count: s.eventCount });
      lines.push("", `### ${s.title} (${d ? `${d} · ` : ""}${cnt})`);
      if (s.summary?.trim()) lines.push("", s.summary.trim());
    }
  }
  return lines.join("\n");
}
