/**
 * The host's reading of what the helper sends (`src/computer/protocol.ts`), and its own copy of
 * the forbidden list and the dangerous chords (`src/computer/blocked.ts`). A reply is trusted
 * only when it is the shape the protocol writes down: everything else is "no reply". The list
 * and the keys are the helper's own, held to its Swift source so the two cannot drift apart.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  blockedBundle,
  blockedCombo,
  BLOCKED_BUNDLE_IDS,
  HELPER_BUNDLE_ID,
  MACHINE_KEYS,
  normalizeCombo,
  YUKI_BUNDLE_ID,
} from "../src/computer/blocked";
import {
  ACTION_METHODS,
  authLine,
  HelperFailureError,
  HELPER_MAX_LINE_BYTES,
  isActionMethod,
  methodTimeoutMs,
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
  requestLine,
  VERIFICATION_STATES,
} from "../src/computer/protocol";

const permissions = {
  accessibility: true,
  screenRecording: false,
  screenRecordingExpired: false,
};

const capabilities = {
  elements: true,
  screenshot: true,
  axActions: true,
  launch: true,
  treeDiff: true,
  syntheticInput: false,
  hotkey: false,
};

const handshake = {
  protocol: 1,
  version: "0.1.0",
  platform: "darwin",
  osVersion: "15.1",
  console: true,
  locked: false,
  capabilities,
  permissions,
};

const identity = {
  pid: 123,
  bundleId: "com.example.app",
  name: "Example",
  path: "/Applications/Example.app",
  signer: "ABCDE12345",
  windowId: 456,
  windowTitle: "A window",
  bounds: { x: 0, y: 0, width: 100, height: 80 },
};

const state = {
  pid: identity.pid,
  bundleId: identity.bundleId,
  windowId: identity.windowId,
  windowTitle: identity.windowTitle,
  window: { x: 0, y: 0, width: 100, height: 80 },
  axStatus: "populated",
  tree: '[e1] role=button "Save" frame=0,0,80,20 actions=press enabled=true focused=false',
  isDiff: false,
  elements: 1,
  changed: 1,
  removed: 0,
  unchanged: 0,
  coordinateSpace: "window",
  scale: 1,
  screenshot: { mime: "image/jpeg", width: 100, height: 80, data: "AAAA" },
};

/** The helper's list, as its source has it, for the host's copy to be held to. */
const SWIFT_LIST = fileURLToPath(
  new URL(
    "../../../native/computer-use/Sources/YukiComputerUseCore/BlockedTargets.swift",
    import.meta.url,
  ),
);

/** The strings between the quotes of a Swift set literal, by the line its body starts with. */
function swiftStrings(source: string, opening: string): string[] {
  const at = source.indexOf(opening);
  expect(at, opening).toBeGreaterThan(-1);
  const body = source.slice(at + opening.length);
  const end = body.indexOf("]");
  expect(end).toBeGreaterThan(-1);
  return [...body.slice(0, end).matchAll(/"([^"]*)"/gu)].map(
    (one) => one[1] ?? "",
  );
}

/** The value a `let` of the helper's source names, for the ids its list writes as names. */
function swiftLet(source: string, name: string): string {
  const match = new RegExp(`static let ${name} = "([^"]+)"`, "u").exec(source);
  expect(match, name).not.toBeNull();
  return match?.[1] ?? "";
}

