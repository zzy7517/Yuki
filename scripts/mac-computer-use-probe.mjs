#!/usr/bin/env node
/**
 * The Computer Use helper used on a real app.
 *
 * `smoke` proves the app layer starts and speaks. This goes on to what it is for. TextEdit is
 * opened on a document in the background, and the helper, started the way the host starts it
 * (`open -g -n -a`), is asked to list it, read its window with a screenshot, write its document
 * and read that back, press one of its menu items, and where the window has them, press a
 * toolbar button and, after writing more than a page, turn one. Each step says what it got. The screenshots, the control
 * trees and a report are written to `--out`, so a run can be looked at from anywhere.
 *
 * It is the only place the helper meets a real app's accessibility tree, and it runs only on
 * macOS with the two permissions. What it cannot prove is how those are asked for: a machine
 * that has them granted already never sees the prompts.
 *
 * Started the way the host starts it, the helper stands on its own before the system's
 * permissions, and on a build machine nobody has granted them to it: it comes up without
 * accessibility. That is not gone around quietly. The report says so, the helper is asked what
 * it answers without the permission (that every way of reading is refused, and said why), it is
 * stopped, and the steps run on a helper started directly, which has what the process that
 * started it has.
 *
 * TextEdit is used because every Mac has it and it keeps a document in a text view. When it was
 * not running before the probe, it is killed at the end: the document it was given has changes
 * that are not saved on purpose. When it was running, its windows are left alone and the probe's
 * document stays open among them.
 *
 * It is its own entry point, and imports from scripts/mac-computer-use.mjs, not the other way
 * round: a module that is still waiting on a top-level await cannot settle an import of a module
 * that imports it back, and the probe hung that way with nothing to show (exit code 13).
 *
 *   node scripts/mac-computer-use-probe.mjs --app "<bundle>" --out <dir>
 */
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import {
  COMPUTER_USE_BUNDLE_ID,
  awaitHelperSocket,
  computerUseBinary,
  connectHelper,
  helperArgs,
  newHelperRun,
  within,
} from "./mac-computer-use.mjs";

/** The app the probe works in: every Mac has it, and it is not on the forbidden list. */
export const PROBE_APP = "com.apple.TextEdit";
const CLIENT = "probe";
/** What the document says when it is opened. */
export const DOCUMENT_BEFORE = "Yuki computer use probe.\n";
/** What `type` writes into it: short, so the tree shows all of it. */
export const DOCUMENT_TYPED = "Written by the Yuki Computer Use helper.";
/** How many lines are written before a page is turned: more than the window shows. */
export const DOCUMENT_LINES = 60;
/** What is written for that. A line says which it is, so that one page does not look like
 * the next. */
export const DOCUMENT_FILLED = Array.from(
  { length: DOCUMENT_LINES },
  (_, at) =>
    `Line ${at + 1} of ${DOCUMENT_LINES}, by the Yuki Computer Use helper.`,
).join("\n");
/** Format › Make Rich Text in TextEdit, on a document that is plain text. */
export const PROBE_COMBO = "cmd+shift+t";
/** Running wherever there is a desktop, and not on the forbidden list: named when the probe asks
 * a helper that cannot read. */
const FINDER = "com.apple.finder";
/** A toolbar button of a rich text document, by the names a few languages give it. */
const PRESSABLE = ["bold", "italic", "gras", "italique", "kursiv"];

/** The parameters of each request the probe sends, in the order the host writes their keys. */
export const requests = {
  apps: ({ clientId = CLIENT } = {}) => ({ clientId }),
  resolve: ({ clientId = CLIENT, bundleId = PROBE_APP } = {}) => ({
    clientId,
    target: { bundleId },
  }),
  state: ({ clientId = CLIENT, pid, full = true } = {}) => ({
    clientId,
    target: { pid },
    full,
  }),
  type: ({
    clientId = CLIENT,
    actionId,
    expect,
    ref,
    text,
    replace = true,
  } = {}) => ({ clientId, actionId, expect, ref, text, replace }),
  key: ({ clientId = CLIENT, actionId, expect, combo } = {}) => ({
    clientId,
    actionId,
    expect,
    combo,
  }),
  click: ({
    clientId = CLIENT,
    actionId,
    expect,
    ref,
    button = "left",
  } = {}) => ({ clientId, actionId, expect, ref, button }),
  scroll: ({
    clientId = CLIENT,
    actionId,
    expect,
    ref,
    direction = "down",
    pages = 1,
  } = {}) => ({ clientId, actionId, expect, ref, direction, pages }),
};

