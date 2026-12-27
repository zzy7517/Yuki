import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { expect, it, onTestFinished } from "vitest";
import { Artifacts } from "../src/artifacts";
import { artifactResource } from "../src/artifacts/preview";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "@yuki/host-core/store";

const actor = { kind: "user", agentId: null } as const;
const entry = { actor, kind: "html", title: "Dashboard" } as const;
const component = "export default function App(){return <p>Hello</p>}";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "yuki-components-"));
  const db = openDatabase(":memory:");
  onTestFinished(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const migrations = fileURLToPath(
    new URL("../src/migrations/", import.meta.url),
  );
  applyMigrations(db, loadMigrations(migrations));
  return new Artifacts(new Store(db), { dir: root });
}

it.each(["App.tsx", "App.jsx"])(
  "wraps %s supplied as the named entry in files",
  async (filename) => {
    const artifacts = fixture();
    const { artifact, version } = await artifacts.write({
      ...entry,
      filename,
      files: [{ path: filename, content: component }],
    });
    expect(version.filename).toBe("index.html");
    const page = await artifacts.readText(artifact.id);
    const source = await artifacts.readSource(artifact.id, 1, filename);
    expect(page.text).toContain(`<script src="${filename}"></script>`);
    expect(source.text).toBe(component);
  },
);

it("updates the offline libraries of an auto-wrapped component after file edits", async () => {
  const artifacts = fixture();
  const {
    artifact: { id },
  } = await artifacts.write({
    ...entry,
    filename: "App.tsx",
    bytes: Buffer.from(component),
  });
  const change = async (path: string, content: string) =>
    artifacts.write({ actor, artifactId: id, files: [{ path, content }] });
  await change(
    "App.tsx",
    'import {sum} from "d3"; export default function App(){return sum([1,2])}',
  );
  const { text: html } = await artifacts.readText(id, 2);
  expect(html).toContain("/artifacts/_libs/d3.js");
  expect(html).not.toContain("mermaid.js");
  const d3 = await artifactResource(artifacts, id, 2, "_libs/d3.js");
  const app = await artifactResource(artifacts, id, 2, "App.tsx");
  expect(
    runInNewContext(
      `${d3.bytes.toString()}\n${app.bytes.toString()}\n__yukiArtifactModule.default()`,
      {},
      { timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } },
    ),
  ).toBe(3);
  await change("App.tsx", component);
  const first = await artifacts.readText(id, 1);
  const second = await artifacts.readText(id, 2);
  const third = await artifacts.readText(id, 3);
  expect(third.text).toBe(first.text);
  expect(second.text).toBe(html);
  await change("App.tsx", component.replace("Hello", "Hi"));
  const inode = (version: number) =>
    statSync(artifacts.filePathOf(id, version, "index.html")).ino;
  expect(inode(4)).toBe(inode(3));
  await expect(
    artifacts.write({
      actor,
      artifactId: id,
      files: [{ path: "App.tsx", delete: true }],
    }),
  ).rejects.toMatchObject({ problem: { code: "bad_args" } });
});

it("tracks offline imports in companion modules and preserves edited HTML", async () => {
  const artifacts = fixture();
  const {
    artifact: { id },
  } = await artifacts.write({
    ...entry,
    filename: "My App.tsx",
    bytes: Buffer.from('export {default} from "./Chart";'),
    files: [
      {
        path: "Chart.tsx",
        content: 'import {sum} from "d3"; export default () => sum([1]);',
      },
    ],
  });
  const first = await artifacts.readText(id);
  expect(first.text).toContain("/artifacts/_libs/d3.js");
  const change = async (path: string, content: string) =>
    artifacts.write({ actor, artifactId: id, files: [{ path, content }] });
  await change(
    "Chart.tsx",
    'import katex from "katex"; export default () => katex.renderToString("x");',
  );
  const { text: html } = await artifacts.readText(id);
  expect(html).toContain("/artifacts/_libs/katex.js");
  expect(html).toContain("/artifacts/_libs/katex.css");
  expect(html).not.toContain("/artifacts/_libs/d3.js");
  const edited = html.replace("<title>React</title>", "<title>Mine</title>");
  await change("index.html", edited);
  await change("Chart.tsx", component);
  const last = await artifacts.readText(id);
  expect(last.text).toBe(edited);
});
