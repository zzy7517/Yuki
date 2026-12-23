import type { ImageAsset } from "nsh";

/**
 * Keep bundled images and data URLs intact. Inline SVGs inherit the theme's ink;
 * when `monochrome` is set, hardcoded brand fills/strokes (e.g. Claude's orange)
 * are overridden so the mark stays quiet in low-contrast metadata rows.
 */
export function logoSource(
  logo: string | ImageAsset,
  color: string,
  options?: { monochrome?: boolean },
): string | ImageAsset {
  if (typeof logo !== "string" || logo.startsWith("data:")) return logo;
  let drawn = logo.replaceAll("currentColor", color);
  if (options?.monochrome) {
    // Inverted badge SVGs (black box + white glyph, e.g. droid) drop the solid backing
    // and tint the foreground glyph instead of collapsing into a filled square.
    if (
      /\bfill="#000(?:000)?"/i.test(drawn) &&
      /\bfill="#fff(?:fff)?"/i.test(drawn)
    ) {
      drawn = drawn
        .replace(/\bfill="#000(?:000)?"/gi, 'fill="none"')
        .replace(/\bfill="#fff(?:fff)?"/gi, `fill="${color}"`);
    } else {
      drawn = drawn
        .replace(/\bfill="(?!none\b)[^"]*"/gi, `fill="${color}"`)
        .replace(/\bstroke="(?!none\b)[^"]*"/gi, `stroke="${color}"`);
    }
  }
  drawn = drawn.replace(/<svg\b([^>]*)>/, (tag, attributes: string) =>
    /\sfill\s*=/.test(attributes) ? tag : `<svg fill="${color}"${attributes}>`,
  );
  return `data:image/svg+xml,${encodeURIComponent(drawn)}`;
}