/** Splits a line of the tree at the spaces outside its quoted strings. */
function tokens(line) {
  const out = [];
  let current = "";
  let quoted = false;
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at];
    if (char === "\\" && at + 1 < line.length) {
      current += char + line[at + 1];
      at += 1;
    } else if (char === '"') {
      // Kept, so that a quoted text is told from a bare word.
      quoted = !quoted;
      current += char;
    } else if (char === " " && !quoted) {
      if (current !== "") {
        out.push(current);
        current = "";
      }
    } else {
      current += char;
    }
  }
  if (current !== "") {
    out.push(current);
  }
  return out;
}

const ESCAPES = { n: "\n", r: "\r", t: "\t" };

function unquote(text) {
  return text
    .slice(1, -1)
    .replaceAll(/\\(.)/gu, (_match, char) => ESCAPES[char] ?? char);
}

/**
 * The controls of a `state` reply's `tree`, one per line, in the shape the helper writes them:
 *
 *   [e7] AXButton=AXRoundedButton "Save" value="v" frame=12,34,56,78 actions=AXPress enabled=true focused=false
 *
 * A diff puts `~ ` in front of the lines that changed and lists the numbers that disappeared as
 * `- e12`: the first are controls, the second are not.
 */
export function parseTree(tree) {
  const out = [];
  for (const raw of String(tree ?? "").split("\n")) {
    const line = raw.startsWith("~ ") ? raw.slice(2) : raw;
    const match = /^\[(e\d+)\]/u.exec(line);
    if (match === null) {
      continue;
    }
    const element = {
      ref: match[1],
      role: "",
      subrole: null,
      title: null,
      value: null,
      description: null,
      frame: null,
      actions: [],
      enabled: true,
      focused: false,
      selected: null,
    };
    for (const token of tokens(line).slice(1)) {
      if (token.startsWith('"')) {
        element.title = unquote(token);
      } else if (token.startsWith("value=")) {
        element.value = unquote(token.slice(6));
      } else if (token.startsWith("desc=")) {
        element.description = unquote(token.slice(5));
      } else if (token.startsWith("frame=")) {
        element.frame = token.slice(6).split(",").map(Number);
      } else if (token.startsWith("actions=")) {
        element.actions = token.slice(8).split(",").filter(Boolean);
      } else if (token.startsWith("enabled=")) {
        element.enabled = token.slice(8) === "true";
      } else if (token.startsWith("focused=")) {
        element.focused = token.slice(8) === "true";
      } else if (token.startsWith("selected=")) {
        element.selected = token.slice(9) === "true";
      } else if (token.startsWith("subrole=")) {
        element.subrole = token.slice(8);
      } else {
        // `AXWindow=AXStandardWindow`, or a bare `AXCheckBox`.
        const [role, subrole] = token.replace(/^role=/u, "").split("=");
        element.role = role;
        element.subrole = subrole ?? null;
      }
    }
    out.push(element);
  }
  return out;
}

/** The text views of a tree, with what each holds. */
const textViews = (tree) =>
  parseTree(tree)
    .filter((one) => one.role === "AXTextArea")
    .map((one) => `${one.ref}: ${JSON.stringify(one.value)}`);

/** The text view whose value `holds` accepts, or nothing. */
function textViewHolding(tree, holds) {
  return (
    parseTree(tree).find(
      (one) =>
        one.role === "AXTextArea" && one.value !== null && holds(one.value),
    ) ?? null
  );
}

/** A toolbar button by what it is called, among the roles a pressable control has. */
export function pressableNamed(tree, names) {
  const wanted = new Set(names);
  return (
    parseTree(tree).find(
      (one) =>
        ["AXButton", "AXCheckBox", "AXRadioButton", "AXToggleButton"].includes(
          one.role,
        ) &&
        one.enabled &&
        one.actions.includes("AXPress") &&
        wanted.has(String(one.title ?? one.description ?? "").toLowerCase()),
    ) ?? null
  );
}

