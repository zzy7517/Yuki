/**
 * The lines of the protocol as the helper's own encoder writes them, and as the host sends them:
 * `native/computer-use/Tests/Fixtures/wire-lines.json`, made once by the Swift side and held
 * there by `WireGoldenTests.swift`. The helper is Swift and the host TypeScript against one
 * README, on machines with no Mac between them: this is what makes the two agree before a Mac
 * does. The host's other tests run against its stand-in (`fixtures/fake-computer-helper.mjs`),
 * so the stand-in is held to the same lines here too, or a mismatch would hide behind it.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPUTER_ENABLED_KEY,
  ComputerUse,
  type ComputerUseOptions,
} from "../src/computer";
import { registerComputerUseOps } from "../src/computer-ops";
import { HelperLink, helperPaths } from "../src/computer/helper-link";
import {
  parseActionResult,
  parseApps,
  parseHandshake,
  parseHelperLine,
  parseIdentity,
  parseLaunch,
  parsePaused,
  parsePermissionResult,
  parseState,
  parseStatus,
  permissionsChangedOf,
  type HelperLine,
} from "../src/computer/protocol";
import {
  computerMcpTools,
  type ComputerMcpToolDeps,
} from "../src/mcp/computer";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import {
  cleaned,
  FAKE_HELPER,
  QUICK,
  recordingSystem,
  scratch,
  settingsStore,
} from "./computer-fixture";
import { rawHelper } from "./computer-raw-helper";

/** One named line of the fixture. */
interface Golden {
  readonly name: string;
  readonly method?: string | undefined;
  readonly line: string;
}
interface Fixture {
  readonly hostToHelper: readonly Golden[];
  readonly helperToHost: readonly Golden[];
}

const FIXTURE = new URL(
  "../../../native/computer-use/Tests/Fixtures/wire-lines.json",
  import.meta.url,
);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The fixture's named lines, read as what they are; a line without a name or a text is none. */
function entries(value: unknown): Golden[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((one): Golden[] => {
    if (
      !isObject(one) ||
      typeof one.name !== "string" ||
      typeof one.line !== "string"
    ) {
      return [];
    }
    return [
      {
        name: one.name,
        line: one.line,
        ...(typeof one.method === "string" ? { method: one.method } : {}),
      },
    ];
  });
}

const fixture = (): Fixture => {
  const parsed: unknown = JSON.parse(readFileSync(FIXTURE, "utf8"));
  return {
    hostToHelper: entries(isObject(parsed) ? parsed.hostToHelper : undefined),
    helperToHost: entries(isObject(parsed) ? parsed.helperToHost : undefined),
  };
};

/** The line of a name, which must be there: the fixture and this test name the same lines. */
function pick(lines: readonly Golden[], name: string): string {
  const found = lines.find((one) => one.name === name)?.line;
  if (found === undefined) {
    throw new Error(`the fixture has no line named ${name}`);
  }
  return found;
}

/** What a line carries as JSON. */
const jsonOf = (line: string): unknown => JSON.parse(line);

/** The line as a reply, which the named ones of the helper's are. */
function replyOf(line: string): Extract<HelperLine, { type: "reply" }> {
  const parsed = parseHelperLine(line);
  if (parsed === undefined || parsed.type !== "reply") {
    throw new Error("not a reply");
  }
  return parsed;
}

/** A result as the fixture wrote it, for looking at its keys. */
function resultOf(line: string): Record<string, unknown> {
  const parsed: unknown = jsonOf(line);
  if (!isObject(parsed) || !isObject(parsed.result)) {
    throw new Error("no result on the line");
  }
  return parsed.result;
}

afterEach(() => vi.unstubAllEnvs());

/* ------------------------------------------------------ what the helper writes */

