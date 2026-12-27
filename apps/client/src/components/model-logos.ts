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
  if (typeof logo !== "string" || logo.startsWith("data:")) {
    return logo;
  }
  let drawn = logo.replaceAll("currentColor", color);
  if (options?.monochrome === true) {
    // Inverted badge SVGs (black box + white glyph, e.g. droid) drop the solid backing
    // and tint the foreground glyph instead of collapsing into a filled square.
    if (
      /\bfill="#000(?:000)?"/iu.test(drawn) &&
      /\bfill="#fff(?:fff)?"/iu.test(drawn)
    ) {
      drawn = drawn
        .replaceAll(/\bfill="#000(?:000)?"/giu, 'fill="none"')
        .replaceAll(/\bfill="#fff(?:fff)?"/giu, `fill="${color}"`);
    } else {
      drawn = drawn
        .replaceAll(/\bfill="(?!none\b)[^"]*"/giu, `fill="${color}"`)
        .replaceAll(/\bstroke="(?!none\b)[^"]*"/giu, `stroke="${color}"`);
    }
  }
  drawn = drawn.replace(/<svg\b([^>]*)>/u, (tag, attributes: string) =>
    /\sfill\s*=/u.test(attributes) ? tag : `<svg fill="${color}"${attributes}>`,
  );
  return `data:image/svg+xml,${encodeURIComponent(drawn)}`;
}
