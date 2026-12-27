/*
 * The Node the host brings to a machine that has none (`ssh/node-runtime.ts`): pinned to no less
 * than what the remote program is made of asks for (oar's `engines.node`), fetched into a
 * directory under the data directory that the host makes itself (nothing else does, and a first
 * real connection found none there), checked by its checksum, and refused in a sentence for a page
 * when it cannot be had, with what the fetch program said kept for the Details of the host alone.
 *
 * The fetch is a script of the test's, asked as curl is (the same arguments), and the archive a
 * small one of the test's pinned by its checksum: nothing is fetched from nodejs.org here.
 */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MIN_NODE,
  NODE_BUILDS,
  NODE_VERSION,
  NodeFailure,
  nodeOk,
  obtainNode,
  sha256Of,
} from "../src/ssh/node-runtime";
import { reads } from "./sentence";

/** What `@botiverse/oar` asks for of a Node, as its package says of it where a workspace keeps it. */
function oar(): { version: string; node: string } {
  const here = join(import.meta.dirname, "..");
  for (const at of [
    join(here, "node_modules", "@botiverse", "oar"),
    join(here, "..", "remote", "node_modules", "@botiverse", "oar"),
    join(here, "..", "..", "node_modules", "@botiverse", "oar"),
  ]) {
    try {
      const parsed = JSON.parse(
        readFileSync(join(at, "package.json"), "utf8"),
      ) as {
        version: string;
        engines: { node: string };
      };
      return { version: parsed.version, node: parsed.engines.node };
    } catch {
      // Not kept there: the next place.
    }
  }
  throw new Error("@botiverse/oar is nowhere a test can read its package");
}

