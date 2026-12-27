import { MAX_TEXT_ARTIFACT_BYTES } from "@yuki/client-contracts";
import { transform, type Loader } from "esbuild";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { Refusal } from "@yuki/host-core/wire";

const libraries = new Map([
  ["react", "React"],
  ["react-dom", "ReactDOM"],
  ["react-dom/client", "ReactDOM"],
  ["lucide", "lucide"],
  ["lucide-react", "LucideReact"],
  ["chart.js", "Chart"],
  ["chart.js/auto", "Chart"],
  ["d3", "d3"],
  ["three", "THREE"],
  ["katex", "katex"],
  ["marked", "marked"],
  ["mermaid", "mermaid"],
  ["recharts", "Recharts"],
  ["papaparse", "Papa"],
  ["lodash", "_"],
  ["pele", "pele"],
]);

const maxInput = 32 * 1024 * 1024;
const maxOutput = 8 * 1024 * 1024;
const maxCache = 32 * 1024 * 1024;
const cache = new Map<string, { code: string; size: number }>();
let cacheSize = 0;
const pending = new Map<string, Promise<string>>();
let running = 0;
const waiting: (() => void)[] = [];

function loaderFor(path: string): Loader {
  const ext = posix.extname(path).toLowerCase();
  if (ext === ".ts") {
    return "ts";
  }
  if (ext === ".tsx") {
    return "tsx";
  }
  if (ext === ".jsx") {
    return "jsx";
  }
  if (ext === ".json") {
    return "json";
  }
  return "js";
}

