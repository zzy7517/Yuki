import { workspaceSymbols } from "./workspace-symbols";

type SymbolName = keyof typeof workspaceSymbols;

/** Index only the names we ship. A repository can also contain files called "constructor". */
function indexByName(
  groups: [SymbolName, ...string[]][],
): Map<string, SymbolName> {
  const index = new Map<string, SymbolName>();
  for (const [symbol, ...names] of groups) {
    for (const name of names) {
      index.set(name, symbol);
    }
  }
  return index;
}

const folders = indexByName([
  ["folder-github", ".github"],
  ["folder-app", "app", "apps"],
  ["folder-assets", "assets", "resources", "static"],
  ["folder-build", "build"],
  ["folder-config", "config"],
  ["folder-documents", "doc", "docs", "documents", "documentation"],
  ["folder-green-code", "components"],
  ["folder-orange-code", "src", "source"],
  ["folder-purple-outline", "dist", "out", "public"],
  ["folder-red-code", "scripts", "test", "tests", "spec", "specs"],
  ["folder-utils", "lib", "tools", "util", "utils"],
]);

const files = indexByName([
  ["claude", "claude.md"],
  ["docker", "dockerfile", ".dockerignore"],
  ["gear", ".env", ".env.example"],
  ["git", ".gitignore", ".gitattributes", ".gitmodules"],
  ["license", "license", "license.md", "license.txt"],
  ["node", "package.json"],
  ["npm", "package-lock.json", ".npmrc"],
  ["oxlint", ".oxlintrc.json", ".oxlintignore"],
  ["pnpm", "pnpm-lock.yaml", "pnpm-workspace.yaml"],
  ["tsconfig", "tsconfig.json", "tsconfig.base.json", "tsconfig.build.json"],
  [
    "vite",
    "vite.config.ts",
    "vite.config.js",
    "vite.config.mts",
    "vite.config.mjs",
  ],
  [
    "vitest",
    "vitest.config.ts",
    "vitest.config.js",
    "vitest.config.mts",
    "vitest.config.mjs",
  ],
]);

const extensions = indexByName([
  ["brackets-purple", "css"],
  ["brackets-yellow", "json", "jsonc", "json5"],
  ["c", "c"],
  ["code-orange", "html", "htm"],
  ["cplus", "cc", "cpp", "cxx", "hpp"],
  ["csharp", "cs"],
  ["dart", "dart"],
  ["gear", "toml", "ini", "conf"],
  ["go", "go"],
  ["h", "h"],
  ["image", "png", "jpg", "jpeg", "ico", "webp", "gif", "avif"],
  ["java", "java"],
  ["js", "js", "cjs", "mjs"],
  ["js-test", "test.js", "spec.js", "test.mjs", "spec.mjs"],
  ["kotlin", "kt", "kts"],
  ["lock", "lock"],
  ["lua", "lua"],
  ["markdown", "md", "markdown"],
  ["mdx", "mdx"],
  ["python", "py", "pyi"],
  ["react", "jsx"],
  ["react-test", "test.jsx", "spec.jsx", "test.tsx", "spec.tsx"],
  ["react-ts", "tsx"],
  ["ruby", "rb"],
  ["rust", "rs"],
  ["shell", "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd"],
  ["svg", "svg"],
  ["swift", "swift"],
  ["text", "txt", "log"],
  ["ts", "ts", "cts", "mts"],
  ["ts-test", "test.ts", "spec.ts"],
  ["ts-types", "d.ts", "d.cts", "d.mts"],
  ["vue", "vue"],
  ["xml", "xml", "plist"],
  ["yaml", "yaml", "yml"],
  ["zig", "zig"],
]);

function fileSymbol(name: string): SymbolName {
  const exact = files.get(name);
  if (exact) {
    return exact;
  }
  const dot = name.lastIndexOf(".");
  if (dot === -1 || dot === name.length - 1) {
    return "document";
  }
  const previous = name.lastIndexOf(".", dot - 1);
  if (previous >= 0) {
    const compound = extensions.get(name.slice(previous + 1));
    if (compound) {
      return compound;
    }
  }
  return extensions.get(name.slice(dot + 1)) ?? "document";
}

// A recycled row can visit thousands of paths. Cache only the finite set of bundled images.
const sources = new Map<SymbolName, string>();

export function workspaceIconSource(
  kind: "folder" | "file",
  path: string,
): string {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const name = path.slice(slash + 1).toLowerCase();
  const symbol =
    kind === "folder" ? (folders.get(name) ?? "folder") : fileSymbol(name);
  const cached = sources.get(symbol);
  if (cached !== undefined && cached !== "") {
    return cached;
  }
  const src = `data:image/svg+xml,${encodeURIComponent(workspaceSymbols[symbol])}`;
  sources.set(symbol, src);
  return src;
}