/** The first control that can be scrolled by the page this way (`AXScrollDownByPage` unless
 * another action is named). */
export function scrollable(tree, action = "AXScrollDownByPage") {
  return (
    parseTree(tree).find(
      (one) => one.enabled && one.actions.includes(action),
    ) ?? null
  );
}

/** The button of a scroll bar that turns a page this way, as AppKit names it. */
const PAGE_BUTTON = { down: "AXIncrementPage", up: "AXDecrementPage" };

/** The scroll bar's button that turns a page this way, when it can be pressed. */
export function pageButton(tree, direction) {
  return (
    parseTree(tree).find(
      (one) =>
        one.enabled &&
        one.subrole === PAGE_BUTTON[direction] &&
        one.actions.includes("AXPress"),
    ) ?? null
  );
}

/** Whether anything in the tree can turn a page: a scroll area with the page action, or a
 * scroll bar's button for it. */
const canTurnAPage = (tree) =>
  scrollable(tree) !== null ||
  pageButton(tree, "down") !== null ||
  pageButton(tree, "up") !== null;

/** The window of an app the helper can read: on this desktop and not minimized. */
export function usableWindow(app) {
  return (
    (app.windows ?? []).find(
      (one) => one.minimized !== true && one.otherSpace !== true,
    ) ?? null
  );
}

/**
 * Whether a screenshot can be looked at, and its bytes. Nothing back is a Mac without Screen
 * Recording, which the probe cannot work without.
 */
export function checkScreenshot(screenshot) {
  if (screenshot === null || screenshot === undefined) {
    throw new Error(
      "no screenshot came back: no Screen Recording permission, or the capture gave up",
    );
  }
  const buffer = Buffer.from(String(screenshot.data ?? ""), "base64");
  const { mime, width, height } = screenshot;
  if (
    !String(mime ?? "").startsWith("image/") ||
    buffer.length < 2048 ||
    (width ?? 0) < 200 ||
    (height ?? 0) < 150
  ) {
    throw new Error(
      `the screenshot is not a picture of a window: ${JSON.stringify({ mime, width, height, bytes: buffer.length })}`,
    );
  }
  return { mime, width, height, bytes: buffer.length, buffer };
}

const excerpt = (tree) => JSON.stringify(String(tree ?? "").slice(0, 1500));
const describeWindow = (one) =>
  `${String(one.windowId ?? "?")} ${JSON.stringify(one.title ?? null)}${
    one.minimized === true ? ", minimized" : ""
  }${one.otherSpace === true ? ", on another desktop" : ""}`;

/** The apps as the helper listed them, each window of them when there are any. */
const describeApps = (apps) =>
  apps
    .map((one) => {
      const windows = one.windows ?? [];
      const listed =
        windows.length === 0
          ? ""
          : `: ${windows.map((window) => describeWindow(window)).join("; ")}`;
      return `${one.bundleId || "(no bundle id)"} (${windows.length} windows${listed})`;
    })
    .join(", ");

async function waitFor(read, { timeoutMs, pause }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await read();
    if (found !== undefined && found !== null) {
      return found;
    }
    if (Date.now() >= deadline) {
      return null;
    }
    await pause(500);
  }
}

/**
 * The steps of the probe, against an `ask` that talks to a helper. What only a Mac can do is
 * passed in: opening the document, and writing down what was seen. Each step says what it got.
 * The first four are each needed by all that follow, so one that fails there stops the rest.
 * What comes after a read has been taken (the write, the chord, the button, the page) is tried
 * whatever the others did: one run on a Mac then says all it can.
 */