describe("the helper's replies are read only in the protocol's shape", () => {
  it("reads the shapes the README writes", () => {
    expect(parseHandshake(handshake)).toEqual(handshake);
    expect(
      parseStatus({ console: true, locked: false, permissions, busyApps: 0 }),
    ).toEqual({
      console: true,
      locked: false,
      permissions,
      busyApps: 0,
    });
    expect(parseIdentity(identity)).toEqual(identity);
    expect(
      parseIdentity({
        ...identity,
        windowId: null,
        windowTitle: null,
        bounds: null,
      }),
    ).toMatchObject({
      windowId: null,
      windowTitle: null,
      bounds: null,
    });
    expect(parseLaunch({ ...identity, launched: false })).toEqual({
      ...identity,
      launched: false,
    });
    expect(parseState(state)).toEqual(state);
    expect(parseState({ ...state, screenshot: null })).toMatchObject({
      screenshot: null,
    });
    expect(
      parseApps({ apps: [{ ...identity, hidden: false, windows: [] }] }),
    ).toHaveLength(1);
    expect(parsePaused({ paused: true })).toBe(true);
    expect(
      parseActionResult({ ref: "e7", verification: { state: "verified" } }),
    ).toEqual({
      ref: "e7",
      verification: { state: "verified" },
    });
    for (const one of VERIFICATION_STATES) {
      expect(parseActionResult({ verification: { state: one } })).toEqual({
        verification: { state: one },
      });
    }
  });

  it("reads a key that is missing the same as one written null, as the protocol says", () => {
    // The helper leaves out what has no value: `path`, `signer`, a window's `title`, `menuPath`.
    const { path, signer, ...bare } = identity;
    expect(path).toBeDefined();
    expect(signer).toBeDefined();
    expect(parseIdentity(bare)).toEqual({ ...bare, path: null, signer: null });
    const { windowTitle, windowId, bounds, ...nowindow } = identity;
    expect([windowTitle, windowId, bounds]).toBeDefined();
    expect(parseIdentity(nowindow)).toEqual({
      ...nowindow,
      windowId: null,
      windowTitle: null,
      bounds: null,
    });
    expect(
      parseApps({
        apps: [
          {
            pid: 1,
            bundleId: "com.example.bare",
            name: "Bare",
            hidden: true,
            windows: [],
          },
        ],
      }),
    ).toEqual([
      {
        pid: 1,
        bundleId: "com.example.bare",
        name: "Bare",
        path: null,
        signer: null,
        hidden: true,
        windows: [],
      },
    ]);
    expect(
      parseApps({
        apps: [
          {
            ...identity,
            hidden: false,
            windows: [{ windowId: 7, minimized: false, otherSpace: false }],
          },
        ],
      })?.[0]?.windows,
    ).toEqual([
      {
        windowId: 7,
        title: null,
        minimized: false,
        otherSpace: false,
        bounds: null,
      },
    ]);
    // Still no reply when what is there is of the wrong kind.
    expect(parseIdentity({ ...bare, path: 7 })).toBeUndefined();
    expect(parseIdentity({ ...bare, signer: true })).toBeUndefined();
    expect(
      parseApps({
        apps: [{ ...identity, windows: [{ windowId: 7, title: 3 }] }],
      }),
    ).toBeUndefined();
  });

  it("reads an app with no bundle id as an empty one, which is then refused", () => {
    const { bundleId, ...unnamed } = identity;
    expect(bundleId).toBeDefined();
    for (const written of [
      { ...unnamed },
      { ...unnamed, bundleId: null },
      { ...unnamed, bundleId: "" },
    ]) {
      expect(parseIdentity(written)?.bundleId).toBe("");
      expect(blockedBundle(parseIdentity(written)?.bundleId)).toBe("unknown");
    }
    // A bundle id that is not a string is no bundle id the host can read.
    expect(parseIdentity({ ...unnamed, bundleId: 42 })).toBeUndefined();
    expect(
      parseApps({ apps: [{ ...unnamed, hidden: false, windows: [] }] })?.[0]
        ?.bundleId,
    ).toBe("");
    expect(parseState({ ...state, bundleId: undefined })?.bundleId).toBe("");
  });

  it("reads the scale as null when there is no screenshot, and the requestPermission result under its key", () => {
    expect(
      parseState({ ...state, scale: null, screenshot: null }),
    ).toMatchObject({
      scale: null,
      screenshot: null,
    });
    expect(
      parseState({ ...state, scale: undefined, screenshot: null })?.scale,
    ).toBeNull();
    // A scale that is not a number is no scale.
    expect(parseState({ ...state, scale: "1" })).toBeUndefined();
    expect(parseState({ ...state, scale: Number.NaN })).toBeUndefined();
    expect(parsePermissionResult({ permissions })).toEqual(permissions);
    // Not flat, as the handshake's is: the helper writes this one nested.
    expect(parsePermissionResult(permissions)).toBeUndefined();
    expect(parsePermissionResult(null)).toBeUndefined();
  });

  it("takes a missing field, a wrong type, or a bad entry as no reply", () => {
    const { version, ...withoutVersion } = handshake;
    expect(version).toBe("0.1.0");
    expect(parseHandshake(withoutVersion)).toBeUndefined();
    expect(parseHandshake({ ...handshake, protocol: "1" })).toBeUndefined();
    expect(
      parseHandshake({
        ...handshake,
        capabilities: { ...capabilities, elements: "yes" },
      }),
    ).toBeUndefined();
    expect(
      parseHandshake({ ...handshake, permissions: { accessibility: true } }),
    ).toBeUndefined();
    expect(
      parseStatus({ console: true, locked: false, permissions }),
    ).toBeUndefined();
    expect(parseIdentity({ ...identity, pid: "123" })).toBeUndefined();
    expect(parseIdentity({ ...identity, signer: 7 })).toBeUndefined();
    expect(
      parseState({
        ...state,
        screenshot: { mime: "text/html", width: 1, height: 1, data: "x" },
      }),
    ).toBeUndefined();
    expect(
      parseState({
        ...state,
        screenshot: { mime: "image/png", width: 1, height: 1, data: "" },
      }),
    ).toBeUndefined();
    // One bad entry makes the list no list: nothing is dropped silently.
    expect(parseApps({ apps: [identity, { pid: "x" }] })).toBeUndefined();
    expect(
      parseApps({ apps: [{ ...identity, windows: [{ windowId: 1 }] }] }),
    ).toBeUndefined();
    expect(parseApps({ apps: "none" })).toBeUndefined();
    expect(parseLaunch({ ...identity })).toBeUndefined();
    expect(
      parseActionResult({ verification: { state: "probably" } }),
    ).toBeUndefined();
    expect(parseActionResult({ verification: "verified" })).toBeUndefined();
    expect(parseActionResult([{ verification: "verified" }])).toBeUndefined();
  });

  it("reads a line of the stream for what it is", () => {
    expect(parseHelperLine('{"type":"ready","protocol":1}')).toEqual({
      type: "ready",
      protocol: 1,
    });
    expect(
      parseHelperLine(
        '{"type":"error","error":{"code":"unauthorized","message":"no"}}',
      ),
    ).toEqual({
      type: "unauthorized",
      message: "no",
    });
    expect(parseHelperLine('{"id":"a","ok":true,"result":{"x":1}}')).toEqual({
      type: "reply",
      id: "a",
      ok: true,
      result: { x: 1 },
    });
    const refused = parseHelperLine(
      '{"id":"b","ok":false,"error":{"code":"paused","message":"paused","hint":"wait"}}',
    );
    expect(refused).toEqual({
      type: "reply",
      id: "b",
      ok: false,
      error: { code: "paused", message: "paused", hint: "wait" },
    });
    expect(HelperFailureError).toBeTypeOf("function");
    const line = parseHelperLine(
      '{"type":"notification","method":"permissionsChanged","params":{"permissions":{"accessibility":true,"screenRecording":true,"screenRecordingExpired":false}}}',
    );
    if (line === undefined) {
      throw new Error("the notification did not parse");
    }
    const note: HelperLine = line;
    expect(permissionsChangedOf(note)).toEqual({
      ...permissions,
      screenRecording: true,
    });
    expect(
      permissionsChangedOf({ type: "ready", protocol: 1 }),
    ).toBeUndefined();
    for (const bad of [
      "not json",
      "[]",
      '{"type":"ready"}',
      '{"id":"","ok":true}',
      '{"type":"error","error":{"code":"other"}}',
      '{"id":"a","ok":"yes"}',
      '{"type":"notification"}',
    ]) {
      expect(parseHelperLine(bad), bad).toBeUndefined();
    }
  });

  it("writes the lines the helper expects", () => {
    expect(authLine("abc")).toBe('{"type":"auth","token":"abc"}\n');
    expect(requestLine("id1", "click", { ref: "e7" })).toBe(
      '{"id":"id1","method":"click","params":{"ref":"e7"}}\n',
    );
  });

  it("waits 30 seconds, 45 for a state, and never sends an action twice on its own", () => {
    expect(methodTimeoutMs("click")).toBe(30_000);
    expect(methodTimeoutMs("state")).toBe(45_000);
    expect(HELPER_MAX_LINE_BYTES).toBe(8 * 1024 * 1024);
    expect(ACTION_METHODS).toEqual([
      "launch",
      "click",
      "type",
      "set",
      "key",
      "scroll",
    ]);
    expect(isActionMethod("click")).toBe(true);
    expect(isActionMethod("state")).toBe(false);
    expect(isActionMethod("resolve")).toBe(false);
  });
});