export function usesCompanionScripts(source: string): boolean {
  return /(?:from|import|require)\s*\(?\s*['"]\./u.test(source);
}

// esbuild's bundler may expand dynamic import globs outside its resolver plugins.
// Transform only strings and resolve every module in the sandbox, from this version's map.
const moduleLoader = `
const modules = Object.create(null);
const loaded = new Map();
function requireFrom(parent, name) {
  if (libraries.has(name)) {
    const api = globalThis[libraries.get(name)];
    if (!api) throw new Error("Add the offline library to the HTML entry: " + name);
    // esbuild copies own properties into an ESM namespace. Lucide icons are lazy proxy getters.
    return name === "lucide-react" ? Object.create(api) : api;
  }
  if (name.startsWith("./") || name.startsWith("../")) {
    const path = parent.split("/");
    path.pop();
    for (const segment of name.split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment !== "..") path.push(segment);
      else if (!path.length) throw new Error("Invalid artifact import");
      else path.pop();
    }
    const base = path.join("/");
    if (base.endsWith(".css")) throw new Error("Use a <link rel=stylesheet> in the HTML entry for CSS files");
    for (const suffix of ["", ".ts",".tsx",".js",".jsx",".json","/index.ts","/index.tsx","/index.js","/index.jsx"]) {
      if (modules[base + suffix]) return load(base + suffix);
    }
  }
  throw new Error("Unknown artifact import: " + name);
}
function load(name) {
  if (loaded.has(name)) return loaded.get(name).exports;
  const mod = {exports:{}};
  loaded.set(name,mod);
  try {
    modules[name](mod,mod.exports,specifier => requireFrom(name,specifier));
    return mod.exports;
  } catch (error) {
    loaded.delete(name);
    throw error;
  }
}
`;

async function compile(
  path: string,
  files: ReadonlyMap<string, string>,
): Promise<string> {
  if (running < 2) {
    running++;
  } else {
    await new Promise<void>((resolve) => {
      waiting.push(resolve);
    });
  }
  try {
    const scripts = [
      "(() => {",
      `const libraries = new Map(${JSON.stringify([...libraries])});`,
      moduleLoader,
    ];
    let total = 0;
    for (const [name, source] of files) {
      const result = await transform(source, {
        sourcefile: name,
        loader: loaderFor(name),
        tsconfigRaw: {},
        platform: "browser",
        target: "es2020",
        supported: { "dynamic-import": false },
        format: "cjs",
        logLevel: "silent",
        logLimit: 5,
      });
      scripts.push(`modules[${JSON.stringify(name)}] = function(module, exports, require) {
${result.code}`);
      if (name === path && /\.[jt]sx$/iu.test(path)) {
        scripts.push(
          "if(typeof App!=='undefined')globalThis.__yukiArtifactApp=App;",
        );
      }
      scripts.push("};");
      total += Buffer.byteLength(result.code);
      if (total > maxOutput) {
        throw new Refusal(
          "artifact_too_large",
          "Compiled script must fit within 8 MiB",
        );
      }
    }
    scripts.push(`globalThis.__yukiArtifactModule = load(${JSON.stringify(path)});
})();`);
    return scripts.join("\n");
  } finally {
    const next = waiting.shift();
    if (next) {
      next();
    } else {
      running--;
    }
  }
}

export async function compileArtifactScript(
  path: string,
  source: string,
  companions?: ReadonlyMap<string, string>,
): Promise<string> {
  if (!/\.(?:m?js|jsx|tsx|ts)$/iu.test(path) || /\.d\.ts$/iu.test(path)) {
    throw new Refusal(
      "bad_path",
      "Expected a JavaScript, JSX, TSX or TypeScript source file",
    );
  }
  if ((companions?.size ?? 0) > 256) {
    throw new Refusal("artifact_too_large", "Too many companion files");
  }
  const files = new Map(companions);
  files.set(path, source);
  const hash = createHash("sha256").update(JSON.stringify(path));
  let total = 0;
  for (const [name, text] of files) {
    const size = Buffer.byteLength(text);
    total += size;
    if (size > MAX_TEXT_ARTIFACT_BYTES || total > maxInput) {
      throw new Refusal(
        "artifact_too_large",
        "Scripts are limited to 2 MiB each and 32 MiB per build",
      );
    }
    hash.update(JSON.stringify([name, size])).update(text);
  }
  const key = hash.digest("hex");
  const hit = cache.get(key);
  if (hit) {
    return hit.code;
  }
  const active = pending.get(key);
  if (active) {
    return active;
  }
  if (pending.size >= 16) {
    throw new Refusal("busy", "Too many artifact scripts awaiting compilation");
  }
  const task = compile(path, files);
  pending.set(key, task);
  try {
    const code = await task;
    const size = Buffer.byteLength(code);
    for (const [old, entry] of cache) {
      if (cache.size < 256 && cacheSize + size <= maxCache) {
        break;
      }
      cache.delete(old);
      cacheSize -= entry.size;
    }
    cache.set(key, { code, size });
    cacheSize += size;
    return code;
  } finally {
    pending.delete(key);
  }
}

const extras = [
  ["d3.js", /["']d3["']|\bd3\./u],
  ["three-188.js", /["']three["']|\bTHREE\./u],
  ["chart.js", /["']chart\.js(?:\/auto)?["']|\bnew Chart\(/u],
  ["katex.js", /["']katex["']|\bkatex\./u],
  ["marked.js", /["']marked["']/u],
  ["mermaid.js", /["']mermaid["']/u],
  ["papaparse.js", /["']papaparse["']/u],
  ["recharts.js", /["']recharts["']/u],
  ["lodash.js", /["']lodash["']/u],
  ["pele.js", /["']pele["']/u],
] as const;

export function componentLibraries(
  source: string,
  names = new Set<string>(),
): Set<string> {
  for (const [name, match] of extras) {
    if (!names.has(name) && match.test(source)) {
      names.add(name);
    }
  }
  return names;
}

/** Only refresh a document if it is exactly the generated wrapper, including its previous libraries. */
export function wrappedComponentPath(html: string): string | undefined {
  const script = /<script src="([^"]+\.[jt]sx)"><\/script>/iu.exec(html)?.[1];
  if (script === undefined) {
    return undefined;
  }
  const previous = new Set<string>();
  for (const [name] of extras) {
    if (html.includes(`src="/artifacts/_libs/${name}"`)) {
      previous.add(name);
    }
  }
  try {
    const path = decodeURIComponent(script);
    return html === wrapArtifactComponent(path, previous) ? path : undefined;
  } catch {
    return undefined;
  }
}

/** The immutable JSX source stays a separate file. Only its escaped URL goes in the HTML. */
export function wrapArtifactComponent(
  path: string,
  source: string | ReadonlySet<string> = "",
): string {
  const script = path
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  const dependencies =
    typeof source === "string" ? componentLibraries(source) : source;
  const names = [
    "tailwind.js",
    "react.js",
    "react-dom.js",
    "lucide.js",
    "jsx.js",
  ];
  for (const [name] of extras) {
    if (dependencies.has(name)) {
      names.push(name);
    }
  }
  const scripts = names
    .map((name) => `<script src="/artifacts/_libs/${name}"></script>`)
    .join("\n");
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>React</title>
<link rel="stylesheet" href="/artifacts/_libs/fonts.css">
${names.includes("katex.js") ? '<link rel="stylesheet" href="/artifacts/_libs/katex.css">' : ""}
${scripts}
<style>body{margin:0;font-family:Inter,system-ui,sans-serif}</style>
</head><body>
<div id="artifact-app"></div>
<script src="${script}"></script>
<script>
(() => {
  const App = window.__yukiArtifactModule?.default ?? window.__yukiArtifactModule?.App ?? window.__yukiArtifactApp;
  const root = document.getElementById("artifact-app");
  if (!App) {
    root.textContent = "Export a default component or define App.";
    return;
  }
  class ErrorBoundary extends React.Component {
    static getDerivedStateFromError(error) { return { message: String(error) }; }
    render() {
      return this.state?.message
        ? React.createElement("pre", { style: { whiteSpace: "pre-wrap" } }, this.state.message)
        : this.props.children;
    }
  }
  ReactDOM.createRoot(root).render(React.createElement(ErrorBoundary, null, React.createElement(App)));
})();
</script>
</body></html>`;
}