export async function runProbe({
  ask,
  openDocument,
  save = () => {},
  saveText = () => {},
  pause = sleep,
  timeoutMs = 30_000,
}) {
  const steps = [];
  let haltedBy = null;
  /** `step(name, body)`, or `step(name, { halts: false }, body)` for one others can go on after. */
  const step = async (name, first, second) => {
    const [options, body] =
      second === undefined ? [{}, first] : [first, second];
    const { halts = true } = options;
    if (haltedBy !== null) {
      steps.push({
        name,
        status: "skipped",
        reason: `"${haltedBy}" failed before it`,
      });
      return null;
    }
    try {
      const detail = await body();
      if (detail?.skipped !== undefined) {
        steps.push({ name, status: "skipped", reason: detail.skipped });
        return null;
      }
      steps.push({
        name,
        status: "passed",
        ...(detail === undefined ? {} : { detail }),
      });
      return detail;
    } catch (error) {
      steps.push({
        name,
        status: "failed",
        error: error.message,
        ...(error.code === undefined ? {} : { code: error.code }),
      });
      if (halts) {
        haltedBy = name;
      }
      return null;
    }
  };
  const state = (target) => ask("state", requests.state({ pid: target.pid }));
  /** Reads the window again, keeps what it looks like and what it holds. */
  const look = async (name, target) => {
    const reply = await state(target);
    saveText(`${name}.txt`, reply.tree);
    const picture = checkScreenshot(reply.screenshot);
    save(name, picture);
    return { reply, picture };
  };
  const holdsDocument = (value) => value.includes(DOCUMENT_BEFORE.trim());

  let app = null;
  let target = null;
  let expect = null;
  let first = null;
  let after = null;

  await step("TextEdit opens the document in the background", async () => {
    const { apps } = await ask("apps", requests.apps());
    if (apps.some((one) => one.bundleId === COMPUTER_USE_BUNDLE_ID)) {
      throw new Error("the helper lists itself among the apps");
    }
    const wasRunning = apps.some((one) => one.bundleId === PROBE_APP);
    await openDocument(wasRunning);
    return { wasRunning };
  });

  await step("apps lists it with a window that can be read", async () => {
    const findListed = async () => {
      const listed = await ask("apps", requests.apps());
      return listed.apps.find(
        (one) => one.bundleId === PROBE_APP && usableWindow(one) !== null,
      );
    };
    app = await waitFor(findListed, { timeoutMs, pause });
    if (app === null) {
      const { apps } = await ask("apps", requests.apps());
      // Kept so that what the probe started is still ended, window or not.
      app = apps.find((one) => one.bundleId === PROBE_APP);
      throw new Error(
        `no window of ${PROBE_APP} on this desktop within ${timeoutMs / 1000} s; apps: ${describeApps(apps)}`,
      );
    }
    return {
      pid: app.pid,
      windows: app.windows.length,
      title: usableWindow(app).title ?? null,
    };
  });

  await step("resolve names it", async () => {
    const identity = await ask("resolve", requests.resolve());
    if (
      identity.bundleId !== PROBE_APP ||
      !Number.isInteger(identity.pid) ||
      identity.windowId === null
    ) {
      throw new Error(
        `not what resolve should answer: ${JSON.stringify(identity)}`,
      );
    }
    target = { pid: identity.pid };
    expect = {
      pid: identity.pid,
      bundleId: identity.bundleId,
      windowId: identity.windowId,
    };
    return {
      pid: identity.pid,
      windowId: identity.windowId,
      window: identity.bounds,
    };
  });

  await step("state reads its window and takes a screenshot", async () => {
    const seen = await look("1-opened", target);
    first = seen.reply;
    if (first.axStatus !== "populated" && first.axStatus !== "woke_up") {
      throw new Error(
        `the tree is ${first.axStatus}; its first lines: ${excerpt(first.tree)}`,
      );
    }
    const document = textViewHolding(first.tree, holdsDocument);
    if (document === null) {
      throw new Error(
        `no text view holds the document; text views: ${textViews(first.tree).join(" | ") || "none"}; first lines: ${excerpt(first.tree)}`,
      );
    }
    return {
      axStatus: first.axStatus,
      controls: first.elements,
      picture: `${seen.picture.width}x${seen.picture.height}`,
      document: document.ref,
    };
  });

  let written = false;
  await step("type writes its document", { halts: false }, async () => {
    const document = textViewHolding(first.tree, holdsDocument);
    const result = await ask(
      "type",
      requests.type({
        actionId: "probe-1-type",
        expect,
        ref: document.ref,
        text: DOCUMENT_TYPED,
      }),
    );
    if (result.typed !== [...DOCUMENT_TYPED].length) {
      throw new Error(
        `it counted ${result.typed} characters, not ${[...DOCUMENT_TYPED].length}`,
      );
    }
    if (result.verification?.state !== "landed") {
      throw new Error(`the write did not land: ${JSON.stringify(result)}`);
    }
    written = true;
    return result;
  });

  await step(
    "state reads the written text back",
    { halts: false },
    async () => {
      if (!written) {
        return { skipped: '"type writes its document" did not pass before it' };
      }
      const seen = await look("2-typed", target);
      const document = textViewHolding(
        seen.reply.tree,
        (value) => value === DOCUMENT_TYPED,
      );
      if (document === null) {
        throw new Error(
          `the document does not read back as what was written; text views: ${textViews(seen.reply.tree).join(" | ") || "none"}`,
        );
      }
      return { control: document.ref, controls: seen.reply.elements };
    },
  );

  await step(
    `key presses the menu item for ${PROBE_COMBO}`,
    { halts: false },
    async () => {
      const result = await ask(
        "key",
        requests.key({ actionId: "probe-2-key", expect, combo: PROBE_COMBO }),
      );
      const seen = await look("3-after-key", target);
      after = seen.reply;
      if (result.delivery !== "menu_ax_press") {
        throw new Error(
          `the chord was ${result.delivery}: the app has no enabled menu item for it`,
        );
      }
      return {
        menuPath: result.menuPath,
        controlsBefore: first.elements,
        controlsAfter: after.elements,
      };
    },
  );

  await step("click presses a toolbar button", { halts: false }, async () => {
    if (after === null) {
      const seen = await look("3-after-key", target);
      after = seen.reply;
    }
    const button = pressableNamed(after.tree, PRESSABLE);
    if (button === null) {
      return { skipped: "the window has no Bold or Italic button to press" };
    }
    const result = await ask(
      "click",
      requests.click({ actionId: "probe-3-click", expect, ref: button.ref }),
    );
    const seen = await look("4-after-click", target);
    after = seen.reply;
    if (result.delivery !== "ax" || result.action !== "press") {
      throw new Error(
        `not what click should answer: ${JSON.stringify(result)}`,
      );
    }
    return {
      control: button.ref,
      title: button.title,
      verification: result.verification,
    };
  });

  await step("a page is turned", { halts: false }, async () => {
    if (after === null) {
      return { skipped: "the window could not be read before it" };
    }
    if (!canTurnAPage(after.tree)) {
      return { skipped: "nothing in the window turns a page" };
    }
    // More lines than the window shows: a document of a few lines has no page to turn.
    const document = textViewHolding(after.tree, (value) =>
      value.includes(DOCUMENT_TYPED),
    );
    if (document === null) {
      return { skipped: "no text view holds what was written" };
    }
    await ask(
      "type",
      requests.type({
        actionId: "probe-4-fill",
        expect,
        ref: document.ref,
        text: DOCUMENT_FILLED,
      }),
    );
    const filled = await look("5-filled", target);
    if (!canTurnAPage(filled.reply.tree)) {
      return { skipped: "nothing in the window turns a page" };
    }
    // Two ways, each down first: an app answers `action_unsupported` for a page it is at the
    // end of. TextEdit goes further and answers it for the page action its scroll area lists,
    // while the buttons of its scroll bar do turn a page, as any pressable control does.
    const ways = [
      {
        by: "the scroll area's page action",
        control: () => scrollable(filled.reply.tree),
        send: (direction, ref) => [
          "scroll",
          requests.scroll({
            actionId: `probe-4-scroll-${direction}`,
            expect,
            ref,
            direction,
          }),
        ],
      },
      {
        by: "the scroll bar's page button",
        control: (direction) => pageButton(filled.reply.tree, direction),
        send: (direction, ref) => [
          "click",
          requests.click({
            actionId: `probe-4-page-${direction}`,
            expect,
            ref,
          }),
        ],
      },
    ];
    const refused = [];
    let turned = null;
    for (const way of ways) {
      for (const direction of ["down", "up"]) {
        const control = way.control(direction);
        if (control === null) {
          continue;
        }
        const [method, params] = way.send(direction, control.ref);
        let result = null;
        try {
          result = await ask(method, params);
        } catch (error) {
          if (error.code !== "action_unsupported") {
            throw error;
          }
          refused.push(error.message);
          continue;
        }
        if (result.delivery !== "ax") {
          throw new Error(
            `not what ${method} should answer: ${JSON.stringify(result)}`,
          );
        }
        turned = {
          by: way.by,
          control: control.ref,
          direction,
          action: result.action,
          verification: result.verification,
        };
        break;
      }
      if (turned !== null) {
        break;
      }
    }
    if (turned === null) {
      return {
        skipped: `nothing turned a page: ${refused.join(" | ") || "no control for it"}`,
      };
    }
    const seen = await look("6-after-scroll", target);
    if (seen.picture.buffer.equals(filled.picture.buffer)) {
      throw new Error("the page did not turn: the window looks the same");
    }
    return {
      ...turned,
      ...(refused.length === 0 ? {} : { beforeThat: refused }),
    };
  });

  return {
    app: PROBE_APP,
    steps,
    wasRunning: steps[0]?.detail?.wasRunning,
    pid: app?.pid,
    ok: steps.every((one) => one.status !== "failed"),
  };
}

