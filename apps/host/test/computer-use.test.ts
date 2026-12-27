/**
 * Computer use as the host keeps it (`src/computer/index.ts`): the switch, the pause, the allow
 * list, the proof, and the gate each call goes through, against the stand-in helper. The order is
 * the design's: switch, pause, platform, who the target is, the forbidden list, approval, and only
 * then the helper. Each step is shown to stop the call before the next one is reached.
 */
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerComputerUseOps } from "../src/computer-ops";
import {
  COMPUTER_APPS_KEY,
  COMPUTER_ENABLED_KEY,
  ComputerUse,
  type ComputerUseOptions,
  COMPUTER_TOOL_NAMES,
  type RunSpec,
  COMPUTER_PAUSED_KEY,
} from "../src/computer";
import { blockedBundle } from "../src/computer/blocked";
import { helperPaths } from "../src/computer/helper-link";
import { parseActionResult, type HelperTarget } from "../src/computer/protocol";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import {
  cleaned,
  computer,
  defined,
  FAKE_HELPER,
  fakeHelper,
  field,
  jsonLines,
  NOTES,
  paperChild,
  QUICK,
  recordingSystem,
  scratch,
  SETTINGS_APP,
  settingsStore,
} from "./computer-fixture";

const TARGET: HelperTarget = { bundleId: "com.example.notes" };
const BINDING = {
  sessionId: "session-1",
  agentId: "agent-1",
  conversationId: "chat-1",
  taskId: null,
  clientId: "session:session-1",
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The operations a Mac with a helper declares, all at once. */
const SEVEN = [
  "computerUse.pause",
  "computerUse.requestPermission",
  "computerUse.resume",
  "computerUse.revokeApp",
  "computerUse.setApproval",
  "computerUse.setEnabled",
  "computerUse.status",
];

afterEach(() => vi.unstubAllEnvs());

/** A service with the switch on and a helper that lists the two apps. */
async function rig(
  config: Record<string, unknown> = {},
  options: Partial<ComputerUseOptions> = {},
) {
  const store = settingsStore();
  store.settings.set(COMPUTER_ENABLED_KEY, true);
  const made = computer(
    store.settings,
    { apps: [NOTES, SETTINGS_APP], ...config },
    options,
  );
  let turn = "turn-1";
  const send = vi.fn(async () => undefined);
  made.computer.approvals.attachChats({
    writingIn: () => turn,
    replyStatus: () => "working",
    conversationLive: () => true,
    send,
  });
  const session = made.computer.session(
    BINDING,
    () => turn,
    () => "chat-1",
  );
  // What a session that may use the tools waits for: the helper's handshake.
  await made.computer.connect();
  return {
    ...made,
    ...store,
    session,
    send,
    turnTo: (next: string) => (turn = next),
    turn: () => turn,
  };
}

function clicks(made: { dataDir: string }): Record<string, unknown>[] {
  return jsonLines(join(helperPaths(made.dataDir).helperData, "requests.log"));
}

/** The first click the helper was sent. */
function firstClick(made: { dataDir: string }): Record<string, unknown> {
  return defined(
    clicks(made).find((one) => one.method === "click"),
    "a click",
  );
}

/** A click on the Notes app's first element, as the tool sends it. */
function clickSpec(): RunSpec<Record<string, unknown>> {
  return {
    tool: "computer_click",
    target: TARGET,
    action: true,
    args: { target: TARGET, ref: "e1" },
    send: ({ clientId, actionId, expect: expected }) => ({
      method: "click",
      params: { clientId, actionId, expect: expected, ref: "e1" },
    }),
    parse: parseActionResult,
  };
}

describe("the status", () => {
  it("says what the host knows of its helper, and the first thing in the way", async () => {
    const made = await rig({
      permissions: {
        accessibility: false,
        screenRecording: false,
        screenRecordingExpired: false,
      },
    });
    try {
      const status = made.computer.status();
      expect(status).toMatchObject({
        helper: "ok",
        helperVersion: "0.0.0-fake",
        helperProtocol: 1,
        enabled: true,
        approval: "ask",
        paused: false,
        pausedReason: null,
        permissions: { accessibility: false, screenRecording: false },
        screenRecordingExpired: false,
        problem: "accessibility_missing",
      });
      expect(status.proofCode).toMatch(/^\d{4}$/u);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("names the obstacles in order, and none when an agent could be let loose", async () => {
    const cases: [Record<string, string>, string | null][] = [
      [
        {
          accessibility: "false",
          screenRecording: "false",
          screenRecordingExpired: "false",
        },
        "accessibility_missing",
      ],
      [
        {
          accessibility: "true",
          screenRecording: "false",
          screenRecordingExpired: "true",
        },
        "screen_recording_expired",
      ],
      [
        {
          accessibility: "true",
          screenRecording: "false",
          screenRecordingExpired: "false",
        },
        "screen_recording_missing",
      ],
      [
        {
          accessibility: "true",
          screenRecording: "true",
          screenRecordingExpired: "false",
        },
        null,
      ],
    ];
    for (const [permissions, problem] of cases) {
      const made = await rig({
        permissions: {
          accessibility: permissions.accessibility === "true",
          screenRecording: permissions.screenRecording === "true",
          screenRecordingExpired: permissions.screenRecordingExpired === "true",
        },
      });
      try {
        expect(made.computer.status().problem).toBe(problem);
      } finally {
        await cleaned([made.dataDir], made.computer.dispose());
        made.db.close();
      }
    }
  });

  it("keeps the settings page on one code for the host's life, and gives each card one of its own", async () => {
    const made = await rig();
    try {
      // The page reads the status as often as it likes, from the state or the operation: the
      // code never moves under it, whoever else refreshed.
      const first = made.computer.status().proofCode;
      expect(first).toMatch(/^\d{4}$/u);
      for (let index = 0; index < 8; index++) {
        expect(made.computer.status().proofCode).toBe(first);
      }
      // A question put to a person carries a code of its own, and leaves the page's alone.
      const asked = await made.session.run(clickSpec());
      if (asked.kind !== "awaiting_approval") {
        throw new Error("not a question");
      }
      expect(asked.view.computerUse?.proofCode).toMatch(/^\d{4}$/u);
      expect(made.computer.status().proofCode).toBe(first);
      // (Once in ten thousand the card's code is the page's; then the page's still counts.)
      if (asked.view.computerUse?.proofCode !== first) {
        await expect(
          made.computer.resume({ proof: asked.view.computerUse?.proofCode }),
        ).rejects.toMatchObject({ problem: { code: "proof_wrong" } });
      }
      // The page's code is the one that loosens, as long after it was first read.
      await made.computer.pause({});
      expect(await made.computer.resume({ proof: first })).toMatchObject({
        paused: false,
      });
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("shows through the operation the same code the state holds, however often it is asked", async () => {
    const made = await rig();
    const offs: (() => void)[] = [];
    const wire = createWire({ warn: () => undefined });
    try {
      offs.push(
        registerComputerUseOps({
          offs,
          wire,
          computer: made.computer,
        }),
      );
      const asked = async (): Promise<string> => {
        const outcome = await wire.dispatch(
          { op: "call", target: "computerUse", action: "status", args: {} },
          { reply: () => undefined },
        );
        const status: unknown = outcome.result;
        if (!isObject(status) || typeof status.proofCode !== "string") {
          throw new Error("the status operation answered no code");
        }
        return status.proofCode;
      };
      // Another client refreshed the page in between: the code one holds is still the one,
      // and it is the one the target's state pushes too.
      const mine = await asked();
      expect(await asked()).toBe(mine);
      expect(made.computer.status().proofCode).toBe(mine);
      expect(wire.snapshot("computerUse")?.sections.status).toMatchObject({
        proofCode: mine,
      });
      expect(await asked()).toBe(mine);
    } finally {
      for (const off of offs.toReversed()) {
        off();
      }
      wire.dispose();
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("is of a helper that is missing or of another protocol, and never asks for one again", async () => {
    const store = settingsStore();
    store.settings.set(COMPUTER_ENABLED_KEY, true);
    const dir = scratch();
    const system = recordingSystem();
    const missing = new ComputerUse({
      dataDir: dir,
      settings: store.settings,
      warn: () => undefined,
      changed: () => undefined,
      inbox: () => undefined,
      options: { platform: "darwin", timings: QUICK, system },
    });
    expect(missing.status()).toMatchObject({
      helper: "missing",
      helperVersion: null,
      helperProtocol: null,
      permissions: null,
      problem: "helper_missing",
    });
    expect(missing.hasHelper()).toBe(false);
    expect(await missing.connect()).toBe(false);
    expect(system.spawned).toEqual([]);
    const mismatch = new ComputerUse({
      dataDir: dir,
      settings: store.settings,
      warn: () => undefined,
      changed: () => undefined,
      inbox: () => undefined,
      options: {
        platform: "darwin",
        helper: fakeHelper({ protocol: 7 }),
        timings: QUICK,
        system: recordingSystem(),
      },
    });
    expect(mismatch.hasHelper()).toBe(true);
    expect(await mismatch.connect()).toBe(false);
    expect(mismatch.status()).toMatchObject({
      helper: "mismatch",
      helperProtocol: 7,
      problem: "helper_mismatch",
    });
    await cleaned([dir], mismatch.dispose());
    store.db.close();
  });

  it("serves no tool while the switch is off, the helper is not ok, or it is not on the console", async () => {
    const made = await rig();
    try {
      expect(made.computer.toolNames()).toEqual([...COMPUTER_TOOL_NAMES]);
      made.settings.set(COMPUTER_ENABLED_KEY, false);
      expect(made.computer.toolNames()).toEqual([]);
      made.settings.set(COMPUTER_ENABLED_KEY, true);
      // Only what the helper says it can do.
      const limited = await rig({
        capabilities: {
          elements: true,
          screenshot: true,
          axActions: false,
          launch: true,
          treeDiff: true,
          syntheticInput: false,
          hotkey: false,
        },
      });
      try {
        expect(limited.computer.toolNames()).toEqual([
          "computer_apps",
          "computer_state",
          "computer_launch",
        ]);
      } finally {
        await cleaned([limited.dataDir], limited.computer.dispose());
        limited.db.close();
      }
      const away = await rig({ console: false });
      try {
        expect(away.computer.toolNames()).toEqual([]);
        expect(away.computer.offered()).toBe(false);
        // A helper up but not on the console would serve none: the guess says so too.
        expect(away.computer.wouldServe()).toBe(false);
      } finally {
        await cleaned([away.dataDir], away.computer.dispose());
        away.db.close();
      }
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });
});

describe("the helper is started when first needed, not with the host", () => {
  it("waits idle from the host's start, and nothing is started for a session while the switch is off", async () => {
    const store = settingsStore();
    const system = recordingSystem();
    const made = computer(store.settings, {}, { system });
    try {
      // The host has started on a Mac that has the helper: it is found and not spoken to, and
      // nothing is wrong with it.
      expect(system.spawned).toEqual([]);
      expect(made.computer.hasHelper()).toBe(true);
      expect(made.computer.status()).toMatchObject({
        helper: "idle",
        helperVersion: null,
        helperProtocol: null,
        permissions: null,
        problem: null,
      });
      expect(made.computer.toolNames()).toEqual([]);
      // A session that may not use the tools, for the switch is off, starts nothing.
      expect(made.computer.wouldServe()).toBe(false);
      expect(await made.computer.connect()).toBe(false);
      expect(system.spawned).toEqual([]);
      // With the switch on, the same session waits for a handshake before it is served.
      store.settings.set(COMPUTER_ENABLED_KEY, true);
      expect(made.computer.wouldServe()).toBe(true);
      expect(await made.computer.connect()).toBe(true);
      expect(system.spawned).toHaveLength(1);
      expect(made.computer.status()).toMatchObject({
        helper: "ok",
        helperProtocol: 1,
      });
      expect(made.computer.toolNames()).toEqual([...COMPUTER_TOOL_NAMES]);
      expect(made.computer.wouldServe()).toBe(true);
      // The next session finds it up: nothing is started a second time.
      expect(await made.computer.connect()).toBe(true);
      expect(system.spawned).toHaveLength(1);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      store.db.close();
    }
  });

  it("starts nothing on a host that is not a Mac, however it is asked", async () => {
    const store = settingsStore();
    store.settings.set(COMPUTER_ENABLED_KEY, true);
    const system = recordingSystem();
    const made = computer(store.settings, {}, { platform: "linux", system });
    try {
      expect(await made.computer.connect()).toBe(false);
      made.computer.wake();
      expect(made.computer.wouldServe()).toBe(false);
      // Nothing came of asking in a tick either.
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          resolve();
        }, 50);
      });
      expect(system.spawned).toEqual([]);
      expect(made.computer.status().helper).toBe("idle");
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      store.db.close();
    }
  });

  it("is started in the background by the status operation, which answers idle at once and ok once it is up", async () => {
    const store = settingsStore();
    const system = recordingSystem();
    const made = computer(store.settings, {}, { system });
    const offs: (() => void)[] = [];
    const wire = createWire({ warn: () => undefined });
    const ask = async (): Promise<unknown> => {
      const outcome = await wire.dispatch(
        { op: "call", target: "computerUse", action: "status", args: {} },
        { reply: () => undefined },
      );
      return outcome.result;
    };
    try {
      offs.push(
        registerComputerUseOps({ offs, wire, computer: made.computer }),
      );
      // Seven operations at once, for a helper that is there and not started yet.
      expect(
        wire
          .descriptors()
          .map((one) => one.name)
          .toSorted(),
      ).toEqual(SEVEN);
      // A person opened the page: what they read first is that the helper is there, waiting.
      expect(await ask()).toMatchObject({
        helper: "idle",
        problem: null,
        permissions: null,
      });
      expect(system.spawned).toHaveLength(1);
      // It comes up behind that answer, and the page is told.
      await vi.waitFor(
        () => {
          expect(made.computer.status()).toMatchObject({ helper: "ok" });
        },
        { timeout: 5000 },
      );
      expect(await ask()).toMatchObject({
        helper: "ok",
        helperProtocol: 1,
      });
      // One that is ok is not started again by a look at the page.
      expect(system.spawned).toHaveLength(1);
    } finally {
      for (const off of offs.toReversed()) {
        off();
      }
      wire.dispose();
      await cleaned([made.dataDir], made.computer.dispose());
      store.db.close();
    }
  });

  it("says helper_error while it will not start, and one more look starts it again", async () => {
    const store = settingsStore();
    // The first start is a process that dies as it starts; the next is the stand-in itself.
    let starts = 0;
    const system = recordingSystem(() =>
      starts++ === 0 ? paperChild(1) : undefined,
    );
    const made = computer(
      store.settings,
      {
        permissions: {
          accessibility: true,
          screenRecording: true,
          screenRecordingExpired: false,
        },
      },
      { system },
    );
    try {
      expect(made.computer.status().problem).toBeNull();
      made.computer.wake();
      await vi.waitFor(
        () => {
          expect(made.computer.status()).toMatchObject({
            helper: "error",
            problem: "helper_error",
          });
        },
        { timeout: 5000 },
      );
      expect(system.spawned).toHaveLength(1);
      expect(made.computer.toolNames()).toEqual([]);
      // The next look is one more try, and this time it comes up: the error is gone, and with
      // the permissions granted nothing is in the way.
      made.computer.wake();
      await vi.waitFor(
        () => {
          expect(made.computer.status()).toMatchObject({
            helper: "ok",
            problem: null,
          });
        },
        { timeout: 5000 },
      );
      expect(system.spawned).toHaveLength(2);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      store.db.close();
    }
  });

  it("is not started to be told of a pause; one that is started later is told then", async () => {
    const store = settingsStore();
    const system = recordingSystem();
    const made = computer(store.settings, {}, { system });
    try {
      // The host's own pause is kept and written down, with the helper still idle.
      expect(await made.computer.pause({})).toMatchObject({
        paused: true,
        pausedReason: "user",
        helper: "idle",
      });
      expect(store.settings.get(COMPUTER_PAUSED_KEY)).toEqual({
        reason: "user",
      });
      expect(system.spawned).toEqual([]);
      // Resuming is the host's own too: only the code is asked for.
      await expect(made.computer.resume({})).rejects.toMatchObject({
        problem: { code: "proof_required" },
      });
      await made.computer.resume({ proof: made.computer.status().proofCode });
      expect(system.spawned).toEqual([]);
      // Paused again, and a session starts the helper: the first thing after the handshake is
      // the pause, in the helper's own words.
      await made.computer.pause({});
      store.settings.set(COMPUTER_ENABLED_KEY, true);
      expect(await made.computer.connect()).toBe(true);
      const methods = clicks(made).map((one) => one.method);
      expect(methods.slice(methods.indexOf("handshake"))).toContain("pause");
      expect(
        clicks(made)
          .filter((one) => one.method === "pause")
          .map((one) => one.params),
      ).toEqual([{ reason: "user" }]);
      // Connected, it hears a resume at once.
      await made.computer.resume({ proof: made.computer.status().proofCode });
      expect(clicks(made).map((one) => one.method)).toContain("resume");
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      store.db.close();
    }
  });

  it("is started by requestPermission, which is refused by the code of one that is missing or of another protocol", async () => {
    const store = settingsStore();
    const system = recordingSystem();
    const made = computer(
      store.settings,
      {
        permissions: {
          accessibility: false,
          screenRecording: true,
          screenRecordingExpired: false,
        },
      },
      { system },
    );
    try {
      expect(
        await made.computer.requestPermission({ kind: "accessibility" }),
      ).toMatchObject({
        helper: "ok",
        permissions: { accessibility: true, screenRecording: true },
      });
      expect(system.spawned).toHaveLength(1);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
    }
    store.settings.set(COMPUTER_ENABLED_KEY, true);
    const dir = scratch();
    const absent = new ComputerUse({
      dataDir: dir,
      settings: store.settings,
      warn: () => undefined,
      changed: () => undefined,
      inbox: () => undefined,
      options: {
        platform: "darwin",
        timings: QUICK,
        system: recordingSystem(),
      },
    });
    await expect(
      absent.requestPermission({ kind: "accessibility" }),
    ).rejects.toMatchObject({ problem: { code: "helper_missing" } });
    expect(absent.wouldServe()).toBe(false);
    const otherSystem = recordingSystem();
    const other = computer(
      store.settings,
      { protocol: 9 },
      { system: otherSystem },
    );
    try {
      await expect(
        other.computer.requestPermission({ kind: "accessibility" }),
      ).rejects.toMatchObject({ problem: { code: "helper_mismatch" } });
      expect(other.computer.status()).toMatchObject({
        helper: "mismatch",
        helperProtocol: 9,
        problem: "helper_mismatch",
      });
      expect(other.computer.wouldServe()).toBe(false);
      expect(other.computer.toolNames()).toEqual([]);
      // Asked of again, nothing is started: the answer will not change before the app does.
      other.computer.wake();
      expect(await other.computer.connect()).toBe(false);
      expect(otherSystem.spawned).toHaveLength(1);
    } finally {
      await cleaned([dir, other.dataDir], other.computer.dispose());
      store.db.close();
    }
  });
});

describe("loosening needs a person's proof", () => {
  it("turns on only with the code shown last, and off with none", async () => {
    const store = settingsStore();
    const made = computer(store.settings, {});
    try {
      expect(() => made.computer.setEnabled({ enabled: true })).toThrow(
        expect.objectContaining({ problem: { code: "proof_required" } }),
      );
      expect(() =>
        made.computer.setEnabled({ enabled: true, proof: "0000" }),
      ).toThrow(expect.objectContaining({ problem: { code: "proof_wrong" } }));
      expect(store.settings.get(COMPUTER_ENABLED_KEY)).toBeUndefined();
      const code = made.computer.status().proofCode;
      expect(
        made.computer.setEnabled({ enabled: true, proof: code }).enabled,
      ).toBe(true);
      // Turning off tightens: anyone may.
      expect(() => made.computer.setEnabled({ enabled: false })).not.toThrow();
      expect(store.settings.get(COMPUTER_ENABLED_KEY)).toBe(false);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      store.db.close();
    }
  });

  it("switches to auto only with the code, and back to ask with none", async () => {
    const made = await rig();
    try {
      expect(() => made.computer.setApproval({ approval: "auto" })).toThrow(
        expect.objectContaining({ problem: { code: "proof_required" } }),
      );
      const code = made.computer.status().proofCode;
      expect(
        made.computer.setApproval({ approval: "auto", proof: code }).approval,
      ).toBe("auto");
      expect(() =>
        made.computer.setApproval({ approval: "ask" }),
      ).not.toThrow();
      expect(() =>
        made.computer.setApproval({
          // @ts-expect-error a value the type says cannot come; the service refuses it all the same
          approval: "never",
        }),
      ).toThrow(/ask or auto/u);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("pauses with no proof, tells the helper, and resumes only with one", async () => {
    const made = await rig();
    try {
      const paused = await made.computer.pause({});
      expect(paused).toMatchObject({ paused: true, pausedReason: "user" });
      await expect(made.computer.resume({})).rejects.toMatchObject({
        problem: { code: "proof_required" },
      });
      expect(made.computer.status().paused).toBe(true);
      const code = made.computer.status().proofCode;
      expect(await made.computer.resume({ proof: code })).toMatchObject({
        paused: false,
        pausedReason: null,
      });
      const methods = clicks(made).map((one) => one.method);
      expect(methods).toContain("pause");
      expect(methods).toContain("resume");
      // The helper hears whose pause it is, in the helper's own words.
      expect(
        clicks(made)
          .filter((one) => one.method === "pause")
          .map((one) => one.params),
      ).toEqual([{ reason: "user" }]);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("pauses for a person alone: a session's reason is refused, not recorded as one", async () => {
    const made = await rig();
    const offs: (() => void)[] = [];
    const wire = createWire({ warn: () => undefined });
    try {
      offs.push(
        registerComputerUseOps({
          offs,
          wire,
          computer: made.computer,
        }),
      );
      // The helper is to be had, so the six that need it are declared with the status, at once.
      expect(wire.descriptors().map((one) => one.name)).toContain(
        "computerUse.pause",
      );
      // A client that still sends the old reason is told it is not one, and nothing is paused.
      await expect(
        wire.dispatch(
          {
            op: "call",
            target: "computerUse",
            action: "pause",
            args: { reason: "session" },
          },
          { reply: () => undefined },
        ),
      ).rejects.toMatchObject({ problem: { code: "invalid_args" } });
      expect(made.computer.status()).toMatchObject({ paused: false });
      expect(clicks(made).map((one) => one.method)).not.toContain("pause");
      // The service itself refuses it too, whatever a caller's types say.
      await expect(
        made.computer.pause({
          // @ts-expect-error a reason the type says cannot come; the service refuses it all the same
          reason: "session",
        }),
      ).rejects.toMatchObject({ problem: { code: "invalid_args" } });
      expect(made.computer.status()).toMatchObject({ paused: false });
      // An older host may have kept it; a host that starts on that reads a person's pause.
      made.settings.set(COMPUTER_PAUSED_KEY, { reason: "session" });
      const older = computer(made.settings, {});
      try {
        expect(older.computer.status()).toMatchObject({
          paused: true,
          pausedReason: "user",
        });
        await older.computer.resume({
          proof: older.computer.status().proofCode,
        });
      } finally {
        await cleaned([older.dataDir], older.computer.dispose());
      }
      // A person's pause is taken as given.
      expect(await made.computer.pause({ reason: "user" })).toMatchObject({
        paused: true,
        pausedReason: "user",
      });
    } finally {
      for (const off of offs.toReversed()) {
        off();
      }
      wire.dispose();
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("keeps the pause across a host restart, and tells a helper that started again", async () => {
    const store = settingsStore();
    store.settings.set(COMPUTER_ENABLED_KEY, true);
    const first = computer(store.settings, {});
    // Pausing starts nothing: the host's own pause is what is kept.
    await first.computer.pause({});
    await cleaned([first.dataDir], first.computer.dispose());
    // The host restarts on the same settings and directory, and a session starts the helper.
    const again = computer(store.settings, {});
    try {
      expect(again.computer.status().paused).toBe(true);
      expect(await again.computer.connect()).toBe(true);
      const methods = clicks(again).map((one) => one.method);
      expect(methods.slice(methods.indexOf("handshake"))).toContain("pause");
      // Resumed by a person, a restart is not paused: nothing is told to the helper.
      const { proofCode } = again.computer.status();
      await again.computer.resume({ proof: proofCode });
    } finally {
      await cleaned([again.dataDir], again.computer.dispose());
    }
    const third = computer(store.settings, {});
    try {
      expect(third.computer.status().paused).toBe(false);
      await third.computer.connect();
      expect(clicks(third).map((one) => one.method)).not.toContain("pause");
    } finally {
      await cleaned([third.dataDir], third.computer.dispose());
      store.db.close();
    }
  });

  it("reads a pause it cannot make sense of as a pause: unknown is not go on", () => {
    const store = settingsStore();
    store.settings.set(COMPUTER_PAUSED_KEY, "garbage");
    const made = computer(store.settings, {});
    expect(made.computer.status()).toMatchObject({
      paused: true,
      pausedReason: "user",
    });
    cleaned([made.dataDir]);
    store.db.close();
  });

  it("keeps the apps a person allowed, bound to their signer, and takes them off whole", async () => {
    const made = await rig();
    try {
      made.computer.allowApp(
        { bundleId: "com.example.notes", signer: "EXAMPLETEAM12" },
        "Notes",
      );
      made.computer.allowApp(
        { bundleId: "com.example.notes", signer: null },
        "Notes",
      );
      expect(made.computer.apps()).toEqual([
        expect.objectContaining({
          bundleId: "com.example.notes",
          signer: "EXAMPLETEAM12",
          appName: "Notes",
          useCount: 0,
          lastUsedAt: null,
        }),
        expect.objectContaining({
          bundleId: "com.example.notes",
          appName: "Notes",
          useCount: 0,
        }),
      ]);
      expect(made.computer.apps()[1]).not.toHaveProperty("signer");
      made.computer.revokeApp("com.example.notes");
      expect(made.computer.apps()).toEqual([]);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });
});

describe("the gate, in order", () => {
  it("stops at the switch before anything is asked of the helper", async () => {
    const made = await rig();
    try {
      made.settings.set(COMPUTER_ENABLED_KEY, false);
      expect(await made.session.run(clickSpec())).toMatchObject({
        kind: "refused",
        code: "computer_disabled",
      });
      expect(clicks(made).some((one) => one.method === "resolve")).toBe(false);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("stops at the pause", async () => {
    const made = await rig();
    try {
      await made.computer.pause({});
      expect(await made.session.run(clickSpec())).toMatchObject({
        kind: "refused",
        code: "paused",
      });
      expect(clicks(made).some((one) => one.method === "resolve")).toBe(false);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("stops on a host that is not a Mac", async () => {
    const made = await rig({}, { platform: "linux" });
    try {
      expect(await made.session.run(clickSpec())).toMatchObject({
        kind: "refused",
        code: "unsupported_platform",
      });
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("asks the helper who the target is, and stops when it cannot say", async () => {
    const made = await rig();
    try {
      const result = await made.session.run({
        ...clickSpec(),
        target: { bundleId: "com.example.gone" },
      });
      expect(result).toMatchObject({
        kind: "refused",
        code: "app_not_installed",
      });
      expect(clicks(made).some((one) => one.method === "click")).toBe(false);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("passes a refusal on with the helper's own code and words", async () => {
    const made = await rig({
      errors: {
        resolve: {
          code: "app_busy",
          message: "another session has it",
          hint: "wait a while",
        },
      },
    });
    try {
      const busy = await made.session.run(clickSpec());
      expect(busy).toMatchObject({
        kind: "refused",
        code: "app_busy",
        message: "another session has it",
        hint: "wait a while",
      });
      expect(busy).toHaveProperty(
        "advice",
        expect.stringContaining("Another session"),
      );
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("refuses a target on the forbidden list before the approval is asked", async () => {
    expect(blockedBundle(String(SETTINGS_APP.bundleId))).toBe(
      "system_settings",
    );
    const made = await rig();
    try {
      const result = await made.session.run({
        ...clickSpec(),
        target: { bundleId: "com.apple.systempreferences" },
      });
      expect(result).toMatchObject({
        kind: "refused",
        code: "forbidden_target",
      });
      expect(result).toHaveProperty(
        "message",
        expect.stringContaining("System Settings"),
      );
      expect(clicks(made).some((one) => one.method === "click")).toBe(false);
      expect(made.computer.approvals.pending()).toEqual([]);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("puts the question to the person at once, and sends nothing", async () => {
    const made = await rig();
    try {
      const result = await made.session.run(clickSpec());
      expect(result.kind).toBe("awaiting_approval");
      if (result.kind !== "awaiting_approval") {
        throw new Error("not a question");
      }
      expect(result.view.computerUse).toMatchObject({
        appName: "Notes",
        bundleId: "com.example.notes",
        signer: "EXAMPLETEAM12",
        tool: "computer_click",
      });
      expect(result.view.computerUse?.proofCode).toMatch(/^\d{4}$/u);
      expect(result.view.options).toEqual([
        "allow_once",
        "allow_always",
        "refuse",
      ]);
      expect(clicks(made).some((one) => one.method === "click")).toBe(false);
      expect(made.computer.approvals.pending().map((one) => one.id)).toEqual([
        result.view.id,
      ]);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("lets a call through with auto, and the helper hears the session, the action and the target", async () => {
    const made = await rig();
    try {
      made.computer.setApproval({
        approval: "auto",
        proof: made.computer.status().proofCode,
      });
      const result = await made.session.run(clickSpec());
      expect(result).toMatchObject({
        kind: "done",
        replayed: false,
        value: { ref: "e1", verification: { state: "verified" } },
      });
      const sent = firstClick(made);
      expect(field(sent, "params")).toMatchObject({
        clientId: "session:session-1",
        expect: { pid: 501, bundleId: "com.example.notes", windowId: 9001 },
        ref: "e1",
      });
      expect(field(sent, "params").actionId).toMatch(/^[0-9a-f-]{36}$/u);
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("lets an allowed app through by bundle id and signer, and counts its use", async () => {
    const made = await rig();
    try {
      made.computer.allowApp(
        { bundleId: "com.example.notes", signer: "EXAMPLETEAM12" },
        "Notes",
      );
      expect(await made.session.run(clickSpec())).toMatchObject({
        kind: "done",
      });
      const used = made.computer.apps()[0];
      expect(used).toMatchObject({ useCount: 1 });
      expect(typeof used?.lastUsedAt).toBe("number");
      // A look-alike with the same bundle id and another signer is not the app that was allowed.
      made.computer.revokeApp("com.example.notes");
      made.computer.allowApp(
        { bundleId: "com.example.notes", signer: "OTHERTEAM999" },
        "Notes",
      );
      const again = await made.session.run(clickSpec());
      expect(again.kind).toBe("awaiting_approval");
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("reads nothing allowed from an allow list it cannot read", async () => {
    const made = await rig();
    try {
      // Not JSON of the shape: no app is allowed on it, and it is said.
      made.db.exec(
        `INSERT INTO setting (key, value, updated_at) VALUES ('${COMPUTER_APPS_KEY}', '{not json', 1) ON CONFLICT (key) DO UPDATE SET value = '{not json'`,
      );
      made.computer.setApproval({
        approval: "auto",
        proof: made.computer.status().proofCode,
      });
      const result = await made.session.run(clickSpec());
      expect(result.kind).toBe("done");
      made.computer.setApproval({ approval: "ask" });
      const again = await made.session.run(clickSpec());
      expect(again.kind).toBe("awaiting_approval");
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });
});

describe("allow this turn", () => {
  it("is bound to the turn that first uses it, and a later turn asks again", async () => {
    const made = await rig();
    try {
      const first = await made.session.run(clickSpec());
      if (first.kind !== "awaiting_approval") {
        throw new Error("not a question");
      }
      const proof = first.view.computerUse?.proofCode;
      if (proof === undefined) {
        throw new Error("the card has no code");
      }
      // The same turn, before the person answered: nothing is allowed yet.
      const again = await made.session.run(clickSpec());
      expect(again.kind).toBe("awaiting_approval");
      const answered = await made.computer.approvals.answer(first.view.id, {
        kind: "selection",
        selections: ["allow_once"],
        proof,
      });
      expect(answered).toMatchObject({ answered: true });
      expect(made.send).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: "chat-1",
          mentions: ["agent-1"],
          text: 'The user allowed operating "Notes" (com.example.notes, signed by EXAMPLETEAM12) for this turn. Go on with what you needed it for.',
        }),
      );
      // The turn that asked is over; the next one is the grant's.
      made.turnTo("turn-2");
      expect(await made.session.run(clickSpec())).toMatchObject({
        kind: "done",
      });
      expect(await made.session.run(clickSpec())).toMatchObject({
        kind: "done",
      });
      // And the turn after that asks again.
      made.turnTo("turn-3");
      const after2 = await made.session.run(clickSpec());
      expect(after2.kind).toBe("awaiting_approval");
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });
});

describe("no action twice", () => {
  it("presses the same button twice, the first time heard back, as two actions", async () => {
    const made = await rig();
    try {
      made.computer.setApproval({
        approval: "auto",
        proof: made.computer.status().proofCode,
      });
      expect(await made.session.run(clickSpec())).toMatchObject({
        kind: "done",
        replayed: false,
      });
      expect(await made.session.run(clickSpec())).toMatchObject({
        kind: "done",
        replayed: false,
      });
      const sent = clicks(made).filter((one) => one.method === "click");
      expect(sent).toHaveLength(2);
      expect(field(defined(sent[0]), "params").actionId).not.toBe(
        field(defined(sent[1]), "params").actionId,
      );
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("keeps the intent open when the helper answered something the host cannot read, so a replay is the same action", async () => {
    const made = await rig({ malformed: ["click"] });
    try {
      made.computer.setApproval({
        approval: "auto",
        proof: made.computer.status().proofCode,
      });
      expect(await made.session.run(clickSpec())).toMatchObject({
        kind: "refused",
        code: "helper_bad_reply",
      });
      expect(await made.session.run(clickSpec())).toMatchObject({
        kind: "refused",
        code: "helper_bad_reply",
      });
      const sent = clicks(made).filter((one) => one.method === "click");
      expect(sent).toHaveLength(2);
      // The helper journals an action as done before it answers, so that action may have landed:
      // the second call goes under the first id, for the helper's log to settle, not as a new one.
      expect(field(defined(sent[0]), "params").actionId).toBe(
        field(defined(sent[1]), "params").actionId,
      );
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("keeps the intent open while the helper has not answered, so a call again is the same action", async () => {
    const made = await rig({ hang: ["click"] });
    try {
      made.computer.setApproval({
        approval: "auto",
        proof: made.computer.status().proofCode,
      });
      expect(await made.session.run(clickSpec())).toMatchObject({
        kind: "refused",
        code: "helper_timeout",
      });
      // The bridge replays a call whose answer never came as a new one: it goes under the first
      // id, and the helper's log, which has the beginning and no end, refuses to repeat it.
      expect(await made.session.run(clickSpec())).toMatchObject({
        kind: "refused",
        code: "duplicate_action",
      });
      const sent = clicks(made).filter((one) => one.method === "click");
      expect(sent).toHaveLength(2);
      expect(field(defined(sent[0]), "params").actionId).toBe(
        field(defined(sent[1]), "params").actionId,
      );
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("closes the intent once the helper refused the action, so the next call is a new action", async () => {
    const made = await rig({
      errors: { click: { code: "ref_stale", message: "the element is gone" } },
    });
    try {
      made.computer.setApproval({
        approval: "auto",
        proof: made.computer.status().proofCode,
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await made.session.run(clickSpec())).toMatchObject({
          kind: "refused",
          code: "ref_stale",
        });
      }
      const sent = clicks(made).filter((one) => one.method === "click");
      // A refusal says the action did not go: nothing of it is left to replay.
      expect(field(defined(sent[0]), "params").actionId).not.toBe(
        field(defined(sent[1]), "params").actionId,
      );
    } finally {
      await cleaned([made.dataDir], made.computer.dispose());
      made.db.close();
    }
  });

  it("sends a replay with the same id: the action was begun and the host restarted before it was heard", async () => {
    const store = settingsStore();
    store.settings.set(COMPUTER_ENABLED_KEY, true);
    const dataDir = scratch();
    // The helper writes its action log and goes, as one that crashed mid-action would.
    vi.stubEnv(
      "YUKI_TEST_HELPER",
      JSON.stringify({ apps: [NOTES], crashOn: "click" }),
    );
    const before = new ComputerUse({
      dataDir,
      settings: store.settings,
      warn: () => undefined,
      changed: () => undefined,
      inbox: () => undefined,
      options: {
        platform: "darwin",
        helper: FAKE_HELPER,
        timings: QUICK,
        system: recordingSystem(),
      },
    });
    await before.connect();
    before.setApproval({ approval: "auto", proof: before.status().proofCode });
    const failed = await before
      .session(
        BINDING,
        () => "turn-1",
        () => "chat-1",
      )
      .run(clickSpec());
    expect(failed).toMatchObject({ kind: "refused", code: "helper_gone" });
    const sentId = field(firstClick({ dataDir }), "params").actionId;
    expect(sentId).toBeDefined();
    await cleaned([], before.dispose());

    // The host restarts on the same directory and settings, and the call comes back as a new
    // one. The helper is another process now, with the log the first one left.
    vi.stubEnv("YUKI_TEST_HELPER", JSON.stringify({ apps: [NOTES] }));
    const after = new ComputerUse({
      dataDir,
      settings: store.settings,
      warn: () => undefined,
      changed: () => undefined,
      inbox: () => undefined,
      options: {
        platform: "darwin",
        helper: FAKE_HELPER,
        timings: QUICK,
        system: recordingSystem(),
      },
    });
    try {
      expect(await after.connect()).toBe(true);
      after.setApproval({ approval: "auto", proof: after.status().proofCode });
      const replay = await after
        .session(
          BINDING,
          () => "turn-1",
          () => "chat-1",
        )
        .run(clickSpec());
      // The helper's log had the beginning and no end: it says so, and did not repeat.
      expect(replay).toMatchObject({
        kind: "refused",
        code: "duplicate_action",
      });
      expect(replay).toHaveProperty(
        "advice",
        expect.stringContaining("was not repeated"),
      );
      // Both helpers wrote the same log: the first attempt, and the replay under its id.
      const sent = clicks({ dataDir }).filter((one) => one.method === "click");
      expect(sent).toHaveLength(2);
      expect(field(defined(sent[1]), "params").actionId).toBe(sentId);
    } finally {
      await cleaned([dataDir], after.dispose());
      store.db.close();
    }
  });
});