describe("the lines the helper's encoder writes", () => {
  const lines = fixture().helperToHost;
  const none = {
    accessibility: false,
    screenRecording: false,
    screenRecordingExpired: false,
  };
  const result = (name: string): unknown => {
    const parsed = replyOf(pick(lines, name));
    if (!parsed.ok) {
      throw new Error(`${name} is no success`);
    }
    return parsed.result;
  };

  it("are all read by parseHelperLine, none dropped", () => {
    expect(lines.length).toBeGreaterThan(30);
    for (const { name, line } of lines) {
      expect(parseHelperLine(line), name).toBeDefined();
    }
  });

  it("are parsed by the parser of each method, with the values they carry", () => {
    expect(parseHelperLine(pick(lines, "ready"))).toEqual({
      type: "ready",
      protocol: 1,
    });
    expect(parseHelperLine(pick(lines, "unauthorized"))).toEqual({
      type: "unauthorized",
      message: "The token is wrong, or the first line was not the auth line.",
    });
    const changed = parseHelperLine(pick(lines, "permissionsChanged"));
    if (changed === undefined) {
      throw new Error("the notification was dropped");
    }
    const note: HelperLine = changed;
    expect(permissionsChangedOf(note)).toEqual({
      accessibility: true,
      screenRecording: true,
      screenRecordingExpired: false,
    });

    expect(parseHandshake(result("handshake"))).toEqual({
      protocol: 1,
      version: "0.1.0",
      platform: "darwin",
      osVersion: "15.1",
      console: true,
      locked: false,
      capabilities: {
        elements: true,
        screenshot: true,
        axActions: true,
        launch: true,
        treeDiff: true,
        syntheticInput: false,
        hotkey: false,
      },
      permissions: none,
    });
    expect(parseStatus(result("status"))).toEqual({
      console: true,
      locked: false,
      permissions: none,
      busyApps: 1,
    });
    // Under their own key here, unlike the handshake's.
    expect(parsePermissionResult(result("requestPermission"))).toEqual({
      accessibility: true,
      screenRecording: true,
      screenRecordingExpired: false,
    });

    const apps = parseApps(result("apps"));
    expect(apps).toHaveLength(3);
    const [example, bare, tool] = apps ?? [];
    expect(example).toEqual({
      pid: 4321,
      bundleId: "com.example.app",
      name: "Example",
      path: "/Applications/Example.app",
      signer: "ABCDE12345",
      hidden: false,
      windows: [
        {
          windowId: 456,
          title: "Example — Draft",
          minimized: false,
          otherSpace: false,
          bounds: { x: 0, y: 25, width: 1200.5, height: 800 },
        },
        // No title on the wire: read as none.
        {
          windowId: 457,
          title: null,
          minimized: false,
          otherSpace: true,
          bounds: { x: -1440, y: 0, width: 1440, height: 900 },
        },
      ],
    });
    // An app with no bundle id: an empty one, and no path or signer key on the wire at all.
    expect(bare).toEqual({
      pid: 4322,
      bundleId: "",
      name: "Unnamed",
      path: null,
      signer: null,
      hidden: true,
      windows: [],
    });
    expect(tool).toEqual({
      pid: 4323,
      bundleId: "dev.example.tool",
      name: "Tool",
      path: "/Users/a/Tool.app",
      signer: "adhoc",
      hidden: false,
      windows: [
        // A window whose title is the empty string has the key, and reads as "".
        {
          windowId: 1,
          title: "",
          minimized: true,
          otherSpace: false,
          bounds: { x: 0, y: 0, width: 100, height: 80 },
        },
      ],
    });
    // The keys really are left out on the wire, or the reading above would prove nothing.
    const wireApps = resultOf(pick(lines, "apps")).apps;
    const unnamed: unknown = Array.isArray(wireApps) ? wireApps[1] : undefined;
    expect(isObject(unnamed)).toBe(true);
    expect(unnamed).not.toHaveProperty("path");
    expect(unnamed).not.toHaveProperty("signer");

    const identified = {
      pid: 4321,
      bundleId: "com.example.app",
      name: "Example",
      path: "/Applications/Example.app",
      signer: "ABCDE12345",
      windowId: 456,
      windowTitle: "Example — Draft",
      bounds: { x: 0, y: 25, width: 1200.5, height: 800 },
    };
    expect(parseIdentity(result("resolve"))).toEqual(identified);
    // No window: the window fields are null, and no path key on the wire.
    expect(parseIdentity(result("resolveNoWindow"))).toEqual({
      pid: 4323,
      bundleId: "dev.example.tool",
      name: "Tool",
      path: null,
      signer: "adhoc",
      windowId: null,
      windowTitle: null,
      bounds: null,
    });
    expect(resultOf(pick(lines, "resolveNoWindow"))).not.toHaveProperty("path");
    expect(parseLaunch(result("launch"))).toEqual({
      ...identified,
      launched: true,
    });
    expect(parseLaunch(result("launchAlreadyRunning"))).toEqual({
      pid: 4323,
      bundleId: "dev.example.tool",
      name: "Tool",
      path: null,
      signer: "adhoc",
      windowId: null,
      windowTitle: null,
      bounds: null,
      launched: false,
    });

    expect(parseState(result("state"))).toMatchObject({
      pid: 4321,
      bundleId: "com.example.app",
      windowId: 456,
      windowTitle: "Example — Draft",
      window: { x: 0, y: 25, width: 1200, height: 800 },
      axStatus: "populated",
      isDiff: false,
      elements: 2,
      coordinateSpace: "window",
      scale: 1280 / 1200,
      screenshot: {
        mime: "image/jpeg",
        width: 1280,
        height: 853,
        data: "/9j/4AAQSkZJRgABAQ==",
      },
    });
    // No screenshot: scale is null, and the screenshot too.
    expect(parseState(result("stateNoScreenshot"))).toMatchObject({
      windowId: 456,
      windowTitle: null,
      scale: null,
      screenshot: null,
      axStatus: "empty_after_wakeup",
      tree: "",
    });
    expect(parseState(result("stateDiff"))).toMatchObject({
      isDiff: true,
      scale: null,
      screenshot: null,
      window: null,
      removed: 1,
      changed: 1,
      unchanged: 1,
    });
    expect(parseState(result("stateOtherSpace"))).toMatchObject({
      windowId: 457,
      windowTitle: null,
      axStatus: "other_space",
      scale: null,
      screenshot: null,
    });

    expect(parseActionResult(result("click"))).toEqual({
      ref: "e2",
      delivery: "ax",
      action: "press",
      verification: { state: "verified" },
    });
    expect(parseActionResult(result("scroll"))).toEqual({
      ref: "e5",
      delivery: "ax",
      action: "AXScrollDownByPage",
      verification: { state: "suspected_noop" },
    });
    expect(parseActionResult(result("type"))).toEqual({
      typed: 5,
      method: "ax_value",
      verification: { state: "landed" },
    });
    expect(parseActionResult(result("set"))).toEqual({
      typed: 1,
      method: "ax_value",
      verification: { state: "unverifiable" },
    });
    expect(parseActionResult(result("key"))).toEqual({
      delivery: "menu_ax_press",
      menuPath: ["File", "Save"],
    });
    // No menu item: no `menuPath` key at all, not a null.
    expect(parseActionResult(result("keySuppressed"))).toEqual({
      delivery: "suppressed",
    });
    expect(parseActionResult(result("replayed"))).toEqual({
      ref: "e2",
      delivery: "ax",
      action: "press",
      verification: { state: "verified" },
      replayed: true,
    });
    expect(parsePaused(result("pause"))).toBe(true);
    expect(parsePaused(result("resume"))).toBe(false);
    expect(parseActionResult(result("shutdown"))).toEqual({});
  });

  it("carry their refusals with the code and the hint the helper wrote", () => {
    const cases: [string, string, string | undefined][] = [
      [
        "failureWithHint",
        "ref_stale",
        "Read the state again and use a current number.",
      ],
      ["failurePaused", "paused", "A person resumes it in Yuki."],
      ["failureInvalidArgs", "invalid_args", undefined],
      ["failureNoHint", "target_changed", undefined],
      [
        "failureDuplicate",
        "duplicate_action",
        "Read the state to see whether it did.",
      ],
      ["failureForbidden", "forbidden_target", "A person uses it themselves."],
      ["failureKeyBlocked", "key_blocked", "The person does that themselves."],
      ["failureInternal", "internal", undefined],
    ];
    for (const [name, code, hint] of cases) {
      const refusal = replyOf(pick(lines, name));
      expect(refusal.ok, name).toBe(false);
      if (refusal.ok) {
        throw new Error(`${name} is no refusal`);
      }
      expect(refusal.error.code, name).toBe(code);
      expect(refusal.error.message, name).not.toBe("");
      expect(refusal.error.hint, name).toBe(hint);
    }
  });
});