/** The processes started with this socket path in their arguments: the helper of one run. */
function helperPids(socketPath) {
  const table = execFileSync("/bin/ps", ["-axo", "pid=,command="], {
    encoding: "utf8",
  });
  return table
    .split("\n")
    .filter((line) => line.includes(socketPath))
    .map((line) => Math.trunc(Number(line.trim().split(/\s+/u)[0])));
}

/**
 * Waits for a helper that was told to shut down to be gone, then signals what is left. Says
 * whether it left on its own, and whether it is gone in the end.
 */
async function waitHelperOut(
  socketPath,
  { pidsOf, stop, pause, timeoutMs = 8000 },
) {
  const deadline = Date.now() + timeoutMs;
  while (pidsOf(socketPath).length > 0 && Date.now() < deadline) {
    await pause(200);
  }
  const onItsOwn = pidsOf(socketPath).length === 0;
  if (!onItsOwn) {
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      for (const pid of pidsOf(socketPath)) {
        try {
          stop(pid, signal);
        } catch {
          // Gone between the look and the signal.
        }
      }
      await pause(3000);
    }
  }
  return { onItsOwn, gone: pidsOf(socketPath).length === 0 };
}

const pick = ({ version, osVersion, console, locked, permissions }) => ({
  version,
  osVersion,
  console,
  locked,
  permissions,
});

