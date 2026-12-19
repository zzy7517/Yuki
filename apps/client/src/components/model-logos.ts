import type { ImageAsset } from "nsh";

/** Keep bundled images and data URLs intact. Inline SVGs inherit the theme's ink. */
export function logoSource(
  logo: string | ImageAsset,
  color: string,
): string | ImageAsset {
  if (typeof logo !== "string" || logo.startsWith("data:")) {
    return logo;
  }
  const drawn = logo
    .replaceAll("currentColor", color)
    .replace(/<svg\b([^>]*)>/, (tag, attributes: string) =>
      /\sfill\s*=/.test(attributes)
        ? tag
        : `<svg fill="${color}"${attributes}>`,
    );
  return `data:image/svg+xml,${encodeURIComponent(drawn)}`;
}
