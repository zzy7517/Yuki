import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

const unzip = promisify(gunzip);
const fonts = ["inter.woff2", "dm-sans.woff2", "space-grotesk.woff2"];

export const artifactLibraryNames: readonly string[] = Object.freeze([
  ...fonts,
  "fonts.css",
  "chart.js",
  "d3.js",
  "grid.js",
  "grid.css",
  "jsx.js",
  "katex.js",
  "katex.css",
  "lucide.js",
  "lodash.js",
  "marked.js",
  "mermaid.js",
  "papaparse.js",
  "pele.js",
  "react.js",
  "react-dom.js",
  "recharts.js",
  "tailwind.js",
  "three.js",
  "three-188.js",
]);

interface Library {
  bytes: Buffer;
  contentType: string;
}

const cache = new Map<string, Promise<Library>>();

function bundled(name: string): Promise<Buffer> {
  return readFile(new URL(`./libs/${name}`, import.meta.url));
}

async function load(name: string): Promise<Library> {
  if (fonts.includes(name)) {
    return { bytes: await bundled(name), contentType: "font/woff2" };
  }
  const contentType = name.endsWith(".css")
    ? "text/css; charset=utf-8"
    : "text/javascript; charset=utf-8";
  if (name === "fonts.css") {
    // Relay clients use opaque blob URLs for stylesheets. Keep font references self-contained.
    let css = (await bundled(name)).toString();
    for (const font of fonts) {
      const bytes = await bundled(font);
      css = css.replace(
        `/artifacts/_libs/${font}`,
        `data:font/woff2;base64,${bytes.toString("base64")}`,
      );
    }
    return { bytes: Buffer.from(css), contentType };
  }
  let bytes = await unzip(await bundled(`${name}.gz`));
  const helper =
    name === "marked.js"
      ? "marked_safe.js"
      : name === "jsx.js"
        ? "jsx_runner.js"
        : undefined;
  if (helper !== undefined) {
    bytes = Buffer.concat([bytes, Buffer.from("\n"), await bundled(helper)]);
  }
  if (name === "tailwind.js") {
    // Twind's auto-installer waits for <body> to be parsed. In the WebView it already exists.
    bytes = Buffer.concat([
      bytes,
      Buffer.from("\nif (document.body) twind.install();"),
    ]);
  }
  return { bytes, contentType };
}

/** Only the bundled read-only manifest is routable. Do not accept arbitrary filesystem paths. */
export async function artifactLibrary(
  name: string,
): Promise<Library | undefined> {
  if (!artifactLibraryNames.includes(name)) {
    return undefined;
  }
  const hit = cache.get(name);
  if (hit !== undefined) {
    return hit;
  }
  const entry = load(name).catch((error: unknown) => {
    cache.delete(name);
    throw error;
  });
  cache.set(name, entry);
  return entry;
}