/* -------------------------------------------------------- what the host sends */

/**
 * A line with the host's own ids swapped for the fixture's, re-written in the key order it came
 * in, so the two compare byte for byte.
 */
function asFixtureLine(recorded: string, golden: string): string {
  const mine: unknown = jsonOf(recorded);
  const theirs: unknown = jsonOf(golden);
  if (!isObject(mine) || !isObject(theirs)) {
    return recorded;
  }
  if (typeof theirs.token === "string" && typeof mine.token === "string") {
    mine.token = theirs.token;
  }
  if (typeof theirs.id === "string" && typeof mine.id === "string") {
    mine.id = theirs.id;
  }
  if (isObject(theirs.params) && isObject(mine.params)) {
    for (const key of ["actionId", "clientId"]) {
      if (theirs.params[key] !== undefined && mine.params[key] !== undefined) {
        mine.params[key] = theirs.params[key];
      }
    }
  }
  return JSON.stringify(mine);
}

/** An expected line: the fixture's by name, or one written here. */
interface Sent {
  readonly name: string | null;
  readonly line: string;
}
const fixtureLine = (name: string): Sent => ({
  name,
  line: pick(fixture().hostToHelper, name),
});
/** The resolve the gate sends before each action, each read of a target and each launch. */
const resolveOf = (target: Record<string, unknown>): Sent => ({
  name: "a resolve the gate sends",
  line: JSON.stringify({
    id: "q0",
    method: "resolve",
    params: { clientId: "session-1", target },
  }),
});

