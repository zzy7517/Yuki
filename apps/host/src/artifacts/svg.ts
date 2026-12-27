import { createRequire } from "node:module";
import { Refusal } from "@yuki/host-core/wire";

// sax does not ship declarations. Keep the subset used for strict, streaming XML parsing here.
interface SvgParser {
  onopentag: (tag: {
    name: string;
    attributes: Record<string, string>;
  }) => void;
  onclosetag: (name: string) => void;
  ontext: (text: string) => void;
  oncdata: (text: string) => void;
  ondoctype: () => void;
  onerror: () => void;
  write(value: string): SvgParser;
  close(): void;
}
const sax: {
  parser(strict: true, options: { strictEntities: true }): SvgParser;
} = createRequire(import.meta.url)("sax");

const elements = new Set([
  "svg",
  "g",
  "defs",
  "desc",
  "title",
  "symbol",
  "use",
  "clipPath",
  "mask",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polygon",
  "polyline",
  "text",
  "tspan",
  "textPath",
  "linearGradient",
  "radialGradient",
  "stop",
  "pattern",
  "marker",
]);
const attributes = new Set([
  "id",
  "viewBox",
  "width",
  "height",
  "preserveAspectRatio",
  "transform",
  "opacity",
  "x",
  "y",
  "dx",
  "dy",
  "x1",
  "x2",
  "y1",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "fx",
  "fy",
  "d",
  "points",
  "pathLength",
  "startOffset",
  "fill-rule",
  "fill-opacity",
  "stroke-width",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-miterlimit",
  "vector-effect",
  "offset",
  "stop-opacity",
  "gradientUnits",
  "gradientTransform",
  "spreadMethod",
  "patternUnits",
  "patternContentUnits",
  "patternTransform",
  "maskUnits",
  "maskContentUnits",
  "clipPathUnits",
  "clip-rule",
  "font-family",
  "font-weight",
  "font-size",
  "text-anchor",
  "dominant-baseline",
  "markerWidth",
  "markerHeight",
  "orient",
  "refX",
  "refY",
  "markerUnits",
]);
const paints = new Set(["fill", "stroke", "stop-color", "color"]);
const refs = new Set([
  "clip-path",
  "mask",
  "marker-start",
  "marker-mid",
  "marker-end",
]);

function allowed(name: string, value: string): boolean {
  // Only simple paint values and same-document fragments, never arbitrary CSS or IRI values.
  if (name === "href") {
    return /^#[\w.-]+$/u.test(value);
  }
  if (refs.has(name) || paints.has(name)) {
    return (
      /^url\(#[\w.-]+\)$/u.test(value) ||
      (paints.has(name) &&
        /^(?:#[a-f\d]{3,8}|[a-z]+|(?:rgb|hsl)a?\([\d.,% +/-]+\))$/iu.test(
          value,
        ))
    );
  }
  return attributes.has(name) && !/[:\\/]|url\s*\(/iu.test(value);
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function invalid(): never {
  throw new Refusal("bad_asset", "expected a single well-formed SVG document");
}

/** Serialize a small passive SVG vocabulary. Never splice input tags, styles or namespaces. */
export function sanitizeArtifactSvg(bytes: Buffer): Buffer {
  const parser = sax.parser(true, { strictEntities: true });
  let seenRoot = false;
  const hasSeenRoot = (): boolean => seenRoot;
  let depth = 0;
  let skip = 0;
  const output: string[] = [];
  parser.onerror = invalid;
  parser.ondoctype = invalid;
  parser.onopentag = ({ name, attributes: nodeAttributes }): void => {
    if (depth++ === 0) {
      if (seenRoot || name !== "svg") {
        invalid();
      }
      seenRoot = true;
    }
    if (depth > 128) {
      invalid();
    }
    if (skip > 0 || !elements.has(name)) {
      skip++;
      return;
    }
    output.push("<", name);
    if (depth === 1) {
      output.push(' xmlns="http://www.w3.org/2000/svg"');
    }
    for (const [key, value] of Object.entries(nodeAttributes)) {
      if (key === "xlink:href" && Object.hasOwn(nodeAttributes, "href")) {
        continue;
      }
      const attr = key === "xlink:href" ? "href" : key;
      if (allowed(attr, value)) {
        output.push(" ", attr, '="', escapeXml(value), '"');
      }
    }
    output.push(">");
  };
  parser.onclosetag = (name): void => {
    depth--;
    if (skip > 0) {
      skip--;
    } else {
      output.push("</", name, ">");
    }
  };
  const appendText = (value: string): void => {
    if (skip === 0 && depth > 0) {
      output.push(escapeXml(value));
    }
  };
  Object.assign(parser, { ontext: appendText, oncdata: appendText });
  try {
    parser
      .write(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
      .close();
  } catch {
    invalid();
  }
  if (!hasSeenRoot() || depth !== 0) {
    invalid();
  }
  return Buffer.from(output.join(""));
}
