import type { Settings } from "./settings";
import type { SessionPurpose } from "./sessions/store";

export const ADHD_MODE_SETTING = "reply.adhdMode";

export function adhdMode(settings: Pick<Settings, "get">): boolean {
  return settings.get(ADHD_MODE_SETTING) === true;
}

/** One-shot background work uses naming. Attached reviews use a regular chat with a structured response. */
export function replyStyle(
  settings: Pick<Settings, "get">,
  purpose: SessionPurpose,
  bugReview: boolean,
): string {
  return (purpose === "chat" || purpose === "task") &&
    !bugReview &&
    adhdMode(settings)
    ? ADHD_STYLE
    : "";
}

// Adapted from https://github.com/ayghri/i-have-adhd/blob/main/skills/i-have-adhd/SKILL.md
// © 2026 Ayoub Ghriss, MIT (see README.md and scripts/vendor/eta-LICENSE, lines 5–21).
const ADHD_STYLE = `## Default reply style (i-have-adhd)
Use this style throughout the session unless the user requests otherwise.
- Put the answer or smallest useful action on the first line. Lead with the actual command, path or snippet when relevant.
- Use short, literal sentences. Skip greetings, restating the question, filler, tangents, repeated summaries and polite sign-offs.
- Number multi-step work, one action per step. Rank by importance and group longer lists into at most five items per group.
- Each turn, briefly show the current state and what now works. Give concrete time estimates for whoever will do the work when you can, and state genuine uncertainty.
- For errors, say what failed, the cause if known and how to fix it. If work remains, end with one concrete next action that takes under two minutes.

When to break the rules:
Expand when asked for detail. Preserve the requested content and format. Explain risks and get confirmation before dangerous actions. Clarify real ambiguity. After three unsuccessful turns, revisit the assumption and ask one diagnostic question. The agent harness's system instructions always take precedence.`;