/** The fixture's world, in the README's shape. */
const WINDOW = {
  windowId: 456,
  title: "Example — Draft",
  minimized: false,
  otherSpace: false,
  bounds: { x: 0, y: 25, width: 1200.5, height: 800 },
};
const EXAMPLE = {
  pid: 4321,
  bundleId: "com.example.app",
  name: "Example",
  path: "/Applications/Example.app",
  signer: "ABCDE12345",
  hidden: false,
  windows: [WINDOW],
};
const TOOL = {
  pid: 4323,
  bundleId: "dev.example.tool",
  name: "Tool",
  path: "/Users/a/Tool.app",
  signer: "adhoc",
  hidden: false,
  windows: [
    {
      windowId: 1,
      title: "",
      minimized: true,
      otherSpace: false,
      bounds: { x: 0, y: 0, width: 100, height: 80 },
    },
  ],
};
/** The example app with the fixture's second window too: on another desktop, with no title. */
const EXAMPLE_FULL = {
  ...EXAMPLE,
  windows: [
    WINDOW,
    {
      windowId: 457,
      minimized: false,
      otherSpace: true,
      bounds: { x: -1440, y: 0, width: 1440, height: 900 },
    },
  ],
};
/** The tool app with no path of its own: none on the wire. */
const TOOL_WITHOUT_PATH = {
  pid: TOOL.pid,
  bundleId: TOOL.bundleId,
  name: TOOL.name,
  signer: TOOL.signer,
  hidden: TOOL.hidden,
  windows: TOOL.windows,
};
/** The example app with a window that has no title, as wide as the fixture's screenshot says. */
const UNTITLED = {
  ...EXAMPLE,
  windows: [
    {
      windowId: WINDOW.windowId,
      minimized: WINDOW.minimized,
      otherSpace: WINDOW.otherSpace,
      bounds: { x: 0, y: 25, width: 1200, height: 800 },
    },
  ],
};

