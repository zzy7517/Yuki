import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { palette } from "../src/components/theme";
import {
  buildSequenceVectorSvg,
  hasMermaidFence,
  hasUnclosedMermaidFence,
  layoutSequenceDiagram,
  parseMermaid,
  resolveMermaidDiagram,
  sequenceDiagramRenderer,
} from "../src/components/mermaid";
import {
  TASK_196_LOOMR_MERMAID,
  TASK_196_ORCA_MERMAID,
} from "./fixtures/mermaid-task-196-data";

const fixture = "./fixtures/mermaid-markdown.tsx";

test("parser and layout handle both real #196 sequence diagrams without truncation or syntax drops", () => {
  const orca = parseMermaid(TASK_196_ORCA_MERMAID);
  expect(orca.ok).toBe(true);
  if (!orca.ok) {
    return;
  }
  expect(orca.diagram.participants.map((p) => p.id)).toEqual([
    "User",
    "Coord",
    "RT",
    "W",
  ]);
  expect(expectPresent(orca.diagram.participants[0]).kind).toBe("actor");
  const orcaLayout = layoutSequenceDiagram(orca.diagram);
  // Every participant label is preserved completely without ellipsis truncation.
  expect(orcaLayout.participants.map((p) => p.lines.join(" "))).toEqual([
    "用户 [人工]",
    "Coordinator / Bot [模型]",
    "Orca Runtime + SQLite [代码]",
    "Worker (Chat或PTY) [模型]",
  ]);
  expect(orcaLayout.messages.length).toBe(22);
  expect(orcaLayout.notes.length).toBe(2);
  expect(orcaLayout.blocks.length).toBe(3); // 1 alt/else + 2 opt
  // Special characters like <runId> and -> inside labels remain intact.
  const allOrcaText = orcaLayout.messages
    .map((m) => m.lines.join(""))
    .join("\n");
  expect(allOrcaText).toContain("<runId>");
  expect(allOrcaText).toContain("<3句证据>");
  expect(allOrcaText).toContain("reconcileLifecycleMessage");
  expect(allOrcaText).toContain("settleWorkerReport");
  const orcaSvg = buildSequenceVectorSvg(orcaLayout, {
    lifeline: "#45454f",
    arrow: "#fafafa",
    blockBorder: "#45454f",
    blockDivider: "#45454f",
    actor: "#fafafa",
  });
  expect(orcaSvg).toContain("<svg ");
  expect(orcaSvg).toContain("stroke-dasharray");

  const loomr = parseMermaid(TASK_196_LOOMR_MERMAID);
  expect(loomr.ok).toBe(true);
  if (!loomr.ok) {
    return;
  }
  expect(loomr.diagram.participants.map((p) => p.id)).toEqual([
    "User",
    "Lead",
    "Ledger",
    "Rec",
    "W",
  ]);
  const loomrLayout = layoutSequenceDiagram(loomr.diagram);
  expect(
    loomrLayout.participants.map((p) =>
      p.lines.join("\n").replaceAll("/\n", "/").replaceAll("\n", " "),
    ),
  ).toEqual([
    "用户 [人工]",
    "Guarded Lead [模型]",
    "feed-v2.jsonl + serve/guard [代码]",
    "Reconciler + Kernel [代码]",
    "Worker (hc/rex 终端) [模型]",
  ]);
  // Nested alt inside else must be laid out inside its parent block and never clip right.
  expect(loomrLayout.blocks.some((b) => b.depth === 1)).toBe(true);
  for (const note of loomrLayout.notes) {
    expect(note.x).toBeGreaterThanOrEqual(0);
    expect(note.x + note.width).toBeLessThanOrEqual(loomrLayout.width);
  }
  const allLoomrBlockText = loomrLayout.blocks
    .flatMap((b) => b.sections.flatMap((s) => s.lines))
    .join("\n");
  expect(allLoomrBlockText).toContain("bounces<1");
});

