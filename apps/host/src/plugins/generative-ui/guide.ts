/**
 * Progressive-disclosure recipes for `read_widget_guide`, aligned with
 * `apps/client/src/pages/chat/widgets/widget-document.ts` (Tone UI CSS variables,
 * SVG classes, CSP allowlist, and `window.sendPrompt` click-back contract).
 */

export const WIDGET_GUIDE_TOPICS = [
  "overview",
  "charts",
  "diagrams",
  "forms",
  "tables",
  "interactive",
] as const;

export type WidgetGuideTopic = (typeof WIDGET_GUIDE_TOPICS)[number];

const GUIDES: Record<WidgetGuideTopic, string> = {
  overview: `# Yuki Generative UI Widget Guide

Widgets render inside an isolated dual-layer sandbox (\`#root\`) with automatic light/dark Tone UI theme sync and auto-height sizing (up to 1200px).

## Rules
- Pass an HTML fragment only (no \`<!doctype>\`, \`<html>\`, \`<head>\`, or \`<body>\` wrapper needed; \`<style>\` and \`<script>\` are supported).
- Max size: 60,000 characters. Use \`write_artifact\` instead for large dashboards (>60KB), multi-version reports, or deliverables that need persistent KV storage / export.
- Allowed script CDNs (CSP): \`https://cdnjs.cloudflare.com/...\` and \`https://cdn.jsdelivr.net/npm/...\`. All network fetch/XHR/external images are blocked by CSP—inline your data as JSON in \`<script>\`.
- Never hardcode light/dark hex backgrounds or ink colors; use the built-in CSS variables so both light and dark modes stay crisp:
  - Text: \`var(--color-text-primary)\`, \`var(--color-text-secondary)\`, \`var(--color-text-tertiary)\`
  - Surfaces: \`var(--color-background-primary)\`, \`var(--color-background-secondary)\`, \`var(--color-background-info|success|warning|danger)\`
  - Borders: \`var(--color-border-primary)\`, \`var(--color-border-secondary)\`, \`var(--color-border-tertiary)\`
  - Accents & chart palette: \`var(--color-text-info|success|warning|danger)\`, \`var(--color-series-1)\` .. \`var(--color-series-6)\`
  - Fonts: \`var(--font-sans)\`, \`var(--font-mono)\`
- Streaming: HTML patches live while streaming; \`<script>\` executes once the tool call completes. Keep initial HTML meaningful even before JS runs.
- User feedback loop: call \`window.sendPrompt("...")\` inside a real user \`click\` handler to populate the chat composer with the user's selection or form summary.`,

  charts: `# Charts Recipe (SVG or Chart.js / D3)

- For simple bar, line, sparkline, or donut charts, prefer zero-dependency inline SVG using \`var(--color-series-1)\`.. \`var(--color-series-6)\` so it renders instantaneously with zero CDN latency.
- For complex statistical plots or zoomable charts, load pinned UMD builds from \`https://cdn.jsdelivr.net/npm/\` or \`https://cdnjs.cloudflare.com/\` (e.g. Chart.js 4 or D3 7).
- Use \`viewBox\` + \`width="100%"\` for responsive fit across desktop and mobile widths.
- Add hover tooltips or filter pills with local JS recomputation so users can slice series without another model round-trip.`,

  diagrams: `# Diagrams Recipe (Built-in SVG Classes)

Yuki's widget stylesheet predefines clean architectural diagram classes that adapt to light & dark themes automatically:
- Node containers: \`<g class="c-blue">\` (also \`c-teal\`, \`c-amber\`, \`c-red\`, \`c-purple\`, \`c-gray\`) containing \`<rect rx="4" .../>\` + \`<text class="th">Title</text>\` + \`<text class="ts">Subtitle</text>\`.
- Neutral box: \`<rect class="box" .../>\` with \`<text class="t">Label</text>\`.
- Connectors: \`<path class="arr" marker-end="url(#arrow)" .../>\` and dashed guide \`<line class="leader" .../>\`.
- Clicking any node can either reveal an inline detail inspector below the SVG or call \`window.sendPrompt("Explain the <node> component in detail")\`.`,

  forms: `# Decision Forms & Action Cards Recipe

Use forms when asking the user to pick between architecture options, configure parameters, or approve a checklist:
- Keep controls clean and compact using native \`<button>\`, \`<select>\`, \`<input type="range">\`, checkboxes, and radio groups (already themed by the widget stylesheet).
- Compute live previews (e.g. estimated cost, timeline, or config JSON) locally as controls change.
- Attach a single primary submit button whose \`click\` handler formats a concise structured summary and calls \`window.sendPrompt(summary)\`.
- Note: \`window.sendPrompt(text)\` only runs synchronously inside a trusted user \`click\` event (max 8,192 chars).`,

  tables: `# Interactive Tables & Comparisons Recipe

- Render native \`<table>\` with sortable column headers, search filter \`<input>\`, or status filter pills.
- Use \`font-family: var(--font-mono); font-variant-numeric: tabular-nums;\` for numeric/metric columns.
- Highlight deltas with \`var(--color-background-success)\` / \`var(--color-background-danger)\` badges.
- Include row-level action buttons (e.g. "Inspect" / "Pick option") that call \`window.sendPrompt(...)\`.`,

  interactive: `# Local Recomputation & Simulators Recipe

Ideal for interactive calculators, sliders, parameter tuning, and live sandboxes:
- Hold state in a small plain JS object and re-render DOM/SVG smoothly on \`input\` events—zero model latency.
- Provide sensible defaults + preset scenario buttons (e.g. "Conservative", "Balanced", "Aggressive") so the widget is immediately insightful on load.
- Add a "Send current settings to chat" button calling \`window.sendPrompt(...)\` so the user can hand tuned parameters back to the agent.`,
};

export function widgetGuideFor(topic?: string): string {
  if (!topic) return GUIDES.overview;
  const normalized = topic.trim().toLowerCase() as WidgetGuideTopic;
  return GUIDES[normalized] ?? GUIDES.overview;
}
