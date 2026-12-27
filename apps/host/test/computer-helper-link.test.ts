/**
 * The host's one way to the Computer Use helper (`src/computer/helper-link.ts`), against the
 * stand-in helper (`fixtures/fake-computer-helper.mjs`), which speaks the README's socket
 * protocol. Everything runs in a scratch directory; the helper is started and stopped by each
 * test that starts one, and nothing is left running.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HELPER_APP_NAME,
  HELPER_TIMINGS,
  HelperLink,
  type HelperLinkOptions,
  helperPaths,
  packagedHelperApp,
} from "../src/computer/helper-link";
import {
  HelperFailureError,
  parseApps,
  parseIdentity,
  parseStatus,
} from "../src/computer/protocol";
import {
  FAKE_HELPER,
  fieldOf,
  NOTES,
  paperChild,
  QUICK,
  recordingSystem,
  scratch,
  jsonLines,
} from "./computer-fixture";

const opened: HelperLink[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const link of opened.splice(0)) {
    await link.stop();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function made(
  options: Partial<HelperLinkOptions> & { dataDir: string },
): HelperLink {
  const system = recordingSystem();
  const link = new HelperLink({
    packaged: false,
    helper: undefined,
    moduleDir: join(options.dataDir, "nowhere"),
    warn: () => undefined,
    timings: QUICK,
    ...options,
    system: options.system ?? system,
  });
  opened.push(link);
  return link;
}

const lines = (dir: string, file: string): Record<string, unknown>[] =>
  jsonLines(join(helperPaths(dir).helperData, file));

describe("where the helper is", () => {
  it("is counted from this file's own directory in a packaged app, four up and under computer-use", () => {
    const moduleDir =
      "/Volumes/Yuki/Yuki.app/Contents/Resources/host/runtime/src/computer";
    expect(packagedHelperApp(moduleDir)).toBe(
      `/Volumes/Yuki/Yuki.app/Contents/Resources/computer-use/${HELPER_APP_NAME}`,
    );
  });

  it("is missing when nothing names one, and nothing is started for it", async () => {
    const dataDir = scratch();
    dirs.push(dataDir);
    const system = recordingSystem();
    const link = made({ dataDir, system });
    expect(link.standing).toBe("missing");
    await expect(link.ensure()).rejects.toMatchObject({
      problem: { code: "helper_missing" },
    });
    expect(system.spawned).toEqual([]);
    expect(existsSync(helperPaths(dataDir).dir)).toBe(false);
  });

  it("is missing in a packaged app that carries none, and found in one that does", () => {
    const dataDir = scratch();
    dirs.push(dataDir);
    const resources = join(dataDir, "Yuki.app", "Contents", "Resources");
    const moduleDir = join(resources, "host", "runtime", "src", "computer");
    expect(
      made({ dataDir, packaged: true, moduleDir, system: recordingSystem() })
        .standing,
    ).toBe("missing");
    mkdirSync(join(resources, "computer-use", HELPER_APP_NAME), {
      recursive: true,
    });
    mkdirSync(moduleDir, { recursive: true });
    // Found, it waits idle: it is there, and nothing has been asked of it.
    expect(
      made({ dataDir, packaged: true, moduleDir, system: recordingSystem() })
        .standing,
    ).toBe("idle");
  });
});

describe("starting the helper", () => {
  it("starts a packaged app bundle with open, in the background, its token in a file", async () => {
    const dataDir = scratch();
    dirs.push(dataDir);
    const resources = join(dataDir, "Yuki.app", "Contents", "Resources");
    const app = join(resources, "computer-use", HELPER_APP_NAME);
    const moduleDir = join(resources, "host", "runtime", "src", "computer");
    mkdirSync(app, { recursive: true });
    mkdirSync(moduleDir, { recursive: true });
    const system = recordingSystem((program) =>
      program === "/usr/bin/open" ? paperChild(0) : undefined,
    );
    const link = made({
      dataDir,
      packaged: true,
      moduleDir,
      system,
      timings: { ...QUICK, connectMs: 80 },
    });
    const paths = helperPaths(dataDir);
    await expect(link.ensure()).rejects.toMatchObject({
      problem: { code: "helper_unreachable" },
    });
    expect(system.spawned).toEqual([
      {
        program: "/usr/bin/open",
        args: [
          "-g",
          "-n",
          "-a",
          app,
          "--args",
          "--socket",
          paths.socket,
          "--token-file",
          paths.tokenFile,
          "--data-dir",
          paths.helperData,
        ],
      },
    ]);
    // The directory is the user's alone, and the token is in no command line.
    expect(statSync(paths.dir).mode & 0o777).toBe(0o700);
    expect(statSync(paths.helperData).mode & 0o777).toBe(0o700);
    expect(statSync(paths.tokenFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(paths.tokenFile, "utf8").trim()).toMatch(
      /^[0-9a-f]{64}$/u,
    );
    expect(JSON.stringify(system.spawned)).not.toContain(
      readFileSync(paths.tokenFile, "utf8").trim(),
    );
    expect(link.standing).toBe("error");
  });

  it("starts an executable as it is, and takes its handshake", async () => {
    const dataDir = scratch();
    dirs.push(dataDir);
    vi.stubEnv(
      "YUKI_TEST_HELPER",
      JSON.stringify({
        console: true,
        permissions: {
          accessibility: true,
          screenRecording: true,
          screenRecordingExpired: false,
        },
      }),
    );
    const system = recordingSystem();
    const permissions = vi.fn((): void => undefined);
    const handshakes = vi.fn(async (): Promise<void> => undefined);
    const link = made({
      dataDir,
      helper: FAKE_HELPER,
      system,
      onPermissions: permissions,
      onHandshake: handshakes,
    });
    const handshake = await link.ensure();
    expect(handshake).toMatchObject({
      protocol: 1,
      version: "0.0.0-fake",
      console: true,
    });
    expect(link.standing).toBe("ok");
    expect(link.handshake).toEqual(handshake);
    expect(handshakes).toHaveBeenCalledWith(handshake);
    expect(permissions).toHaveBeenCalledWith({
      accessibility: true,
      screenRecording: true,
      screenRecordingExpired: false,
    });
    expect(system.spawned[0]?.program).toBeDefined();
    expect(system.spawned[0]?.args.slice(0, 2)).toEqual([
      "--socket",
      helperPaths(dataDir).socket,
    ]);
    // Concurrent callers share the one start.
    await Promise.all([link.ensure(), link.ensure()]);
    expect(system.spawned).toHaveLength(1);
  });

  it("hears the helper's notifications as its permissions move", async () => {
    const dataDir = scratch();
    dirs.push(dataDir);
    vi.stubEnv(
      "YUKI_TEST_HELPER",
      JSON.stringify({
        console: true,
        notify: {
          accessibility: true,
          screenRecording: false,
          screenRecordingExpired: true,
        },
      }),
    );
    const permissions = vi.fn((): void => undefined);
    const link = made({
      dataDir,
      helper: FAKE_HELPER,
      onPermissions: permissions,
    });
    await link.ensure();
    expect(permissions).toHaveBeenCalledWith({
      accessibility: true,
      screenRecording: false,
      screenRecordingExpired: true,
    });
  });

  it("refuses a helper of another protocol, and does not start it again", async () => {
    const dataDir = scratch();
    dirs.push(dataDir);
    vi.stubEnv("YUKI_TEST_HELPER", JSON.stringify({ protocol: 2 }));
    const system = recordingSystem();
    const link = made({ dataDir, helper: FAKE_HELPER, system });
    await expect(link.ensure()).rejects.toMatchObject({
      problem: { code: "helper_mismatch" },
    });
    expect(link.standing).toBe("mismatch");
    await expect(link.ensure()).rejects.toMatchObject({
      problem: { code: "helper_mismatch" },
    });
    expect(system.spawned).toHaveLength(1);
  });

  it("is refused by a helper that will not have its token", async () => {
    const dataDir = scratch();
    dirs.push(dataDir);
    vi.stubEnv("YUKI_TEST_HELPER", JSON.stringify({ rejectToken: true }));
    const link = made({ dataDir, helper: FAKE_HELPER });
    await expect(link.ensure()).rejects.toMatchObject({
      problem: { code: "helper_unauthorized" },
    });
    expect(link.standing).toBe("error");
  });

  it("stops a helper whose start was still under way, shutting it down rather than signalling it", async () => {
    const dataDir = scratch();
    dirs.push(dataDir);
    // A handshake that takes a moment, so the stop lands while it is under way.
    vi.stubEnv(
      "YUKI_TEST_HELPER",
      JSON.stringify({ console: true, delay: { handshake: 150 } }),
    );
    const system = recordingSystem();
    const link = made({ dataDir, helper: FAKE_HELPER, system });
    const starting = (async (): Promise<unknown> => {
      try {
        return await link.ensure();
      } catch (error) {
        return error;
      }
    })();
    await link.stop();
    // The start was waited for, so the helper that came up was the one that was stopped.
    expect(await starting).toMatchObject({ protocol: 1 });
    expect(lines(dataDir, "requests.log").map((one) => one.method)).toContain(
      "shutdown",
    );
    // Asked to shut down, and it did: no signal was needed.
    expect(system.killed).toEqual([]);
    expect(system.pidOf(helperPaths(dataDir).socket)).toBeUndefined();
    expect(existsSync(helperPaths(dataDir).tokenFile)).toBe(false);
  });

  it("starts the helper again after it went away on its own", async () => {
    const dataDir = scratch();
    dirs.push(dataDir);
    // The helper's idle exit, made to come right after its first answer past the handshake.
    vi.stubEnv(
      "YUKI_TEST_HELPER",
      JSON.stringify({ console: true, exitAfter: 2 }),
    );
    const system = recordingSystem();
    const link = made({ dataDir, helper: FAKE_HELPER, system });
    await link.ensure();
    expect(await link.request("status", {}, parseStatus)).toMatchObject({
      console: true,
    });
    await vi.waitFor(
      () => {
        expect(system.pidOf(helperPaths(dataDir).socket)).toBeUndefined();
      },
      { timeout: 5000 },
    );
    // The next call finds no helper and starts one; the standing never fell.
    expect(await link.request("status", {}, parseStatus)).toMatchObject({
      console: true,
    });
    expect(system.spawned).toHaveLength(2);
    expect(link.standing).toBe("ok");
  });
});

describe("talking to the helper", () => {
  async function talking(config: Record<string, unknown> = {}): Promise<{
    link: HelperLink;
    system: ReturnType<typeof recordingSystem>;
    dataDir: string;
  }> {
    const dataDir = scratch();
    dirs.push(dataDir);
    vi.stubEnv(
      "YUKI_TEST_HELPER",
      JSON.stringify({ console: true, apps: [NOTES], ...config }),
    );
    const system = recordingSystem();
    const link = made({ dataDir, helper: FAKE_HELPER, system });
    await link.ensure();
    return { link, system, dataDir };
  }

  it("answers a request with its result, read in the protocol's shape", async () => {
    const { link } = await talking();
    const apps = await link.request(
      "apps",
      { clientId: "session-1" },
      parseApps,
    );
    expect(apps).toEqual([NOTES]);
    const identity = await link.request(
      "resolve",
      { clientId: "session-1", target: { bundleId: "com.example.notes" } },
      parseIdentity,
    );
    expect(identity).toMatchObject({
      pid: 501,
      bundleId: "com.example.notes",
      signer: "EXAMPLETEAM12",
    });
  });

  it("sends one request at a time, whatever the callers do", async () => {
    const { link, dataDir } = await talking({ delay: { status: 150 } });
    const [status, apps] = await Promise.all([
      link.request("status", {}, parseStatus),
      link.request("apps", {}, parseApps),
    ]);
    expect(status).toMatchObject({ console: true });
    expect(apps).toEqual([NOTES]);
    const sent = lines(dataDir, "requests.log").filter(
      (one) => one.method !== undefined && one.method !== "handshake",
    );
    expect(sent.map((one) => one.method)).toEqual(["status", "apps"]);
    // The second went out only once the first was answered: none found another under way.
    expect(sent.map((one) => one.inFlight)).toEqual([0, 0]);
  });

  it("passes a refusal on with the helper's own code and words", async () => {
    const { link } = await talking({
      errors: {
        resolve: { code: "app_busy", message: "another session", hint: "wait" },
      },
    });
    const failure = await link
      .request(
        "resolve",
        { clientId: "c", target: { bundleId: "x" } },
        parseIdentity,
      )
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HelperFailureError);
    expect(failure).toMatchObject({
      code: "app_busy",
      message: "another session",
      hint: "wait",
    });
  });

  it("takes an answer of no known shape as no answer", async () => {
    const { link } = await talking({ malformed: ["apps"] });
    await expect(link.request("apps", {}, parseApps)).rejects.toMatchObject({
      problem: { code: "helper_bad_reply" },
    });
  });

  it("fails a request the helper never answers, and does not send it again", async () => {
    const { link, dataDir } = await talking({ hang: ["click"] });
    await expect(
      link.request(
        "click",
        {
          clientId: "c",
          actionId: "a1",
          expect: { pid: 1, bundleId: "b", windowId: null },
          ref: "e7",
        },
        parseIdentity,
      ),
    ).rejects.toMatchObject({ problem: { code: "helper_timeout" } });
    expect(
      lines(dataDir, "requests.log").filter((one) => one.method === "click"),
    ).toHaveLength(1);
    // The connection is still the helper's: a next request goes out on it.
    expect(await link.request("status", {}, parseStatus)).toMatchObject({
      console: true,
    });
  });

  it("fails a request that was out when the helper crashed, and starts one for the next", async () => {
    const { link, system } = await talking({ crashOn: "click" });
    await expect(
      link.request(
        "click",
        {
          clientId: "c",
          actionId: "a1",
          expect: { pid: 1, bundleId: "b", windowId: null },
          ref: "e7",
        },
        parseIdentity,
      ),
    ).rejects.toMatchObject({ problem: { code: "helper_gone" } });
    expect(await link.request("status", {}, parseStatus)).toMatchObject({
      console: true,
    });
    expect(system.spawned).toHaveLength(2);
  });

  it("stops a helper that answers shutdown cleanly, with no signal", async () => {
    const { link, system, dataDir } = await talking();
    const socket = helperPaths(dataDir).socket;
    await link.stop();
    expect(system.killed).toEqual([]);
    expect(system.pidOf(socket)).toBeUndefined();
    expect(existsSync(helperPaths(dataDir).tokenFile)).toBe(false);
    // Asked of again, it is the same stop.
    await link.stop();
  });

  it("signals a helper that will not shut down: a TERM, a grace, a KILL", async () => {
    const { link, system, dataDir } = await talking({
      ignoreShutdown: true,
      ignoreTerm: true,
    });
    const socket = helperPaths(dataDir).socket;
    const pid = system.pidOf(socket);
    expect(pid).toBeDefined();
    await link.stop();
    expect(system.killed).toEqual([
      { pid, signal: "SIGTERM" },
      { pid, signal: "SIGKILL" },
    ]);
    expect(system.pidOf(socket)).toBeUndefined();
    expect(lines(dataDir, "signals.log")).toEqual([
      expect.objectContaining({ signal: "SIGTERM" }),
    ]);
  }, 15_000);

  it("is told a thing on the connection as it stands, and never started for one", async () => {
    const dataDir = scratch();
    dirs.push(dataDir);
    vi.stubEnv("YUKI_TEST_HELPER", JSON.stringify({ console: true }));
    const system = recordingSystem();
    const link = made({ dataDir, helper: FAKE_HELPER, system });
    // Nothing is connected: said so, and nothing started for a word.
    await expect(link.tell("pause", { reason: "user" })).rejects.toMatchObject({
      problem: { code: "helper_gone" },
    });
    expect(system.spawned).toEqual([]);
    await link.ensure();
    await link.tell("pause", { reason: "user" });
    await link.tell("resume", {});
    const told = lines(dataDir, "requests.log").filter(
      (one) => one.method === "pause" || one.method === "resume",
    );
    expect(told.map((one) => one.method)).toEqual(["pause", "resume"]);
    expect(fieldOf(told[0]).params).toEqual({ reason: "user" });
    // A refusal of the helper's is passed on with its code.
    await link.stop();
    await expect(link.tell("resume", {})).rejects.toMatchObject({
      problem: { code: "helper_gone" },
    });
    expect(system.spawned).toHaveLength(1);
  });

  it("tells it in its turn behind a request that is out, one at a time as the protocol says", async () => {
    const dataDir = scratch();
    dirs.push(dataDir);
    vi.stubEnv(
      "YUKI_TEST_HELPER",
      JSON.stringify({ console: true, delay: { status: 150 } }),
    );
    const link = made({ dataDir, helper: FAKE_HELPER });
    await link.ensure();
    const [status, told] = await Promise.all([
      link.request("status", {}, parseStatus),
      link
        .tell("pause", { reason: "user" })
        .catch((error: unknown) => `not told: ${String(error)}`),
    ]);
    expect(status).toMatchObject({ console: true });
    expect(told).toBeUndefined();
    const sent = lines(dataDir, "requests.log").filter(
      (one) => one.method === "status" || one.method === "pause",
    );
    // The word went out only once the request was answered: none found another under way.
    expect(sent.map((one) => one.method)).toEqual(["status", "pause"]);
    expect(sent.map((one) => one.inFlight)).toEqual([0, 0]);
  });

  it("says error, not ok, when the helper that went away cannot be started again", async () => {
    const dataDir = scratch();
    dirs.push(dataDir);
    // The helper's idle exit, right after its first answer; the next start is a process that
    // dies as it starts.
    vi.stubEnv(
      "YUKI_TEST_HELPER",
      JSON.stringify({ console: true, exitAfter: 2 }),
    );
    let starts = 0;
    const system = recordingSystem(() =>
      starts++ === 1 ? paperChild(1) : undefined,
    );
    const link = made({ dataDir, helper: FAKE_HELPER, system });
    await link.ensure();
    expect(await link.request("status", {}, parseStatus)).toMatchObject({
      console: true,
    });
    await vi.waitFor(
      () => {
        expect(system.pidOf(helperPaths(dataDir).socket)).toBeUndefined();
      },
      { timeout: 5000 },
    );
    // The next call starts one that does not come: the standing falls to error.
    await expect(link.request("status", {}, parseStatus)).rejects.toMatchObject(
      { problem: { code: "helper_unreachable" } },
    );
    expect(link.standing).toBe("error");
    expect(system.spawned).toHaveLength(2);
  });

  it("waits as the protocol says by default", () => {
    expect(HELPER_TIMINGS).toMatchObject({
      connectMs: 10_000,
      shutdownMs: 3000,
      graceMs: 3000,
      requestMs: 30_000,
      stateMs: 45_000,
    });
  });
});
