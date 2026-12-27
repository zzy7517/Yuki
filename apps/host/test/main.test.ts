/*
 * The entry (`main.ts`) in a process of its own: what a signal does to a host as a person starts
 * it. tsx's hooks load it (`./tsx`) but not tsx's wrapper, so that a signal is the host's alone
 * to answer: a stop, by a terminal's interrupt or hang-up as by a term, and one under way is not
 * cut short by a second signal.
 */
import { expectPresent } from "../../../test/expect-present";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { until } from "./client";
import { tsxChild } from "./tsx";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** How a process ended. */
interface End {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/** The entry a test started, to be ended should the test not (a timeout leaves its promise pending). */
let child: ChildProcess | undefined;
/** The directory it was started on, to go after it. */
let dir: string | undefined;
afterEach(() => {
  child?.kill("SIGKILL");
  child = undefined;
  if (dir !== undefined) {
    rmSync(dir, { recursive: true, force: true });
  }
  dir = undefined;
});

/**
 * The entry on a directory of its own, by its first line: the port it is on. Its home is that
 * directory too, so nothing of the user's is read. How it ends is told when it does.
 */
async function entry(): Promise<{
  pid: number;
  port: number;
  ended: Promise<End>;
}> {
  dir = mkdtempSync(join(tmpdir(), "yuki-entry-"));
  child = tsxChild(
    join(import.meta.dirname, "..", "src", "main.ts"),
    ["--port", "0", "--data-dir", expectPresent(dir)],
    { env: { ...process.env, HOME: expectPresent(dir) } },
  );
  let said = "";
  expectPresent(child.stdout).on("data", (chunk: Buffer) => {
    said += chunk.toString("utf8");
  });
  expectPresent(child.stderr).on("data", (chunk: Buffer) => {
    said += chunk.toString("utf8");
  });
  const ended = new Promise<End>((resolve) => {
    expectPresent(child).once("exit", (code, signal) => {
      resolve({ code, signal });
    });
  });
  let port = 0;
  await until(
    () => {
      port = Number(said.match(/is on http:\/\/[\d.]+:(\d+)/u)?.[1]);
      return port > 0;
    },
    `the entry's first line (${said.slice(0, 300)})`,
    150_000,
  );
  return { pid: expectPresent(child.pid), port, ended };
}

/**
 * A connection that holds the entry's stop: a request begun and never ended. The port stops
 * taking connections as the stop begins (`pipe/serve.ts`), and is closed once every connection
 * is: the stop stands there until this one is let go.
 */
function holding(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n", () => {
        resolve(socket);
      });
    });
    socket.on("error", reject);
  });
}

/** Whether the entry is there still, by what its process says. */
const there = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("the entry's signals", () => {
  it("a signal while it stops changes nothing: the stop goes on, and ends as the first asked", async () => {
    const host = await entry();
    const held = await holding(host.port);
    try {
      // Stopping, and held: nothing ends it but the connection.
      process.kill(host.pid, "SIGTERM");
      await sleep(200);
      expect(there(host.pid)).toBe(true);
      // A second one, as a Ctrl-C pressed twice, or tsx's wrapper sending it again: with no
      // listener left it would end the process there, in the middle of its stop (heard as a
      // death by the signal); it is nothing.
      process.kill(host.pid, "SIGTERM");
      await sleep(200);
      expect(there(host.pid)).toBe(true);
      process.kill(host.pid, "SIGINT");
      await sleep(200);
      expect(there(host.pid)).toBe(true);
      held.end();
      expect(await host.ended).toEqual({ code: 0, signal: null });
    } finally {
      held.destroy();
    }
  }, 240_000);

  it("a hang-up, the terminal going, is a stop the same", async () => {
    const host = await entry();
    process.kill(host.pid, "SIGHUP");
    expect(await host.ended).toEqual({ code: 0, signal: null });
  }, 240_000);

  it("an interrupt is a stop, as a term is", async () => {
    const host = await entry();
    process.kill(host.pid, "SIGINT");
    expect(await host.ended).toEqual({ code: 0, signal: null });
  }, 240_000);
});
