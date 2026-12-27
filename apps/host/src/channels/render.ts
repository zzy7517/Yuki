/**
 * Agent markdown as each platform will render it. Discord and DingTalk take
 * markdown of their own, so theirs is the text itself. Telegram is sent as
 * HTML, which fails the whole message if a character is left unescaped, so
 * anything that is not a tag we mean is escaped. Slack's mrkdwn uses one star
 * for bold and angle brackets for a link.
 */
import { closesFence, openingFence, type Fence } from "./markdown";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** Telegram `parse_mode: "HTML"`. */
export function telegramHtml(markdown: string): string {
  const lines = markdown
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .split("\n");
  const out: string[] = [];
  let open: Fence | undefined;
  let lang = "";
  let code: string[] = [];
  for (const line of lines) {
    if (open !== undefined) {
      if (closesFence(line, open)) {
        out.push(codeBlock(lang, code));
        open = undefined;
        lang = "";
        code = [];
      } else {
        code.push(line);
      }
      continue;
    }
    const fence = openingFence(line);
    if (fence !== undefined && line.trim() === fence.open) {
      open = fence;
      lang = /^[A-Za-z0-9_+-]+$/u.test(fence.lang) ? fence.lang : "";
      continue;
    }
    out.push(formatLine(line));
  }
  if (open !== undefined) {
    out.push(codeBlock(lang, code));
  }
  return out.join("\n").replace(/\n+$/u, "");
}

function codeBlock(lang: string, lines: readonly string[]): string {
  const body = escapeHtml(lines.join("\n"));
  if (lang === "") {
    return `<pre>${body}</pre>`;
  }
  return `<pre><code class="language-${lang}">${body}</code></pre>`;
}

function formatLine(line: string): string {
  const heading = /^(#{1,6})\s+(.*)$/u.exec(line);
  if (heading !== null) {
    return `<b>${inline(heading[2] ?? "")}</b>`;
  }
  return inline(line);
}

/** Inline code, bold, italic, and links. Everything else is escaped. */
function inline(text: string): string {
  let at = 0;
  let out = "";
  while (at < text.length) {
    if (text.startsWith("**", at)) {
      const end = text.indexOf("**", at + 2);
      if (end !== -1) {
        out += `<b>${inline(text.slice(at + 2, end))}</b>`;
        at = end + 2;
        continue;
      }
    }
    if (text[at] === "`") {
      const end = text.indexOf("`", at + 1);
      if (end !== -1) {
        out += `<code>${escapeHtml(text.slice(at + 1, end))}</code>`;
        at = end + 1;
        continue;
      }
    }
    if (text[at] === "[") {
      const link = /^\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/u.exec(
        text.slice(at),
      );
      if (link !== null) {
        out += `<a href="${escapeHtml(link[2] ?? "")}">${inline(link[1] ?? "")}</a>`;
        at += link[0].length;
        continue;
      }
    }
    if (text[at] === "*" && text[at + 1] !== "*") {
      const end = text.indexOf("*", at + 1);
      if (end > at + 1 && text[end + 1] !== "*") {
        out += `<i>${inline(text.slice(at + 1, end))}</i>`;
        at = end + 1;
        continue;
      }
    }
    const point = text.codePointAt(at) ?? 0;
    const ch = String.fromCodePoint(point);
    out += escapeHtml(ch);
    at += ch.length;
  }
  return out;
}

/** Discord renders ordinary markdown in `content`. Nothing is rewritten. */
export function discordMarkdown(markdown: string): string {
  return markdown.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

/**
 * DingTalk's markdown message understands headings, bold, italic, links, and
 * lists. The text is that markdown; the message type is chosen by the sender.
 */
export function dingtalkMarkdown(markdown: string): string {
  return markdown.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

/** The short title a DingTalk markdown message requires. The body is not cut here. */
export function dingtalkTitle(markdown: string): string {
  const line = markdown.split("\n").find((row) => row.trim() !== "") ?? "";
  const plain = line
    .replace(/^#{1,6}\s+/u, "")
    .replaceAll(/[*_`]/gu, "")
    .trim();
  const title = plain === "" ? "回复" : plain;
  return title.length <= 40 ? title : `${title.slice(0, 40)}…`;
}

/** Slack mrkdwn: one star is bold, a link is `<url|label>`. Code is left as code. */
export function slackMrkdwn(markdown: string): string {
  const saved: string[] = [];
  const stash = (value: string): string => {
    const token = `\u0000${saved.length}\u0000`;
    saved.push(value);
    return token;
  };
  let text = markdown.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  text = text.replaceAll(/```[^\n]*\n[\s\S]*?```/gu, (block) => stash(block));
  text = text.replaceAll(/`[^`\n]+`/gu, (code) => stash(code));
  text = text.replaceAll(
    /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/gu,
    (_match, label: string, url: string) => stash(`<${url}|${label}>`),
  );
  text = text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  text = text.replaceAll(/^#{1,6}\s+(.+)$/gmu, (_match, title: string) =>
    stash(`*${title.replaceAll("**", "").trim()}*`),
  );
  text = text.replaceAll(/\*\*([^*\n]+)\*\*/gu, (_match, inner: string) =>
    stash(`*${inner}*`),
  );
  text = text.replaceAll(/\*([^*\n]+)\*/gu, (_match, inner: string) =>
    stash(`_${inner}_`),
  );
  text = text.replaceAll(/~~([^~\n]+)~~/gu, (_match, inner: string) =>
    stash(`~${inner}~`),
  );
  for (let index = saved.length - 1; index >= 0; index -= 1) {
    text = text.replaceAll(`\u0000${index}\u0000`, saved[index] ?? "");
  }
  return text;
}