/** Whether a chord as written is on the blocked list; a chord that is none is the test's error. */
function blocked(combo: string): boolean {
  const normalized = normalizeCombo(combo);
  if (normalized === undefined) {
    throw new Error(`${combo} is not a chord`);
  }
  return blockedCombo(normalized);
}

describe("the forbidden list and the dangerous chords", () => {
  it("names each part of the list, and refuses what it cannot name", () => {
    expect(blockedBundle("com.apple.systempreferences")).toBe(
      "system_settings",
    );
    expect(blockedBundle("com.apple.loginwindow")).toBe("lock_screen");
    expect(blockedBundle("com.apple.SecurityAgent")).toBe(
      "authorization_dialog",
    );
    expect(blockedBundle("com.apple.keychainaccess")).toBe("keychain");
    expect(blockedBundle("com.apple.Passwords")).toBe("password_manager");
    expect(blockedBundle("com.agilebits.onepassword-osx")).toBe(
      "password_manager",
    );
    expect(blockedBundle("com.bitwarden.desktop")).toBe("password_manager");
    expect(blockedBundle("com.apple.dock")).toBe("dock");
    expect(blockedBundle("com.apple.launchpad")).toBe("launchpad");
    expect(blockedBundle("com.apple.notificationcenterui")).toBe(
      "notification_center",
    );
    expect(blockedBundle("com.apple.controlcenter")).toBe("control_center");
    expect(blockedBundle("com.apple.Spotlight")).toBe("spotlight");
    expect(blockedBundle("com.apple.ScreenSaver.Engine")).toBe("screen_saver");
    expect(blockedBundle(HELPER_BUNDLE_ID)).toBe("helper");
    expect(blockedBundle("com.example.notes")).toBeNull();
    expect(blockedBundle(null)).toBe("unknown");
    expect(blockedBundle("")).toBe("unknown");
  });

  it("has Yuki itself on it, and matches without regard to case, as the helper does", () => {
    // The card that approves an app and the page that loosens the rules are drawn on Yuki's window.
    expect(YUKI_BUNDLE_ID).toBe("dev.yuki.client");
    expect(blockedBundle(YUKI_BUNDLE_ID)).toBe("yuki");
    expect(BLOCKED_BUNDLE_IDS).toContain(YUKI_BUNDLE_ID);
    expect(BLOCKED_BUNDLE_IDS).toContain("dev.yuki.computer-use");
    expect(BLOCKED_BUNDLE_IDS).toContain("com.apple.tccd");
    expect(BLOCKED_BUNDLE_IDS).toContain("com.apple.coreauthui");
    expect(BLOCKED_BUNDLE_IDS).toContain("com.apple.windowserver");
    expect(BLOCKED_BUNDLE_IDS).toContain("org.keepassxc.keepassxc");
    expect(BLOCKED_BUNDLE_IDS).toContain("com.1password.safari");
    // Every id is kept lowercased, and what comes is lowered before the lookup.
    expect(
      [...BLOCKED_BUNDLE_IDS].every((one) => one === one.toLowerCase()),
    ).toBe(true);
    for (const [given, why] of [
      ["Com.Apple.SystemPreferences", "system_settings"],
      ["com.apple.TCCd", "authorization_dialog"],
      ["org.KeePassXC.KeePassXC", "password_manager"],
      ["DEV.YUKI.CLIENT", "yuki"],
    ] as const) {
      expect(blockedBundle(given)).toBe(why);
    }
    expect(MACHINE_KEYS.size).toBe(11);
  });

  it("is the helper's own list, id for id, read from the helper's source", () => {
    const source = readFileSync(SWIFT_LIST, "utf8");
    const literal = swiftStrings(source, "bundleIds: Set<String> = [");
    expect(literal).toContain("com.apple.systempreferences");
    // The two the literal writes as names stand for their values.
    const theirs = [
      ...literal,
      swiftLet(source, "yukiBundleId"),
      swiftLet(source, "helperBundleId"),
    ].map((one) => one.toLowerCase());
    expect(new Set(theirs).size).toBe(theirs.length);
    // Neither list has an id the other lacks.
    expect([...BLOCKED_BUNDLE_IDS].toSorted()).toEqual(theirs.toSorted());
    expect(theirs).toContain(YUKI_BUNDLE_ID);
    expect(theirs).toContain(HELPER_BUNDLE_ID);
  });

  it("has the same machine keys as the helper, read from its source", () => {
    const theirs = swiftStrings(
      readFileSync(SWIFT_LIST, "utf8"),
      "machineKeys: Set<String> = [",
    ).map((one) => one.toLowerCase());
    expect([...MACHINE_KEYS].toSorted()).toEqual(theirs.toSorted());
  });

  it("reads a chord in the helper's notation, or says it is none", () => {
    expect(normalizeCombo("cmd+s")).toEqual({ modifiers: ["cmd"], key: "s" });
    expect(normalizeCombo("Ctrl+Shift+T")).toEqual({
      modifiers: ["ctrl", "shift"],
      key: "t",
    });
    expect(normalizeCombo("option+F4")).toEqual({
      modifiers: ["opt"],
      key: "f4",
    });
    expect(normalizeCombo("Command+Escape")).toEqual({
      modifiers: ["cmd"],
      key: "escape",
    });
    expect(normalizeCombo("cmd+esc")).toEqual({
      modifiers: ["cmd"],
      key: "escape",
    });
    expect(normalizeCombo("cmd+cmd+q")).toEqual({
      modifiers: ["cmd"],
      key: "q",
    });
    // The helper's own parser reads `function` as `fn`, and so does this one.
    expect(normalizeCombo("cmd+function+s")).toEqual({
      modifiers: ["cmd", "fn"],
      key: "s",
    });
    expect(normalizeCombo("cmd")).toBeUndefined();
    expect(normalizeCombo("cmd+ctrl")).toBeUndefined();
    expect(normalizeCombo("")).toBeUndefined();
    expect(normalizeCombo("cmd+s+t")).toBeUndefined();
  });

  it("blocks quit, log out, lock, force quit and the machine's keys, and nothing else", () => {
    for (const chord of [
      "cmd+q",
      "cmd+shift+q",
      "cmd+opt+shift+q",
      "ctrl+cmd+q",
      "cmd+opt+esc",
      "Command+Option+Escape",
      "ctrl+cmd+power",
      "ctrl+opt+cmd+eject",
      "ctrl+shift+power",
      "power",
      "eject",
    ]) {
      expect(blocked(chord), chord).toBe(true);
    }
    for (const chord of [
      "cmd+s",
      "ctrl+shift+t",
      "cmd+shift+4",
      "cmd+tab",
      "escape",
      "cmd+w",
      "cmd+opt+t",
      "fn+up",
      "ctrl+a",
      "cmd+shift+esc",
    ]) {
      expect(blocked(chord), chord).toBe(false);
    }
  });
});
