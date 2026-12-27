import {
  ARTIFACT_TEMPLATES,
  MAX_TEXT_ARTIFACT_BYTES,
} from "@yuki/client-contracts";
import { Script, runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  compileArtifactScript,
  wrapArtifactComponent,
} from "../src/artifacts/jsx";
import { artifactLibrary, artifactLibraryNames } from "../src/artifacts/libs";
import { artifactTemplate } from "../src/artifacts/templates";

function evaluateFixture(
  code: string,
  context: Record<string, unknown>,
): unknown {
  return runInNewContext(code, context, {
    timeout: 1000,
    contextCodeGeneration: { strings: false, wasm: false },
  });
}

describe("offline artifact libraries", () => {
  it("serves the bundled manifest, complete styles and fonts with no CDN fetches", async () => {
    for (const name of artifactLibraryNames) {
      const file = await artifactLibrary(name);
      expect(file?.bytes.length, name).toBeGreaterThan(500);
      if (name.endsWith(".js")) {
        expect(file?.contentType).toMatch(/^text\/javascript/u);
        expect(() => new Script(file?.bytes.toString() ?? "")).not.toThrow();
      } else if (name.endsWith(".css")) {
        expect(file?.contentType).toMatch(/^text\/css/u);
        expect(file?.bytes.toString()).not.toMatch(
          /(?:url\(\s*["']?https?:|@import)/iu,
        );
      } else {
        expect(file?.contentType).toBe("font/woff2");
        expect(file?.bytes.toString("ascii", 0, 4)).toBe("wOF2");
      }
    }
    const fonts = (await artifactLibrary("fonts.css"))?.bytes.toString();
    expect(fonts?.match(/data:font\/woff2;base64,/gu)).toHaveLength(3);
    for (const name of [
      "../tools.ts",
      "",
      "/chart.js",
      "chart.js.gz",
      "marked_safe.js",
      "constructor",
      String.raw`..\templates\data.html`,
    ]) {
      expect(await artifactLibrary(name)).toBeUndefined();
    }
  });

  it("escapes raw HTML and drops JavaScript links in Marked", async () => {
    const marked = await artifactLibrary("marked.js");
    const html = evaluateFixture(
      `${
        marked?.bytes.toString() ?? ""
      }\nmarked.parse('<img src=x onerror=bad()> [action](javascript:alert(1))')`,
      {},
    );
    expect(html).toContain("action");
    expect(html).not.toMatch(/<img|javascript:/iu);
  });
});

describe("offline artifact compilation", () => {
  it("loads TS and JSON companions and invalidates the cache when they change", async () => {
    const source = 'import {value} from "./data"; globalThis.output = value;';
    const files = new Map([
      [
        "app/data.ts",
        'import json from "../config.json"; export const value:number=json.num+1;',
      ],
    ]);
    for (const num of [3, 8]) {
      files.set("config.json", JSON.stringify({ num }));
      const script = await compileArtifactScript("app/main.ts", source, files);
      const context = { output: 0 };
      evaluateFixture(script, context);
      expect(context.output).toBe(num + 1);
    }
  });

  it("resolves computed requires exclusively from supplied files and rejects unlisted imports", async () => {
    const dynamic = await compileArtifactScript(
      "main.ts",
      'globalThis.answer = require("./fixtures/" + globalThis.key + ".ts").answer;',
      new Map([["fixtures/answer.ts", "export const answer:number=42;"]]),
    );
    const context = { key: "answer", answer: 0 };
    evaluateFixture(dynamic, context);
    expect(context.answer).toBe(42);
    for (const path of [
      "../../package.json",
      "node:fs",
      "file:///etc/passwd",
      "./missing.ts",
    ]) {
      const code = await compileArtifactScript(
        "main.ts",
        `import ${JSON.stringify(path)};`,
      );
      expect(() => evaluateFixture(code, {})).toThrow(
        path.startsWith("..")
          ? "Invalid artifact import"
          : "Unknown artifact import",
      );
    }
  });

  it.each(["jsx", "tsx"])(
    "runs .%s with offline React, Lucide and a separate escaped source URL",
    async (ext) => {
      const source = `import { Sparkles } from "lucide-react"; import React from "react"; export default function App(){return <Sparkles size={18}/>;}`;
      const script = await compileArtifactScript(`app.${ext}`, source);
      const node = evaluateFixture(
        `${script}\n__yukiArtifactModule.default()`,
        {
          React: {
            createElement: (tag: string, props: { size: number }) => [
              tag,
              props.size,
            ],
          },
          LucideReact: new Proxy(
            {},
            {
              get: (_target, name) => (name === "Sparkles" ? "svg" : undefined),
            },
          ),
        },
      );
      expect(node).toEqual(["svg", 18]);
      const html = wrapArtifactComponent(
        `a "name".${ext}`,
        `${source}\n// </script><x>`,
      );
      expect(html).toContain(`src="a%20%22name%22.${ext}"`);
      expect(html).not.toContain("<x>");
      for (const name of [
        "react.js",
        "react-dom.js",
        "tailwind.js",
        "lucide.js",
        "jsx.js",
      ]) {
        expect(html).toContain(`/artifacts/_libs/${name}`);
      }
      expect(html).toContain("ErrorBoundary");
    },
  );

  it("bounds source bytes, declines declarations and propagates compiler diagnostics", async () => {
    await expect(compileArtifactScript("types.d.ts", "")).rejects.toThrow(
      "Expected",
    );
    await expect(
      compileArtifactScript(
        "app.tsx",
        "字".repeat(Math.ceil(MAX_TEXT_ARTIFACT_BYTES / 3)),
      ),
    ).rejects.toThrow("2 MiB");
    await expect(
      compileArtifactScript("broken.jsx", "const item = <div>"),
    ).rejects.toThrow("broken.jsx");
  });
});

describe("offline artifact templates", () => {
  it.each(ARTIFACT_TEMPLATES)(
    "renders a self-contained interactive %s page",
    async (type) => {
      const { html, capabilities } = await artifactTemplate(type);
      expect(html).toMatch(/^<!doctype html>/iu);
      expect(html).toMatch(/onclick|onpointer/u);
      expect(html).not.toMatch(
        /\{\{(?:TITLE|DESC)|\b(?:downloads|room|eval|Function)\b/u,
      );
      expect(capabilities).toEqual(html.includes('.use("db")') ? ["db"] : []);
      for (const match of html.matchAll(
        /<(?:link|script) [^>]*(?:href|src)="([^"]+)"/gu,
      )) {
        const path = match[1] ?? "";
        expect(path).toMatch(/^\/artifacts\/_libs\//u);
        expect(
          await artifactLibrary(path.slice("/artifacts/_libs/".length)),
        ).toBeDefined();
      }
      for (const match of html.matchAll(/<script>([\s\S]*?)<\/script>/gu)) {
        expect(() => new Script(match[1] ?? "")).not.toThrow();
      }
    },
  );

  it("treats titles as text in both HTML and JS, without expanding nested placeholders", async () => {
    const title = 'A </script><img src=x onerror="bad()">{{DESC_JS}}';
    const { html } = await artifactTemplate("slides", title);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;/script&gt;");
    expect(html).toContain(String.raw`\u003c/script>`);
    expect(html).toContain("{{DESC_JS}}");
  });

  it("calculates worksheet formulas in a no-eval sandbox", async () => {
    const { html } = await artifactTemplate("sheets");
    const functions = html.slice(
      html.indexOf("const colName"),
      html.indexOf("function save()"),
    );
    expect(
      evaluateFixture(`${functions}\nevalCell("B1")`, {
        rows: 2,
        cols: 2,
        cells: { A1: 3, A2: 5, B1: "=(SUM(A1:A2)+2)*2" },
      }),
    ).toBe(20);
  });
});
