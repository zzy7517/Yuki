import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { bundleOf, Deployer } from "../src/ssh/deploy";
import { putBytes, type LinkAccess } from "../src/ssh/transfer";
import { shellQuote, spawnSshStream } from "../src/ssh/run";
import { until } from "./client";

const shellLink = (scriptPrefix: string): LinkAccess => ({
  command: async () => ({
    code: 0,
    stdout: "@@yuki@@\nabsent\n",
    stderr: "",
  }),
  stream: async (script) =>
    spawnSshStream("sh", ["-c", `${scriptPrefix}\n${script}`]),
  transferMs: 10_000,
  deploying: () => {},
  note: () => {},
});

describe("the program put on a machine over a connection", () => {
  it("keeps simultaneous transfers to the same name independent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-twin-upload-"));
    const target = join(dir, "file");
    const body = Buffer.from("identical content");
    const started = join(dir, "started");
    const release = join(dir, "release");
    const waiting = [
      "cat() {",
      `  : > ${shellQuote(started)}`,
      `  while [ ! -e ${shellQuote(release)} ]; do sleep 0.03; done`,
      '  command cat "$@"',
      "}",
    ].join("\n");
    const first = putBytes(shellLink(waiting), shellQuote(target), body);
    try {
      await until(
        () => existsSync(started),
        "the first writer to own its temporary file",
      );
      expect(existsSync(target)).toBe(false);
      await expect(
        putBytes(shellLink(""), shellQuote(target), body),
      ).resolves.toBe(target);
      writeFileSync(release, "");
      await expect(first).resolves.toBe(target);
      expect(readFileSync(target)).toEqual(body);
      expect(readdirSync(dir).toSorted()).toEqual([
        "file",
        "release",
        "started",
      ]);
    } finally {
      writeFileSync(release, "");
      await first;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not acknowledge an upload if publication failed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-failed-move-"));
    const target = join(dir, "file");
    try {
      const link = shellLink("mv() { return 1; }");
      const result = await putBytes(
        link,
        shellQuote(target),
        Buffer.from("file"),
      );
      expect(result).toBeUndefined();
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits no longer than a transfer's time for a machine that stops taking the file: the program is not put there, and said so", async () => {
    // An ssh whose machine stopped taking the file (a disk or a channel stuck): its stream never
    // ends until it is stopped.
    const standing = spawnSshStream(process.execPath, [
      "-e",
      "setInterval(() => undefined, 1000)",
    ]);
    const notes: string[] = [];
    const link: LinkAccess = {
      command: async () => {
        throw new Error("Unexpected remote cleanup");
      },
      stream: async () => standing,
      deploying: () => {},
      note: (line) => {
        notes.push(line);
      },
      // The fifteen minutes a transfer has, short for the test.
      transferMs: 50,
    };
    try {
      const bundle = await bundleOf(
        join(import.meta.dirname, "..", "..", ".."),
      )();
      const deployer = new Deployer({
        bundle: async () => bundle,
        // Never asked: the machine has a Node of its own.
        node: { dir: join(tmpdir(), "yuki-node-never-asked") },
      });
      const machine = Deployer.machine([
        "arch=x86_64",
        "libc=glibc",
        "node=/usr/bin/node",
        "nodeversion=v24.1.0",
        "have=sha256sum",
        "daemon=none",
        "socket=no",
      ]);
      const deployed = await Promise.race([
        deployer.bringUp("host-1", link, machine),
        delay(2000, "still uploading"),
      ]);
      const text =
        "Yuki's remote program could not be put on the machine, or what arrived was not what was sent.";
      const next =
        "Check that there is room in the home directory on the machine and that it can be written to, then connect again.";
      expect(deployed, notes.join("\n")).toEqual({
        program: null,
        failure: { kind: "other", text, next },
        update: false,
      });
      // Said in the Details as a transfer that did not go, not as one that arrived wrong. The
      // relay is sent first, named as the build names it (by the program's hash).
      const said = notes.join("\n");
      expect(said).toContain(
        `sending ${bundle.sha256}.relay.cjs did not go (-1)`,
      );
      expect(said).not.toContain("wrong");
      expect(standing.ended()).toBe(true);
    } finally {
      if (!standing.ended()) {
        standing.kill();
      }
    }
  });
});
