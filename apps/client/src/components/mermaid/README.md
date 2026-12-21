# Mermaid Markdown Renderer

Display-only Mermaid rendering for Yuki's `nsh` client, split into three decoupled layers so the diagram engine can be swapped or extended later without touching chat or Markdown callers:

1. **Markdown adapter (`fence.ts`, `editor/plugins/mermaid.tsx`, `components/text.tsx`)**
   Detects fenced `mermaid` blocks (including unclosed streaming fences) and rewrites only `mermaid` `codeBlock` nodes into custom `mermaid` nodes. Message storage and all non-Mermaid Markdown stay untouched.
2. **Presentation shell (`mermaid-block.tsx`, `renderer.ts`)**
   Owns the diagram card, Diagram/Source toggle, Copy source button, inline horizontal scroll, fullscreen zoomable viewer, and safe source fallback. Depends only on the `MermaidRenderer` interface (`prepare(code) -> { kind, width, height, render }`).
3. **Pluggable diagram engine (`sequence-parser.ts`, `sequence-layout.ts`, `sequence-view.tsx`)**
   Zero-dependency `sequenceDiagram` implementation exporting `sequenceDiagramRenderer: MermaidRenderer`.

## Replacing or extending the engine

Implement `MermaidRenderer` in `renderer.ts` (e.g., an official `mermaid` WebView engine or a future `nsh` diagram primitive) and replace or append to `defaultMermaidRenderers` in `mermaid-block.tsx`. No changes to `chatText`, `Markdown`, or message components are required.