test("fence helpers detect streaming unclosed mermaid blocks and reject syntax/unsupported diagrams", () => {
  expect(hasMermaidFence("plain text")).toBe(false);
  expect(hasMermaidFence("```ts\nconst a = 1;\n```")).toBe(false);
  expect(hasMermaidFence("```mermaid\nsequenceDiagram\n```")).toBe(true);
  expect(
    hasUnclosedMermaidFence("```mermaid\nsequenceDiagram\n  A->>B: hi"),
  ).toBe(true);
  expect(
    hasUnclosedMermaidFence("```mermaid\nsequenceDiagram\n  A->>B: hi\n```"),
  ).toBe(false);

  expect(
    parseMermaid("sequenceDiagram\n  alt unclosed\n    A->>B: hi"),
  ).toEqual({ ok: false, reason: "syntax" });
  expect(parseMermaid("gantt\n  title Plan")).toEqual({
    ok: false,
    reason: "unsupported",
  });
  expect(parseMermaid("   ")).toEqual({ ok: false, reason: "empty" });
});

test("resolveMermaidDiagram dispatches through pluggable renderers in order", () => {
  const custom = {
    name: "custom-flowchart",
    prepare(code: string) {
      if (!code.trim().startsWith("flowchart")) {
        return undefined;
      }
      return {
        kind: "diagram" as const,
        width: 320,
        height: 160,
        render: () => null as never,
      };
    },
  };
  const seq = resolveMermaidDiagram(TASK_196_ORCA_MERMAID, [
    custom,
    sequenceDiagramRenderer,
  ]);
  expect(seq?.kind).toBe("sequence");
  const flow = resolveMermaidDiagram("flowchart LR\n  A --> B", [
    sequenceDiagramRenderer,
    custom,
  ]);
  expect(flow?.kind).toBe("diagram");
  expect(flow?.width).toBe(320);
  expect(
    resolveMermaidDiagram("gantt\n  title Plan", [
      sequenceDiagramRenderer,
      custom,
    ]),
  ).toBeUndefined();
});

test("task #196 message renders both diagrams by default, supports source toggle, copy, expand, and keeps normal Markdown", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 900,
    locale: "en-US",
    colorScheme: "dark",
  });

  await app.waitFor("id:mermaid-card");
  // Both #196 mermaid blocks render as graphical diagram cards, not fallbacks.
  expect(app.count("id:mermaid-card")).toBe(2);
  expect(app.count("id:mermaid-fallback")).toBe(0);

  const joined = () => app.texts().join("\n");
  const normalized = () => joined().replaceAll(/\s+/gu, " ");
  expect(normalized()).toContain("用户 [人工]");
  expect(normalized()).toContain("Coordinator / Bot [模型]");
  expect(normalized()).toContain("Orca Runtime + SQLite [代码]");
  expect(normalized()).toContain("Worker (Chat或PTY) [模型]");
  expect(joined()).toContain("<runId>");
  expect(joined()).toContain("bounces<1");
  // Short bracketed tags like [模型] stay intact rather than splitting mid-tag.
  expect(joined()).not.toContain("[模\n型]");
  // Ordinary Markdown table and ts code block remain intact.
  expect(joined()).toContain("纯代码控制面");
  expect(joined()).toContain("const keepNormalCode = true;");

  // Both cards fit within desktop and narrow mobile viewports without overflow.
  const collectCards = (
    nodes: ReturnType<typeof app.layoutTree>,
  ): { width: number; height: number }[] =>
    nodes.flatMap((n) => [
      ...(n.testID === "mermaid-card"
        ? [{ width: n.frame.width, height: n.frame.height }]
        : []),
      ...collectCards(n.children),
    ]);
  const desktopCards = collectCards(app.layoutTree());
  expect(desktopCards.length).toBe(2);
  for (const card of desktopCards) {
    expect(card.width).toBeGreaterThan(200);
    expect(card.width).toBeLessThanOrEqual(1280);
    expect(card.height).toBeGreaterThan(400);
  }

  await app.setViewport(390, 844);
  const narrowCards = collectCards(app.layoutTree());
  expect(narrowCards.length).toBe(2);
  for (const card of narrowCards) {
    expect(card.width).toBeLessThanOrEqual(390);
  }
  await app.setViewport(1280, 900);

  // Switch to single-diagram message to test theme styles, copy, source toggle, and fullscreen zoom.
  await app.press("label:Tab Single");
  await app.waitFor("id:single-pane >> id:mermaid-card");

  const darkCardStyle = app.viewStyle("id:single-pane >> id:mermaid-card");
  expect(darkCardStyle?.backgroundColor).toBe(`${palette("dark").canvas}ff`);

  // Switching to light theme updates colors cleanly.
  await app.setColorScheme("light");
  const lightCardStyle = app.viewStyle("id:single-pane >> id:mermaid-card");
  expect(lightCardStyle?.backgroundColor).toBe(`${palette("light").canvas}ff`);

  // Copy source writes exact original #196 mermaid source to clipboard.
  await app.press("id:single-pane >> label:Copy code");
  expect(app.clipboard()).toBe(TASK_196_ORCA_MERMAID);

  // Toggle Source shows raw Mermaid source, then toggles back to Diagram.
  await app.press("id:single-pane >> text:Source");
  await app.waitFor("id:mermaid-source-code");
  expect(joined()).toContain("actor User as 用户 [人工]");
  await app.press("id:single-pane >> text:Diagram");
  await app.waitUntil(() => !app.shows("id:mermaid-source-code"));

  // Expand opens fullscreen zoomable viewer and Close dismisses it.
  await app.press("id:single-pane >> label:Expand");
  await app.waitFor("id:mermaid-fullscreen-dialog");
  expect(app.shows("text:100%")).toBe(true);
  await app.press("id:mermaid-fullscreen-dialog >> label:Zoom in");
  await app.waitFor("text:125%");
  await app.press("id:mermaid-fullscreen-dialog >> label:Zoom out");
  await app.waitFor("text:100%");
  await app.press("id:mermaid-fullscreen-dialog >> label:Fit");
  await app.press("id:mermaid-fullscreen-dialog >> label:Close");
  await app.waitUntil(() => !app.shows("id:mermaid-fullscreen-dialog"));
});