describe("the lines the host sends", () => {
  it("are the fixture's, byte for byte, through the link, the operations and the tools", async () => {
    const golden = fixture().hostToHelper;
    // The five the helper refuses are not lines the host makes: what it must never send.
    const never = new Set([
      "unknownMethod",
      "authWithoutToken",
      "requestWithoutId",
      "notAnObject",
      "notJson",
    ]);
    const named = golden
      .filter((one) => !never.has(one.name))
      .map((one) => one.name);
    expect(named).toEqual([
      "auth",
      "handshake",
      "status",
      "requestPermission",
      "apps",
      "resolveByBundle",
      "resolveByPid",
      "stateDefaults",
      "stateEverything",
      "launch",
      "click",
      "type",
      "typeEmpty",
      "typeAtSelection",
      "setFlag",
      "setNumber",
      "setString",
      "key",
      "scrollDefaults",
      "scrollPages",
      "pause",
      "resume",
      "shutdown",
    ]);

    const store = settingsStore();
    store.settings.set(COMPUTER_ENABLED_KEY, true);
    const dataDir = scratch();
    // What runs is read again before each answer, so the window can go away between two calls.
    const appsFile = `${dataDir}/apps.json`;
    const running = (minimized: boolean): void => {
      writeFileSync(
        appsFile,
        JSON.stringify([
          { ...EXAMPLE, windows: [{ ...WINDOW, minimized }] },
          TOOL,
        ]),
      );
    };
    running(false);
    vi.stubEnv(
      "YUKI_TEST_HELPER",
      JSON.stringify({ appsFile, menus: ["cmd+shift+s"] }),
    );

    // A link of its own, for the lines only the link sends.
    const link = new HelperLink({
      dataDir,
      packaged: false,
      helper: FAKE_HELPER,
      moduleDir: `${dataDir}/nowhere`,
      warn: () => undefined,
      timings: QUICK,
      system: recordingSystem(),
    });
    await link.ensure();
    await link.request("status", {}, parseStatus);
    await link.request(
      "resolve",
      {
        clientId: "session-1",
        target: { bundleId: "com.example.app", windowId: 456 },
      },
      parseIdentity,
    );
    await link.request(
      "resolve",
      { clientId: "session-1", target: { pid: 4321 } },
      parseIdentity,
    );
    await link.stop();

    // The service, with its operations and its tools over it. Every action goes under the id it
    // has in the fixture, from a counter handed in for that.
    let count = 0;
    const options: ComputerUseOptions = {
      platform: "darwin",
      helper: FAKE_HELPER,
      timings: QUICK,
      system: recordingSystem(),
      actionId: (): string => `a-${String(++count)}`,
    };
    const computer = new ComputerUse({
      dataDir,
      settings: store.settings,
      warn: () => undefined,
      changed: () => undefined,
      inbox: () => undefined,
      options,
    });
    const wire = createWire({ warn: () => undefined });
    const offs: (() => void)[] = [];
    offs.push(registerComputerUseOps({ offs, wire, computer }));
    try {
      // A helper that is there has its operations at once, and the session's handshake is the
      // helper's start.
      expect(wire.descriptors().map((one) => one.name)).toContain(
        "computerUse.resume",
      );
      expect(await computer.connect()).toBe(true);
      computer.setApproval({
        approval: "auto",
        proof: computer.status().proofCode,
      });
      const op = async (
        action: string,
        args: Record<string, unknown>,
      ): Promise<void> => {
        await wire.dispatch(
          { op: "call", target: "computerUse", action, args },
          { reply: () => undefined },
        );
      };
      await op("requestPermission", { kind: "screenRecording" });

      const deps: ComputerMcpToolDeps = {
        computer,
        session: computer.session(
          {
            sessionId: "s1",
            agentId: "a1",
            conversationId: "c1",
            taskId: null,
            clientId: "session-1",
          },
          () => "turn-1",
          () => "c1",
        ),
        owner: () => ({ conversationId: "c1" }),
        isLeader: () => false,
        local: () => true,
      };
      const tools = computerMcpTools(deps);
      const call = async (
        name: string,
        input: Record<string, unknown>,
      ): Promise<string> => {
        const tool = tools.find((one) => one.name === name);
        if (tool === undefined) {
          throw new Error(`${name} is not served`);
        }
        const result = await tool.handler(input, {
          signal: new AbortController().signal,
        });
        return typeof result === "string"
          ? result
          : result.content
              .flatMap((one) => (one.type === "text" ? [one.text] : []))
              .join("\n");
      };
      const act = async (
        name: string,
        input: Record<string, unknown>,
      ): Promise<void> => {
        const answer: unknown = jsonOf(await call(name, input));
        const status = isObject(answer) ? answer.status : undefined;
        expect(status, `${name} ${JSON.stringify(input)}`).toBe("done");
      };
      const APP = "com.example.app";

      await call("computer_apps", {});
      await call("computer_state", { bundleId: APP });
      await call("computer_state", {
        pid: 4321,
        depth: 8,
        interactiveOnly: false,
        screenshot: false,
        maxWidth: 1000,
        full: true,
      });
      await act("computer_launch", { bundleId: APP });
      await act("computer_click", {
        bundleId: APP,
        ref: "e7",
        screenshot: false,
      });
      await act("computer_type", {
        bundleId: APP,
        ref: "e9",
        text: 'hello "world"',
        replace: true,
        screenshot: false,
      });
      // The window goes away, as a minimized one does: what is resolved then has no window.
      running(true);
      await act("computer_type", {
        bundleId: APP,
        ref: "e9",
        text: "",
        replace: true,
        screenshot: false,
      });
      running(false);
      await act("computer_type", {
        bundleId: APP,
        ref: "e9",
        text: "中文和 emoji 😀",
        replace: false,
        screenshot: false,
      });
      await act("computer_set", {
        bundleId: APP,
        ref: "e3",
        value: true,
        screenshot: false,
      });
      await act("computer_set", {
        bundleId: APP,
        ref: "e3",
        value: 12.5,
        screenshot: false,
      });
      await act("computer_set", {
        bundleId: APP,
        ref: "e3",
        value: "Third option",
        screenshot: false,
      });
      await act("computer_key", {
        bundleId: APP,
        combo: "cmd+shift+s",
        screenshot: false,
      });
      await act("computer_scroll", {
        bundleId: APP,
        ref: "e5",
        direction: "down",
        screenshot: false,
      });
      running(true);
      await act("computer_scroll", {
        bundleId: APP,
        ref: "e5",
        direction: "left",
        pages: 3,
        screenshot: false,
      });
      await op("pause", {});
      await op("resume", { proof: computer.status().proofCode });
      await computer.dispose();

      const wireLog = readFileSync(
        `${helperPaths(dataDir).helperData}/wire.log`,
        "utf8",
      );
      const recorded = wireLog.split("\n").filter((one) => one !== "");
      const byBundle = resolveOf({ bundleId: APP });
      const expected: Sent[] = [
        fixtureLine("auth"),
        fixtureLine("handshake"),
        fixtureLine("status"),
        fixtureLine("resolveByBundle"),
        fixtureLine("resolveByPid"),
        fixtureLine("shutdown"),
        fixtureLine("auth"),
        fixtureLine("handshake"),
        fixtureLine("requestPermission"),
        fixtureLine("apps"),
        byBundle,
        fixtureLine("stateDefaults"),
        resolveOf({ pid: 4321 }),
        fixtureLine("stateEverything"),
        byBundle,
        fixtureLine("launch"),
        byBundle,
        fixtureLine("click"),
        byBundle,
        fixtureLine("type"),
        byBundle,
        fixtureLine("typeEmpty"),
        byBundle,
        fixtureLine("typeAtSelection"),
        byBundle,
        fixtureLine("setFlag"),
        byBundle,
        fixtureLine("setNumber"),
        byBundle,
        fixtureLine("setString"),
        byBundle,
        fixtureLine("key"),
        byBundle,
        fixtureLine("scrollDefaults"),
        byBundle,
        fixtureLine("scrollPages"),
        fixtureLine("pause"),
        fixtureLine("resume"),
        fixtureLine("shutdown"),
      ];
      expect(recorded).toHaveLength(expected.length);
      for (const [index, one] of expected.entries()) {
        expect(
          asFixtureLine(recorded[index] ?? "", one.line),
          `${one.name ?? "a resolve the gate sends"} at ${String(index)}`,
        ).toBe(JSON.stringify(jsonOf(one.line)));
      }
    } finally {
      for (const off of offs.toReversed()) {
        off();
      }
      wire.dispose();
      await cleaned([dataDir], computer.dispose());
      store.db.close();
    }
  });
});