/** A table cell of the summary: a bar in what a step got would end the cell. */
const cell = (text) => String(text).replaceAll("|", String.raw`\|`);

/** A few lines for the run's summary page: what was started, and how each step went. */
export function summary(report) {
  return [
    `### Computer Use helper on ${report.app}: ${report.ok ? "passed" : "FAILED"}`,
    "",
    `- Started with: ${report.launchedWith ?? "nothing"}`,
    ...(report.startedTheHostsWay === undefined
      ? []
      : [
          "- ⚠ Started the host's way, the helper came up without accessibility on this machine: nobody has granted it here. It was stopped, and the steps ran on a helper started directly, which has what the process that started it has.",
        ]),
    `- Helper ${report.helper?.version ?? "?"} on macOS ${report.helper?.osVersion ?? "?"}; accessibility ${String(report.helper?.permissions?.accessibility)}, screen recording ${String(report.helper?.permissions?.screenRecording)}`,
    "",
    "| Step | Result | What it got |",
    "| --- | --- | --- |",
    ...report.steps.map(
      (one) =>
        `| ${cell(one.name)} | ${one.status} | ${cell(one.error ?? one.reason ?? JSON.stringify(one.detail ?? {}))} |`,
    ),
    "",
    "Screenshots and control trees are in this job's `computer-use-probe` artifact.",
    "",
  ].join("\n");
}

/** What only a Mac has, so that the rest of the probe can be run somewhere else. */
const ON_A_MAC = {
  open: (bundle, args) =>
    execFileSync(
      "/usr/bin/open",
      ["-g", "-n", "-a", bundle, "--args", ...args],
      { stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 },
    ),
  openDocument: (document) =>
    execFileSync("/usr/bin/open", ["-g", "-b", PROBE_APP, document], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 20_000,
    }),
  pidsOf: helperPids,
  stop: (pid, signal) => process.kill(pid, signal),
};

/** The step about how the helper was started, which is how the host starts it. */
export const STARTED = "the host's way of starting it (open -g -n -a)";