/** A stand-in for a release: a small archive, and a fetch that gives it as curl is asked to. */
function release(
  options: { gives?: "other" | "nothing"; words?: string } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "yuki-node-"));
  const inside = join(dir, "release");
  mkdirSync(inside);
  writeFileSync(
    join(inside, "node-v24.22.3-linux-x64.txt"),
    "not a Node at all\n",
  );
  const archive = join(dir, "release.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", inside, "."]);
  const other = join(dir, "other.tar.gz");
  execFileSync("tar", ["-czf", other, "-C", dir, "release"]);
  const fetch = join(dir, "curl");
  const asked = join(dir, "asked.log");
  writeFileSync(
    fetch,
    `#!/bin/sh
out=""; url=""; while [ $# -gt 0 ]; do case "$1" in --output) out="$2"; shift;; http*) url="$1";; esac; shift; done
printf '%s %s\\n' "$out" "$url" >> ${asked}
${options.gives === "nothing" ? "" : `cp ${options.gives === "other" ? other : archive} "$out"`}
${options.words === undefined ? "" : `printf '%s\\n' ${JSON.stringify(options.words)} >&2`}
exit ${options.gives === "nothing" ? 23 : 0}
`,
    { mode: 0o755 },
  );
  const one = { file: "release.tar.gz", sha256: sha256Of(archive) };
  const builds = {
    "linux-x64": { "tar.gz": one, "tar.xz": one },
    "linux-arm64": { "tar.gz": one, "tar.xz": one },
  };
  return {
    dir,
    archive,
    asked,
    builds,
    /** The options of the host's: kept under a data directory of the test's, as the host's are. */
    node: (data: string) => ({
      dir: join(data, "node"),
      fetch,
      dist: "https://nodejs.invalid/dist/v24.22.3",
      builds,
    }),
    close: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** What the asking came to: the failure it threw, or the error itself when it is not one. */
const failureOf = (error: unknown): NodeFailure => {
  if (!(error instanceof NodeFailure)) {
    throw error;
  }
  return error;
};
const ask = (...args: Parameters<typeof obtainNode>) =>
  obtainNode(...args).catch((error: unknown) => error);

describe("the Node the host brings", () => {
  it("shares a live download across SSH connections and preserves a different writer's temporary file", async () => {
    const r = release();
    try {
      const options = r.node(join(r.dir, "data"));
      mkdirSync(options.dir, { recursive: true });
      const other = join(options.dir, "release.tar.gz.part");
      writeFileSync(other, "in progress");
      const downloads = await Promise.allSettled([
        obtainNode("linux-x64", "tar.gz", options),
        obtainNode("linux-x64", "tar.gz", options),
      ]);
      expect(downloads.map((result) => result.status)).toEqual([
        "fulfilled",
        "fulfilled",
      ]);
      expect(readFileSync(r.asked, "utf8").trim().split("\n")).toHaveLength(1);
      expect(readFileSync(other, "utf8")).toBe("in progress");
    } finally {
      r.close();
    }
  });

  it("rechecks the cached archive after a previously verified file was replaced", async () => {
    const r = release();
    try {
      const options = r.node(join(r.dir, "data"));
      const { path, archive } = await obtainNode(
        "linux-x64",
        "tar.gz",
        options,
      );
      await obtainNode("linux-x64", "tar.gz", options);
      writeFileSync(path, "corrupt");
      await obtainNode("linux-x64", "tar.gz", options);
      expect(sha256Of(path)).toBe(archive.sha256);
      expect(readFileSync(r.asked, "utf8").trim().split("\n")).toHaveLength(2);
    } finally {
      r.close();
    }
  });

  it("is pinned to no less than the Node the remote program is made of runs on", () => {
    const { version, node } = oar();
    const least = Number(/>=\s*(\d+)/u.exec(node)?.[1]);
    expect(Number.isInteger(least)).toBe(true);
    // oar says of itself what Node it runs on; the host may ask for more, never for less.
    expect(version).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(MIN_NODE).toBeGreaterThanOrEqual(least);
    expect(nodeOk(`v${least}.0.0`)).toBe(true);
    expect(nodeOk(`${MIN_NODE}`)).toBe(true);
    // A Node older than that, on a machine's PATH or on its login shell's, is not run on: Node is
    // brought instead (a 22 was taken before, which oar does not run on).
    expect(nodeOk(`v${least - 1}.99.9`)).toBe(false);
    expect(nodeOk("v22.22.3")).toBe(false);
    expect(nodeOk("")).toBe(false);
    expect(nodeOk("nonsense")).toBe(false);
    // The build brought is of that Node or later, with a checksum pinned for each kind.
    expect(Number(/^(\d+)/u.exec(NODE_VERSION)?.[1])).toBeGreaterThanOrEqual(
      MIN_NODE,
    );
    for (const target of ["linux-x64", "linux-arm64"] as const) {
      for (const kind of ["tar.gz", "tar.xz"] as const) {
        expect(NODE_BUILDS[target][kind].file).toBe(
          `node-v${NODE_VERSION}-${target}.${kind}`,
        );
        expect(NODE_BUILDS[target][kind].sha256).toMatch(/^[0-9a-f]{64}$/u);
      }
    }
  });

  it("is fetched into a directory that is not there yet, made by the host, and kept checked", async () => {
    const r = release();
    try {
      // The data directory is there, as a host's is; nothing of the host made `node/` under it.
      const data = join(r.dir, "data");
      mkdirSync(data, { mode: 0o700 });
      const { path, archive } = await obtainNode(
        "linux-x64",
        "tar.gz",
        r.node(data),
      );
      expect(path).toBe(join(data, "node", "release.tar.gz"));
      expect(statSync(join(data, "node")).mode & 0o777).toBe(0o700);
      expect(sha256Of(path)).toBe(archive.sha256);
      // Nothing half-fetched is left, and nothing else was kept there.
      expect(readdirSync(join(data, "node"))).toEqual(["release.tar.gz"]);
      const line = readFileSync(r.asked, "utf8");
      expect(line.startsWith(join(data, "node", ".download-"))).toBe(true);
      expect(
        line.endsWith(" https://nodejs.invalid/dist/v24.22.3/release.tar.gz\n"),
      ).toBe(true);
      // Asked once: a cached archive that still matches the pin avoids another fetch.
      expect(await obtainNode("linux-x64", "tar.gz", r.node(data))).toEqual({
        path,
        archive,
      });
      expect(readFileSync(r.asked, "utf8").trim().split("\n")).toHaveLength(1);
      // Another data directory of the same host's, its directory there and empty: fetched into it.
      const other = join(r.dir, "data-2");
      mkdirSync(join(other, "node"), { recursive: true });
      await obtainNode("linux-arm64", "tar.xz", r.node(other));
      expect(readdirSync(join(other, "node"))).toEqual(["release.tar.gz"]);
      expect(readFileSync(r.asked, "utf8").trim().split("\n")).toHaveLength(2);
    } finally {
      r.close();
    }
  });

  it("is refused in a sentence when the fetch fails, with what the fetch said for the Details alone", async () => {
    const r = release({
      gives: "nothing",
      words: "curl: (23) Failure writing output to destination.",
    });
    try {
      const data = join(r.dir, "data");
      mkdirSync(data);
      const failure = failureOf(await ask("linux-x64", "tar.gz", r.node(data)));
      // The page has a sentence with a step, naming no program, code or path.
      expect(failure.text).toBe(
        "Node.js could not be fetched from nodejs.org to be brought to the host.",
      );
      expect(failure.next).toBe(
        "Check this computer's network connection and its proxy settings, or install Node.js on the host, then connect again.",
      );
      expect(reads(failure.text)).toBe(true);
      expect(reads(failure.next)).toBe(true);
      expect(failure.text).not.toMatch(/curl|\(|\d{3}/u);
      expect(failure.message).toBe(failure.text);
      // What the fetch said, with how it ended, is kept for the Details.
      expect(failure.said).toMatch(
        /\/curl ended with status 23: curl: \(23\) Failure writing output to destination\.$/u,
      );
      expect(failure.said).not.toContain(failure.text);
      // The directory was made for it, and nothing half-fetched was left behind.
      expect(readdirSync(join(data, "node"))).toEqual([]);
    } finally {
      r.close();
    }
  });

  it("is refused when what was fetched is not what was pinned, and keeps none of it", async () => {
    const r = release({ gives: "other" });
    try {
      const data = join(r.dir, "data");
      const failure = failureOf(await ask("linux-x64", "tar.gz", r.node(data)));
      expect(failure.text).toBe(
        "The Node.js package fetched from nodejs.org did not match its published checksum, so it was not used.",
      );
      expect(reads(failure.text)).toBe(true);
      expect(reads(failure.next)).toBe(true);
      expect(failure.said).toMatch(
        /^sha256 [0-9a-f]{64} for release\.tar\.gz, pinned [0-9a-f]{64}$/u,
      );
      expect(readdirSync(join(data, "node"))).toEqual([]);
    } finally {
      r.close();
    }
  });

  it("is refused when there is no fetch program on this computer", async () => {
    const r = release();
    try {
      const data = join(r.dir, "data");
      mkdirSync(data);
      const failure = failureOf(
        await ask("linux-x64", "tar.gz", {
          dir: join(data, "node"),
          fetch: "yuki-no-such-fetch",
          builds: r.builds,
        }),
      );
      expect(failure.text).toBe(
        "yuki-no-such-fetch is not on this computer, so Node.js could not be fetched to be brought to the host.",
      );
      expect(reads(failure.text)).toBe(true);
      expect(failure.next).toBe(
        `Install yuki-no-such-fetch, or install Node.js ${MIN_NODE} or later on the host, then connect again.`,
      );
      expect(reads(failure.next)).toBe(true);
      expect(failure.said).toMatch(/ENOENT/u);
    } finally {
      r.close();
    }
  });

  it("is refused when the data directory cannot be written to, before anything is fetched", async () => {
    const r = release();
    try {
      // A file where the directory would be made.
      const data = join(r.dir, "data");
      mkdirSync(data);
      writeFileSync(join(data, "node"), "a file\n");
      const failure = failureOf(await ask("linux-x64", "tar.gz", r.node(data)));
      expect(failure.text).toBe(
        "Node.js could not be kept under Yuki's data directory on this computer, so it was not fetched to be brought to the host.",
      );
      expect(reads(failure.text)).toBe(true);
      expect(reads(failure.next)).toBe(true);
      expect(failure.said).toMatch(/EEXIST|ENOTDIR/u);
      expect(() => readFileSync(r.asked, "utf8")).toThrow();
    } finally {
      r.close();
    }
  });
});