/* ------------------------------------------------------ the stand-in helper */

/** The fixture's `state` result, for its tree and its screenshot, so nothing is retyped. */
function fixtureState(): Record<string, unknown> {
  return resultOf(pick(fixture().helperToHost, "state"));
}

/** A state answer without the diff's own counts, which are the helper's diff at work on a live tree. */
function withoutCounts(
  reply: Record<string, unknown>,
): Record<string, unknown> {
  const result: unknown = reply.result;
  if (!isObject(result)) {
    throw new Error("no result in the answer");
  }
  const { changed, removed, unchanged, ...rest } = result;
  expect(
    [changed, removed, unchanged].every((one) => typeof one === "number"),
  ).toBe(true);
  return rest;
}

/** What the stand-in answered, held to the line of its name. */
function sameAs(
  name: string,
  answer: { readonly reply: Record<string, unknown> },
): void {
  const theirs: unknown = jsonOf(pick(fixture().helperToHost, name));
  expect(answer.reply, name).toEqual({
    ...(isObject(theirs) ? theirs : {}),
    id: answer.reply.id,
  });
}

/** A helper to ask, as the raw one and nothing else is. */
interface Asking {
  ask(
    method: string,
    params: Record<string, unknown>,
  ): Promise<{ readonly reply: Record<string, unknown> }>;
}

