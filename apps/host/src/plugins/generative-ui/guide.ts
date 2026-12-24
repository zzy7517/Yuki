import {
  YUKI_OPENUI_LIBRARY,
  generateOpenUiPrompt,
} from "@yuki/client-contracts";

/**
 * Progressive-disclosure recipes for `read_widget_guide`, covering both
 * Yuki's native OpenUI Lang renderer (`render_ui`) and its dual-layer HTML
 * sandbox (`show_widget`).
 */

export const WIDGET_GUIDE_TOPICS = [
  "overview",
  "openui",
  "diff",
  "walkthrough",
  "charts",
  "diagrams",
  "forms",
  "tables",
  "interactive",
] as const;

export type WidgetGuideTopic = (typeof WIDGET_GUIDE_TOPICS)[number];

const OPENUI_SPEC = generateOpenUiPrompt(YUKI_OPENUI_LIBRARY);

const GUIDES: Record<WidgetGuideTopic, string> = {
  overview: `# Yuki Generative UI Guide (v2: Native OpenUI Lang + HTML Sandbox)

Yuki provides two inline Generative UI tools—choose the lighter native engine whenever possible:

1. **\`render_ui(title, code)\` — Native OpenUI Lang (Preferred Default)**
   - Renders natively in Yuki's \`nsh\` UI across Web, macOS, and Android with zero WebView overhead, automatic Tone UI light/dark theme, no 1200px height cap, and direct host actions (\`@OpenDiff\`, \`@OpenFile\`, \`@ToAssistant\`, \`@Copy\`, \`@Set\`, \`@Toggle\`).
   - Best for: **inline code diffs with line-by-line modification explanations (\`DiffHunk\` / \`DiffRef\` + \`Annotation\`)**, multi-file change walkthroughs, architecture comparisons, checklists, and decision action cards.
   - Call \`read_widget_guide(topic="diff")\` or \`read_widget_guide(topic="openui")\` for exact signatures and examples.

2. **\`show_widget(title, widget_code)\` — Dual-Layer HTML Sandbox**
   - Renders an HTML/SVG/CSS/JS fragment inside \`#root\` (max 60,000 chars, auto-height up to 1200px) with 120ms live DOM patching and \`window.sendPrompt("...")\` on user click.
   - Best for: custom SVG diagrams, Chart.js/D3 charts, live calculators/sliders, or freeform canvas visuals.
   - Allowed CDNs (CSP): \`https://cdnjs.cloudflare.com/...\` and \`https://cdn.jsdelivr.net/npm/...\`. All network fetch/XHR/external images are blocked—inline data as JSON.
   - Always use Tone UI CSS variables (\`var(--color-text-primary)\`, \`var(--color-background-primary)\`, \`var(--color-series-1..6)\`)—never hardcode light/dark hex colors.

3. **\`write_artifact\` — Persistent Deliverables**
   - Use \`write_artifact\` for large (>60KB), multi-version, or exportable reports/dashboards meant to outlive chat scroll.`,

  openui: `${OPENUI_SPEC}

## Quick Example
\`\`\`openui
$showDetails = false
root = Walkthrough("Migration Summary", "Two modules updated cleanly.", [metrics, actions], "Low Risk", "success")
metrics = Stack([m1, m2], "row")
m1 = Metric("Files", 2, null, "info")
m2 = Metric("Tests", "14 passed", "+4 new", "success")
actions = ActionBar([
  Button($showDetails ? "Hide details" : "Show details", @Toggle($showDetails), "ghost"),
  Button("Add edge-case tests", @ToAssistant("Please add edge-case tests for the migration"), "primary")
])
\`\`\``,

  diff: `# Inline Code Diff & Modification Explanation Recipe (\`render_ui\`)

Use \`render_ui\` to draw code diffs and modification explanations directly inside your chat reply.

## Choosing \`DiffRef\` vs \`DiffHunk\`
- **Changes already in the current task/workspace**: prefer \`DiffRef(file, annotations?, hunkIndex?, summary?, fromLine?, toLine?)\`. Yuki's host resolves the exact real \`git diff\` from the local or SSH worktree—**zero hallucinated code and 70-80% fewer tokens**.
- **Proposed/unapplied changes or standalone snippets**: use \`DiffHunk(file, patch, annotations?, startLine?, summary?)\` with a standard unified diff string (\`@@ -old,n +new,m @@\` and \`-\` / \`+\` / \` \` lines).

## Anchoring Explanations with \`Annotation\`
- \`Annotation(line, label, body, tone?)\` anchors an explanation card right beneath line \`line\` (new-file line number, or old-file line number on deleted lines). Use \`line = 0\` for a hunk-level rationale banner.
- Tones: \`"info"\`, \`"success"\`, \`"warning"\`, \`"danger"\`, \`"neutral"\`.

## Worked Example (Inline Diff + Per-Line Explanations + Actions)
\`\`\`openui
root = Walkthrough("Fix concurrent publish race", "Serialized per-artifact writes and guarded reconnect snapshots.", [g1, g2, actions], "2 files", "info")

g1 = Section("1. Serialize staging rename", [h1], "Prevents concurrent publishes from overwriting the same .staging temp file.")
h1 = DiffHunk("apps/host/src/artifacts/store.ts", "@@ -142,4 +142,6 @@\\n const tmp = stagingPath(id);\\n-await rename(tmp, dest);\\n+await withArtifactLock(id, async () => {\\n+  await rename(tmp, dest);\\n+});", [a1, a2], 142, "Serialized write lock")
a1 = Annotation(143, "Why changed", "Two parallel publishes for the same artifactId previously raced on rename(tmp, dest).", "warning")
a2 = Annotation(144, "Safety guarantee", "withArtifactLock queues same-ID writes without blocking other artifacts.", "success")

g2 = Section("2. Live workspace hunk reference", [h2], "Reads the exact committed/working diff from the active worktree.")
h2 = DiffRef("apps/client/src/services/artifacts.ts", [a3], 0, "Reconnect snapshot guard")
a3 = Annotation(0, "Key invariant", "Only mark an artifact deleted when version > 0 so initial hello frames never false-positive.", "info")

actions = ActionBar([
  Button("Open store.ts", @OpenDiff("apps/host/src/artifacts/store.ts", 143), "default"),
  Button("Add concurrency test", @ToAssistant("Please add a unit test covering concurrent publish on the same artifactId"), "primary")
])
\`\`\``,

  walkthrough: `# Multi-Step Change Walkthrough & Review Recipe (\`render_ui\`)

Combine \`Walkthrough\`, \`Tabs\`, \`Section\`, \`DiffRef\`/\`DiffHunk\`, \`Checklist\`, and \`ActionBar\` so readers can inspect changes by logical layer or file without leaving the chat message:

\`\`\`openui
root = Walkthrough("Refactor Auth Middleware", "Split token parsing from session lookup and tightened error mapping.", [summaryRow, tabs, actions], "Medium Risk", "warning")
summaryRow = Stack([m1, m2, m3], "row")
m1 = Metric("Files", 3)
m2 = Metric("Diff", "+48 / -31", null, "info")
m3 = Metric("Breaking", "None", null, "success")

tabs = Tabs([t1, t2], "by-layer")
t1 = Tab("by-layer", "By Logical Layer", [sec1])
t2 = Tab("checklist", "Review Checklist", [checks])

sec1 = Section("Token verification", [note1, d1], "Isolated pure parsing for deterministic tests.")
note1 = Callout("Backwards compatible", "Legacy bearer headers continue to work during rollout.", "info")
d1 = DiffRef("src/auth/verify.ts", [ann1], 0)
ann1 = Annotation(0, "What to verify", "Check clock-skew tolerance remains 60 seconds.", "warning")

checks = Checklist(["Verify expired token returns 401", "Confirm SSH relay path still attaches token"], "Follow-ups", "Send checked items")
actions = ActionBar([
  Button("Open verify.ts", @OpenFile("src/auth/verify.ts", 1), "default"),
  Button("Run auth tests", @ToAssistant("Run the auth middleware unit tests and report results"), "primary")
])
\`\`\``,

  charts: `# Charts Recipe (\`show_widget\` HTML/SVG or Chart.js / D3)

- For simple bar, line, sparkline, or donut charts, prefer zero-dependency inline SVG using \`var(--color-series-1)\`.. \`var(--color-series-6)\` so it renders instantaneously with zero CDN latency.
- For complex statistical plots or zoomable charts, load pinned UMD builds from \`https://cdn.jsdelivr.net/npm/\` or \`https://cdnjs.cloudflare.com/\` (e.g. Chart.js 4 or D3 7).
- Use \`viewBox\` + \`width="100%"\` for responsive fit across desktop and mobile widths.
- Add hover tooltips or filter pills with local JS recomputation so users can slice series without another model round-trip.`,

  diagrams: `# Diagrams Recipe (\`show_widget\` Built-in SVG Classes)

Yuki's widget stylesheet predefines clean architectural diagram classes that adapt to light & dark themes automatically:
- Node containers: \`<g class="c-blue">\` (also \`c-teal\`, \`c-amber\`, \`c-red\`, \`c-purple\`, \`c-gray\`) containing \`<rect rx="4" .../>\` + \`<text class="th">Title</text>\` + \`<text class="ts">Subtitle</text>\`.
- Neutral box: \`<rect class="box" .../>\` with \`<text class="t">Label</text>\`.
- Connectors: \`<path class="arr" marker-end="url(#arrow)" .../>\` and dashed guide \`<line class="leader" .../>\`.
- Clicking any node can either reveal an inline detail inspector below the SVG or call \`window.sendPrompt("Explain the <node> component in detail")\`.`,

  forms: `# Decision Forms & Action Cards Recipe

- For simple checklists, option pickers, or action cards, prefer native \`render_ui\` with \`Checklist\` / \`ActionBar\` / \`Button\` (\`@ToAssistant\`).
- For sliders, range calculators, or multi-field forms, use \`show_widget\` with native \`<button>\`, \`<select>\`, \`<input type="range">\`, checkboxes, and radio groups, calling \`window.sendPrompt(summary)\` inside a real user \`click\` handler (max 8,192 chars).`,

  tables: `# Interactive Tables & Comparisons Recipe

- For crisp comparison tables inside chat messages, prefer native \`render_ui\` with \`Table(columns, rows, caption?)\` and \`Badge\` / \`Metric\` cards.
- For large sortable/filterable grids, use \`show_widget\` with native \`<table>\`, \`font-family: var(--font-mono); font-variant-numeric: tabular-nums;\`, and row-level buttons calling \`window.sendPrompt(...)\`.`,

  interactive: `# Local Recomputation & Simulators Recipe

- For toggleable views, collapsible groups, and checklists, prefer native \`render_ui\` with \`$state\` variables and \`@Set\` / \`@Toggle\` / \`@Reset\`.
- For continuous sliders, parameter simulators, or canvas demos, use \`show_widget\` with local JS state and a "Send current settings to chat" button calling \`window.sendPrompt(...)\`.`,
};

export function isWidgetGuideTopic(value: string): value is WidgetGuideTopic {
  return WIDGET_GUIDE_TOPICS.some((topic) => topic === value);
}

export function widgetGuideFor(topic?: string): string {
  if (topic === undefined || topic.trim() === "") {
    return GUIDES.overview;
  }
  const normalized = topic.trim().toLowerCase();
  return isWidgetGuideTopic(normalized) ? GUIDES[normalized] : GUIDES.overview;
}
