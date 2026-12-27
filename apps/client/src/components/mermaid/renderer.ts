import type { JSX } from "nsh";

/**
 * A prepared diagram ready to be mounted inside the shared Mermaid card and
 * fullscreen viewer. Renderers only draw at natural pixel size (`width` x `height`);
 * scrolling, zooming, fullscreen dialog, source toggle, copy, and fallback stay
 * in `MermaidBlock`.
 */
export interface PreparedMermaidDiagram {
  readonly kind: "sequence" | "diagram";
  readonly width: number;
  readonly height: number;
  readonly render: () => JSX.Element;
}

/**
 * Pluggable Mermaid renderer boundary.
 *
 * To replace the built-in renderer (for example with a future `nsh` diagram
 * primitive or a bundled `mermaid` WebView) or add more diagram kinds, implement
 * this interface and register it in `resolveMermaidDiagram`.
 */
export interface MermaidRenderer {
  readonly name: string;
  readonly prepare: (code: string) => PreparedMermaidDiagram | undefined;
}

export function resolveMermaidDiagram(
  code: string,
  renderers: readonly MermaidRenderer[],
): PreparedMermaidDiagram | undefined {
  for (const renderer of renderers) {
    const prepared = renderer.prepare(code);
    if (prepared) {
      return prepared;
    }
  }
  return undefined;
}