/** The step about a helper that came up the host's way without accessibility. */
export const WITHOUT_ACCESSIBILITY =
  "without accessibility, every way of reading is refused and said";

/**
 * Asks a helper without accessibility to read, three ways, and wants each refused with
 * `permission_missing`. With only the windows the window server lists none can be read, and a
 * list where no app has a window, or an app with no window, reads as a Mac with nothing open.
 */
export async function readingsRefused(ask) {
  const refused = [];
  for (const [method, params] of [
    ["apps", () => requests.apps()],
    ["resolve", () => requests.resolve({ bundleId: FINDER })],
    ["state", () => ({ clientId: CLIENT, target: { bundleId: FINDER } })],
  ]) {
    let refusal = null;
    try {
      await ask(method, params());
    } catch (error) {
      refusal = error;
    }
    if (refusal === null) {
      throw new Error(
        `${method} answered: it has no accessibility to read with`,
      );
    }
    if (refusal.code !== "permission_missing") {
      throw refusal;
    }
    refused.push(method);
  }
  return { refused };
}

/**
 * The probe against a built helper. `system` replaces what only a Mac has. `lingerMs` is how
 * long a helper that was told to shut down is given before it is signalled.
 */
export async function probeComputerUseHelper(
  app,
  {
    out,
    platform = process.platform,
    timeoutMs = 30_000,
    lingerMs = 8000,
    pause = sleep,
    summaryFile = process.env.GITHUB_STEP_SUMMARY,
    system = {},
  } = {},
) {
  if (platform !== "darwin") {
    throw new Error("The Computer Use helper only runs on a Mac");
  }
  if (out === undefined) {
    throw new Error("Where to write what the probe sees: --out <dir>");
  }
  // Said before anything is opened: TextEdit stays as it was, and nothing is waited for.
  if (!existsSync(app)) {
    throw new Error(`No app at ${app}: build it first`);
  }
  const { open, openDocument, pidsOf, stop } = { ...ON_A_MAC, ...system };
  mkdirSync(out, { recursive: true });
  const run = newHelperRun();
  const args = helperArgs(run, { idleSeconds: 120 });
  const report = {
    app: PROBE_APP,
    startedAt: new Date().toISOString(),
    launchedWith: null,
    helper: null,
    steps: [],
  };
  const saved = [];
  const save = (name, picture) => {
    const file = `${name}.${picture.mime === "image/png" ? "png" : "jpg"}`;
    writeFileSync(join(out, file), picture.buffer);
    saved.push(file);
    return file;
  };
  const saveText = (name, text) => writeFileSync(join(out, name), `${text}\n`);
  const failed = (name, error) =>
    report.steps.push({
      name,
      status: "failed",
      error: error.message,
      ...(error.code === undefined ? {} : { code: error.code }),
    });
  try {
    // The way the host starts it. A machine where `open` cannot do it still gets the rest of
    // the probe, by the executable directly, and the report says which of the two it was.
    const started = { child: null, exited: null, notStarted: null, stderr: "" };
    /** Starts the executable as this process's own child, and waits for its socket. */
    const startDirectly = async () => {
      const child = spawn(computerUseBinary(app), args, {
        stdio: ["ignore", "ignore", "pipe"],
      });
      started.child = child;
      child.stderr.on("data", (chunk) => {
        started.stderr += chunk.toString("utf8");
      });
      child.on("error", (error) => {
        started.notStarted = `could not be started (${error.message})`;
      });
      started.exited = new Promise((_resolve) => {
        child.once("exit", _resolve);
      });
      try {
        await awaitHelperSocket(run.socketPath, {
          timeoutMs: 20_000,
          ended: () =>
            started.notStarted ??
            (child.exitCode === null
              ? null
              : `ended with code ${String(child.exitCode)}`),
        });
      } catch (error) {
        throw new Error(
          `${error.message}${started.stderr ? `\nhelper stderr:\n${started.stderr}` : ""}`,
          { cause: error },
        );
      }
      report.launchedWith = "the executable directly";
    };
    /** How the helper of the moment left after `shutdown`, in a word for the report. */
    const howItLeft = async () => {
      if (started.child !== null) {
        const code = await within(
          started.exited,
          10_000,
          "The Computer Use helper did not exit on shutdown",
        );
        return `exit code ${String(code)}`;
      }
      const left = await waitHelperOut(run.socketPath, {
        pidsOf,
        stop,
        pause,
        timeoutMs: lingerMs,
      });
      if (left.onItsOwn) {
        return "exited on shutdown";
      }
      return left.gone
        ? "did not leave on shutdown, so it was signalled"
        : "is still running";
    };
    try {
      open(app, args);
      await awaitHelperSocket(run.socketPath, {
        timeoutMs: 20_000,
        ended: () => null,
      });
      report.launchedWith = "open";
      report.steps.push({ name: STARTED, status: "passed", detail: {} });
    } catch (error) {
      failed(STARTED, error);
    }
    if (report.launchedWith === null) {
      await startDirectly();
    }
    let connection = await connectHelper(run.socketPath, run.token, {
      timeoutMs: 60_000,
    });
    report.helper = pick(connection.handshake);
    if (
      report.launchedWith === "open" &&
      connection.handshake.permissions?.accessibility !== true
    ) {
      // Started the host's way on a machine where nobody has granted it accessibility: nothing
      // can be read, and nothing here can change that. Said, then gone on with.
      report.startedTheHostsWay = {
        permissions: connection.handshake.permissions ?? null,
      };
      try {
        report.steps.push({
          name: WITHOUT_ACCESSIBILITY,
          status: "passed",
          detail: await readingsRefused(connection.ask),
        });
      } catch (error) {
        failed(WITHOUT_ACCESSIBILITY, error);
      }
      await connection.ask("shutdown");
      connection.end();
      report.startedTheHostsWay.shutdown = await howItLeft();
      if (report.startedTheHostsWay.shutdown !== "exited on shutdown") {
        failed(
          "the one started the host's way stops when it is told to",
          new Error(report.startedTheHostsWay.shutdown),
        );
      }
      await startDirectly();
      connection = await connectHelper(run.socketPath, run.token, {
        timeoutMs: 60_000,
      });
      report.helper = pick(connection.handshake);
    }
    const probed = await runProbe({
      ask: connection.ask,
      openDocument: async (wasRunning) => {
        const document = join(run.dir, "probe.txt");
        writeFileSync(document, DOCUMENT_BEFORE);
        await openDocument(document, { wasRunning });
      },
      save,
      saveText,
      pause,
      timeoutMs,
    });
    report.steps.push(...probed.steps);
    report.wasRunning = probed.wasRunning;
    report.pid = probed.pid;
    await connection.ask("shutdown");
    connection.end();
    report.shutdown = await howItLeft();
    if (
      report.shutdown !== "exited on shutdown" &&
      report.shutdown !== "exit code 0"
    ) {
      failed("it stops when it is told to", new Error(report.shutdown));
    }
  } catch (error) {
    failed(
      error.code === undefined ? "talking to the helper" : error.message,
      error,
    );
  } finally {
    // The helper first: it was told to go above; this is only for one that did not.
    try {
      for (const pid of pidsOf(run.socketPath)) {
        stop(pid, "SIGKILL");
      }
    } catch {
      // Nothing left to find.
    }
    // TextEdit only when the probe is what started it: its other documents are not ours to close.
    if (report.wasRunning === false && report.pid !== undefined) {
      try {
        stop(report.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    rmSync(run.dir, { recursive: true, force: true });
    report.ok = report.steps.every((one) => one.status !== "failed");
    report.files = saved;
    writeFileSync(
      join(out, "report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );
    if (summaryFile !== undefined && summaryFile !== "") {
      appendFileSync(summaryFile, summary(report));
    }
  }
  return report;
}

const USAGE =
  "Usage: node scripts/mac-computer-use-probe.mjs --app <path> --out <dir>";

async function main() {
  const [flagApp, app, flagOut, out] = process.argv.slice(2);
  if (
    flagApp !== "--app" ||
    app === undefined ||
    flagOut !== "--out" ||
    out === undefined
  ) {
    throw new Error(USAGE);
  }
  const report = await probeComputerUseHelper(resolve(app), {
    out: resolve(out),
  });
  console.log(JSON.stringify(report));
  if (!report.ok) {
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