test("execution transcript detail view (<Markdown>) renders #196 mermaid diagram by default", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 900,
    locale: "en-US",
  });

  await app.press("label:Tab Transcript");
  await app.waitFor("id:transcript-pane >> id:mermaid-card");
  expect(app.count("id:transcript-pane >> id:mermaid-card")).toBe(1);
  expect(app.texts().join("\n").replaceAll(/\s+/gu, " ")).toContain(
    "Orca Runtime + SQLite [代码]",
  );
  expect(app.texts().join("\n")).toContain("<runId>");
});

test("streaming unclosed mermaid falls back safely to copyable source, then renders once completed", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 900,
    locale: "en-US",
  });

  await app.press("label:Tab Streaming");
  await app.waitFor("id:streaming-pane >> id:mermaid-fallback");
  expect(app.count("id:streaming-pane >> id:mermaid-card")).toBe(0);
  expect(app.shows("text:Streaming…")).toBe(true);
  await app.press("id:streaming-pane >> label:Copy code");
  expect(app.clipboard()).toContain("User->>Coord: 1. 派发任务");

  await app.press("label:Finish Stream");
  await app.waitFor("id:streaming-pane >> id:mermaid-card");
  expect(app.count("id:streaming-pane >> id:mermaid-fallback")).toBe(0);
  expect(app.texts().join("\n")).toContain("2. 返回结果");
});

test("syntax error and unsupported diagram types safely fall back to copyable source", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 900,
    locale: "en-US",
  });

  await app.press("label:Tab Fallbacks");
  await app.waitFor("id:fallback-pane >> id:mermaid-fallback");
  expect(app.count("id:fallback-pane >> id:mermaid-card")).toBe(0);
  expect(app.count("id:fallback-pane >> id:mermaid-fallback")).toBe(2);

  await app.press("id:syntax-error-case >> label:Copy code");
  expect(app.clipboard()).toContain("alt 未闭合分支");

  await app.press("id:unsupported-case >> label:Copy code");
  expect(app.clipboard()).toContain("gantt");
});