/** Ask the stand-in, and hold its answer to the line of that name. */
async function ask(
  helper: Asking,
  name: string,
  method: string,
  params: Record<string, unknown>,
): Promise<void> {
  sameAs(name, await helper.ask(method, params));
}

describe("the stand-in helper", () => {
  it("answers the lines the helper's encoder writes, in the shapes and the words of the helper", async () => {
    const state = fixtureState();
    const granted = {
      accessibility: true,
      screenRecording: true,
      screenRecordingExpired: false,
    };
    const tree = String(state.tree).split("\n");
    const world = {
      version: "0.1.0",
      osVersion: "15.1",
      busyApps: 1,
      notify: granted,
      tree,
      screenshot: state.screenshot,
      menus: ["cmd+shift+s"],
      verification: {
        click: "verified",
        scroll: "suspected_noop",
        type: "landed",
        set: "unverifiable",
      },
    };
    const identity = { pid: 4321, bundleId: "com.example.app", windowId: 456 };
    const action = (
      actionId: string,
      rest: Record<string, unknown>,
    ): Record<string, unknown> => ({
      clientId: "session-1",
      actionId,
      expect: identity,
      ...rest,
    });
    const resolved = {
      clientId: "session-1",
      target: { bundleId: "com.example.app" },
    };

    // The fixture's world: an app with a window, one with no bundle id and nothing else, and one
    // whose only window is minimized. A helper that died mid-action left one begun in the log.
    const bare = { pid: 4322, name: "Unnamed", hidden: true, windows: [] };
    const first = await rawHelper(
      { ...world, apps: [EXAMPLE_FULL, bare, TOOL] },
      [{ kind: "begin", actionId: "a-2", method: "click", pid: 4321, at: 1 }],
    );
    try {
      const lines = fixture().helperToHost;
      expect(first.opening.map((one) => jsonOf(one))).toEqual(
        [pick(lines, "ready"), pick(lines, "permissionsChanged")].map((one) =>
          jsonOf(one),
        ),
      );
      await ask(first, "handshake", "handshake", {});
      await ask(first, "status", "status", {});
      // Accessibility first, so that the next one answers the fixture's three.
      await first.ask("requestPermission", { kind: "accessibility" });
      await ask(first, "requestPermission", "requestPermission", {
        kind: "screenRecording",
      });
      await ask(first, "apps", "apps", { clientId: "session-1" });
      await ask(first, "resolve", "resolve", resolved);
      await ask(
        first,
        "click",
        "click",
        action("a-3", { ref: "e2", button: "left" }),
      );
      await ask(
        first,
        "scroll",
        "scroll",
        action("a-4", { ref: "e5", direction: "down" }),
      );
      await ask(
        first,
        "type",
        "type",
        action("a-5", { ref: "e9", text: "hello", replace: true }),
      );
      await ask(first, "set", "set", action("a-6", { ref: "e3", value: "x" }));
      await ask(first, "key", "key", action("a-7", { combo: "cmd+shift+s" }));
      await ask(
        first,
        "keySuppressed",
        "key",
        action("a-8", { combo: "cmd+k" }),
      );
      // The same action again is answered from the log, with `replayed`, and never repeated.
      await ask(
        first,
        "replayed",
        "click",
        action("a-3", { ref: "e2", button: "left" }),
      );
      // One that was begun and never reported is refused, in the helper's words.
      await ask(
        first,
        "failureDuplicate",
        "click",
        action("a-2", { ref: "e2", button: "left" }),
      );
      await ask(first, "pause", "pause", { reason: "user" });
      await ask(
        first,
        "failurePaused",
        "click",
        action("a-9", { ref: "e2", button: "left" }),
      );
      await ask(first, "resume", "resume", {});
      await ask(first, "shutdown", "shutdown", {});
    } finally {
      await first.stop();
    }

    // An app whose window is minimized and that has no path: nothing to pick, and no key.
    const second = await rawHelper({ apps: [TOOL_WITHOUT_PATH] });
    try {
      await ask(second, "resolveNoWindow", "resolve", {
        clientId: "session-1",
        target: { bundleId: "dev.example.tool" },
      });
      await ask(second, "launchAlreadyRunning", "launch", {
        clientId: "session-1",
        actionId: "a-1",
        bundleId: "dev.example.tool",
      });
      await second.ask("shutdown", {});
    } finally {
      await second.stop();
    }

    // The tree as the fixture's `state` has it. The diff's own counts are illustration in the
    // fixture, so they are set aside and all else compared.
    const wide = {
      ...EXAMPLE,
      windows: [
        { ...WINDOW, bounds: { x: 0, y: 25, width: 1200, height: 800 } },
      ],
    };
    const third = await rawHelper({
      tree,
      screenshot: state.screenshot,
      apps: [wide],
    });
    try {
      const { changed, removed, unchanged, ...theirs } = state;
      expect([changed, removed, unchanged].length).toBe(3);
      const answer = await third.ask("state", {
        ...resolved,
        screenshot: true,
      });
      expect(withoutCounts(answer.reply)).toEqual(theirs);
    } finally {
      await third.stop();
    }

    // No screenshot: scale null, the screenshot null, and a window with no title whose tree stays empty.
    const fourth = await rawHelper({ apps: [UNTITLED], tree: [] });
    try {
      await ask(fourth, "stateNoScreenshot", "state", {
        ...resolved,
        screenshot: false,
      });
      await fourth.ask("shutdown", {});
    } finally {
      await fourth.stop();
    }

    // Refusals, in the helper's own words.
    const fifth = await rawHelper({
      apps: [EXAMPLE],
      errors: {
        resolve: {
          code: "ref_stale",
          message:
            "Control e7 is no longer there; it is not re-bound to anything.",
          hint: "Read the state again and use a current number.",
        },
        click: {
          code: "target_changed",
          message:
            "pid 4321 is now dev.other.app, not the app that was resolved.",
        },
        launch: {
          code: "forbidden_target",
          message:
            "com.apple.systempreferences is on the list of apps Yuki never operates.",
          hint: "A person uses it themselves.",
        },
        key: {
          code: "key_blocked",
          message:
            "cmd+q quits, logs out, locks or powers off; Yuki does not send it.",
          hint: "The person does that themselves.",
        },
        set: { code: "internal", message: "Unexpected failure." },
      },
    });
    try {
      await ask(fifth, "failureWithHint", "resolve", resolved);
      await ask(
        fifth,
        "failureNoHint",
        "click",
        action("a-1", { ref: "e2", button: "left" }),
      );
      await ask(fifth, "failureForbidden", "launch", {
        clientId: "session-1",
        actionId: "a-2",
        bundleId: "com.apple.systempreferences",
      });
      await ask(
        fifth,
        "failureKeyBlocked",
        "key",
        action("a-3", { combo: "cmd+q" }),
      );
      await ask(
        fifth,
        "failureInternal",
        "set",
        action("a-4", { ref: "e3", value: true }),
      );
    } finally {
      await fifth.stop();
    }

    // The one the helper writes itself for a chord that names no key.
    const sixth = await rawHelper({ apps: [EXAMPLE] });
    try {
      await ask(
        sixth,
        "failureInvalidArgs",
        "key",
        action("a-1", { combo: "cmd+" }),
      );
      await sixth.ask("shutdown", {});
    } finally {
      await sixth.stop();
    }

    // A token that is not the helper's.
    const seventh = await rawHelper({ rejectToken: true });
    try {
      const refused = pick(fixture().helperToHost, "unauthorized");
      expect(seventh.opening.map((one) => jsonOf(one))).toEqual([
        jsonOf(refused),
      ]);
    } finally {
      await seventh.stop();
    }
  }, 20_000);
});
