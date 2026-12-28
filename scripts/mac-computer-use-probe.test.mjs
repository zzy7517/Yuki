import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import {
  HelperRefusalError,
  computerUseBinary,
  smokeComputerUseHelper,
} from "./mac-computer-use.mjs";
import {
  DOCUMENT_BEFORE,
  DOCUMENT_FILLED,
  DOCUMENT_TYPED,
  PROBE_APP,
  PROBE_COMBO,
  STARTED,
  WITHOUT_ACCESSIBILITY,
  checkScreenshot,
  pageButton,
  parseTree,
  pressableNamed,
  probeComputerUseHelper,
  readingsRefused,
  requests,
  runProbe,
  scrollable,
  summary,
  usableWindow,
} from "./mac-computer-use-probe.mjs";

const base = tmpdir();
/** Run directories made from here on land under this, where the tests can see them gone. */
const scratch = mkdtempSync(join(base, "yuki-cu-probe-"));
process.env.TMPDIR = scratch;
after(() => rmSync(scratch, { recursive: true, force: true }));

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(base, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const golden = JSON.parse(
  readFileSync(
    new URL(
      "../native/computer-use/Tests/Fixtures/wire-lines.json",
      import.meta.url,
    ),
    "utf8",
  ),
).hostToHelper;

const view = (text) =>
  `[e5] AXTextArea value=${JSON.stringify(text)} frame=0,28,640,452 enabled=true focused=false`;
const WINDOW =
  '[e1] AXWindow=AXStandardWindow "probe.txt" frame=0,0,640,480 enabled=true focused=false';
const BUTTONS = [
  '[e2] AXButton "close button" frame=620,6,14,14 actions=AXPress enabled=true focused=false',
  '[e3] AXButton "zoom button" frame=604,6,14,14 actions=AXPress enabled=true focused=false',
].join("\n");
const AREA =
  "[e4] AXScrollArea frame=0,28,640,452 actions=AXScrollDownByPage,AXScrollUpByPage enabled=true focused=false";
const BOLD =
  '[e7] AXButton "Bold" desc="Bold" frame=12,40,32,30 actions=AXPress enabled=true focused=false';
/** A plain text document: what the probe is given. */
const PLAIN = [WINDOW, BUTTONS, AREA, view(DOCUMENT_BEFORE)].join("\n");
/** The same, with what `type` wrote in it. */
const TYPED = PLAIN.replace(
  JSON.stringify(DOCUMENT_BEFORE),
  JSON.stringify(DOCUMENT_TYPED),
);
/** After Format › Make Rich Text: a toolbar, and on it a Bold button. */
const RICH = [
  WINDOW,
  "[e6] AXToolbar frame=0,28,640,52 enabled=true focused=false",
  BOLD,
  BUTTONS,
  AREA,
  view(DOCUMENT_TYPED),
].join("\n");

/** After more lines than a page are written into it. A scroll bar is there from then on,
 * and its buttons turn a page. */
const FILLED = [
  ...RICH.split("\n").slice(0, 3),
  "[e9] AXButton=AXIncrementPage frame=630,120,15,100 actions=AXPress enabled=true focused=false",
  "[e10] AXButton=AXDecrementPage frame=630,28,15,2 actions=AXPress enabled=true focused=false",
  ...RICH.split("\n").slice(3),
]
  .join("\n")
  .replace(JSON.stringify(DOCUMENT_TYPED), JSON.stringify(DOCUMENT_FILLED));
/** A pid no process has, so that ending "TextEdit" in a test reaches nobody. */
const NOBODY = 2_147_483_647;
const BOUNDS = { x: 0, y: 0, width: 640, height: 480 };
const TEXT_EDIT = {
  pid: NOBODY,
  bundleId: PROBE_APP,
  name: "TextEdit",
  path: "/System/Applications/TextEdit.app",
  signer: "not a real signature",
  hidden: false,
  windows: [
    {
      windowId: 456,
      title: "probe.txt",
      minimized: false,
      otherSpace: false,
      bounds: BOUNDS,
    },
  ],
};
const PICTURE = {
  mime: "image/jpeg",
  width: 640,
  height: 480,
  data: Buffer.alloc(3072, 7).toString("base64"),
};
/** What the window looks like once a page has been turned. */
const PICTURE_AFTER = {
  ...PICTURE,
  data: Buffer.alloc(3072, 8).toString("base64"),
};
const HANDSHAKE = {
  protocol: 1,
  version: "0.0.0-scripted",
  platform: "darwin",
  osVersion: "15.8.3",
  console: true,
  locked: false,
  capabilities: {
    elements: true,
    treeDiff: true,
    screenshot: true,
    axActions: true,
    launch: true,
    syntheticInput: false,
    hotkey: false,
  },
  permissions: {
    accessibility: true,
    screenRecording: true,
    screenRecordingExpired: false,
  },
};

const S = {
  opened: "TextEdit opens the document in the background",
  listed: "apps lists it with a window that can be read",
  resolved: "resolve names it",
  read: "state reads its window and takes a screenshot",
  typed: "type writes its document",
  back: "state reads the written text back",
  key: `key presses the menu item for ${PROBE_COMBO}`,
  click: "click presses a toolbar button",
  scroll: "a page is turned",
};
const ORDER = [
  S.opened,
  S.listed,
  S.resolved,
  S.read,
  S.typed,
  S.back,
  S.key,
  S.click,
  S.scroll,
];

/** A helper with a TextEdit in it, answered from memory. */
function world({
  apps = [TEXT_EDIT],
  trees = {},
  results = {},
  refusals = {},
  turnedPage = true,
} = {}) {
  const calls = [];
  const stage = { typed: false, rich: false, filled: false, turned: false };
  let writes = 0;
  const tree = () => {
    if (stage.filled) {
      return trees.filled ?? FILLED;
    }
    if (stage.rich) {
      return trees.rich ?? RICH;
    }
    if (stage.typed) {
      return trees.typed ?? TYPED;
    }
    return trees.plain ?? PLAIN;
  };
  const landed = {
    typed: 0,
    method: "ax_value",
    verification: { state: "landed" },
  };
  const state = () => {
    const text = tree();
    const count = text.split("\n").length;
    return {
      pid: TEXT_EDIT.pid,
      bundleId: PROBE_APP,
      windowId: 456,
      windowTitle: "probe.txt",
      window: BOUNDS,
      axStatus: "populated",
      tree: text,
      isDiff: false,
      elements: count,
      changed: 0,
      removed: 0,
      unchanged: count,
      coordinateSpace: "window",
      scale: 1,
      screenshot: stage.turned && turnedPage ? PICTURE_AFTER : PICTURE,
    };
  };
  const ask = (method, params) => {
    calls.push({ method, params });
    // A refusal may depend on what was asked: which way to scroll, for one.
    const refusal =
      typeof refusals[method] === "function"
        ? refusals[method](params)
        : refusals[method];
    if (refusal !== undefined) {
      throw new HelperRefusalError(method, refusal);
    }
    switch (method) {
      case "apps":
        return { apps };
      case "resolve":
        return {
          pid: TEXT_EDIT.pid,
          bundleId: PROBE_APP,
          name: "TextEdit",
          windowId: 456,
          windowTitle: "probe.txt",
          bounds: BOUNDS,
        };
      case "state":
        return state();
      case "type": {
        // The first write is the document's; a later one is what fills a page.
        const first = writes === 0;
        writes += 1;
        if (first) {
          stage.typed = true;
          return results.type ?? { ...landed, typed: [...params.text].length };
        }
        stage.filled = true;
        return { ...landed, typed: [...params.text].length };
      }
      case "key":
        stage.rich = true;
        return (
          results.key ?? {
            delivery: "menu_ax_press",
            menuPath: ["Format", "Make Rich Text"],
          }
        );
      case "click": {
        // A press on the scroll bar's page button turns the page: the window looks different.
        const pressed = parseTree(tree()).find((one) => one.ref === params.ref);
        if (
          pressed?.subrole === "AXIncrementPage" ||
          pressed?.subrole === "AXDecrementPage"
        ) {
          stage.turned = true;
        }
        return (
          results.click ?? {
            ref: params.ref,
            delivery: "ax",
            action: "press",
            verification: { state: "suspected_noop" },
          }
        );
      }
      case "scroll":
        stage.turned = true;
        return (
          results.scroll ?? {
            ref: params.ref,
            delivery: "ax",
            action:
              params.direction === "up"
                ? "AXScrollUpByPage"
                : "AXScrollDownByPage",
            verification: { state: "verified" },
          }
        );
      default:
        throw new Error(
          `the probe sent ${method}, which the helper does not have`,
        );
    }
  };
  return { ask, calls, stage };
}

const stepNamed = (report, name) =>
  report.steps.find((one) => one.name === name);
const statuses = (report) =>
  Object.fromEntries(report.steps.map((one) => [one.name, one.status]));

async function probe(options) {
  const helper = world(options);
  const saved = {};
  const report = await runProbe({
    ask: helper.ask,
    openDocument: () => {},
    save: (name, picture) => {
      saved[name] = picture.bytes;
    },
    saveText: (name, text) => {
      saved[name] = text;
    },
    pause: () => {},
    timeoutMs: 5,
  });
  return { report, helper, saved };
}

test("the probe sends what the host sends, key for key", () => {
  const expect = { pid: 4321, bundleId: "com.example.app", windowId: 456 };
  const raw = (name) => golden.find((one) => one.name === name);
  const sample = (name) => JSON.parse(raw(name).line);
  const sent = {
    apps: ["apps", requests.apps({ clientId: "session-1" })],
    type: [
      "type",
      requests.type({
        clientId: "session-1",
        actionId: "a-3",
        expect,
        ref: "e9",
        text: 'hello "world"',
        replace: true,
      }),
    ],
    key: [
      "key",
      requests.key({
        clientId: "session-1",
        actionId: "a-9",
        expect,
        combo: "cmd+shift+s",
      }),
    ],
    click: [
      "click",
      requests.click({
        clientId: "session-1",
        actionId: "a-2",
        expect,
        ref: "e7",
      }),
    ],
    scroll: [
      "scrollPages",
      requests.scroll({
        clientId: "session-1",
        actionId: "a-11",
        expect: { pid: 4321, bundleId: "com.example.app", windowId: null },
        ref: "e5",
        direction: "left",
        pages: 3,
      }),
    ],
  };
  for (const [method, [name, params]] of Object.entries(sent)) {
    assert.deepEqual(params, sample(name).params, method);
    assert.equal(
      JSON.stringify({ id: sample(name).id, method, params }),
      raw(name).line,
      method,
    );
  }
  // The two the probe names for itself.
  assert.equal(
    JSON.stringify({ id: "q5", method: "resolve", params: requests.resolve() }),
    '{"id":"q5","method":"resolve","params":{"clientId":"probe","target":{"bundleId":"com.apple.TextEdit"}}}',
  );
  assert.equal(
    JSON.stringify({
      id: "q7",
      method: "state",
      params: requests.state({ pid: 4321 }),
    }),
    '{"id":"q7","method":"state","params":{"clientId":"probe","target":{"pid":4321},"full":true}}',
  );
});

test("a control line is read the way the helper writes it", () => {
  const tree = [
    WINDOW,
    String.raw`[e5] AXTextArea value="a \"quoted\" word\nand a line" frame=0,28,640,452 enabled=true focused=false`,
    '[e3] AXButton "Save" desc="Saves the file" frame=10,20,80,28 actions=AXPress,AXShowMenu enabled=false focused=true selected=false',
    '~ [e8] AXCheckBox "On" value="1" actions=AXPress enabled=true focused=false',
    "- e5",
    "",
  ].join("\n");
  const [window, text, save, changed] = parseTree(tree);
  assert.deepEqual(window, {
    ref: "e1",
    role: "AXWindow",
    subrole: "AXStandardWindow",
    title: "probe.txt",
    value: null,
    description: null,
    frame: [0, 0, 640, 480],
    actions: [],
    enabled: true,
    focused: false,
    selected: null,
  });
  assert.equal(text.value, 'a "quoted" word\nand a line');
  assert.equal(text.subrole, null);
  assert.deepEqual(text.frame, [0, 28, 640, 452]);
  assert.equal(save.description, "Saves the file");
  assert.deepEqual(save.actions, ["AXPress", "AXShowMenu"]);
  assert.equal(save.enabled, false);
  assert.equal(save.focused, true);
  assert.equal(save.selected, false);
  assert.equal(changed.ref, "e8");
  assert.equal(changed.value, "1");
});

test("a window can be read when it is on this desktop and not minimized", () => {
  const window = { windowId: 1, minimized: false, otherSpace: false };
  assert.equal(usableWindow({ windows: [window] }), window);
  assert.equal(
    usableWindow({ windows: [{ ...window, minimized: true }] }),
    null,
  );
  assert.equal(
    usableWindow({ windows: [{ ...window, otherSpace: true }] }),
    null,
  );
  assert.equal(usableWindow({}), null);
});

test("a screenshot is a picture of a window, or the step that needed it fails", () => {
  const picture = checkScreenshot(PICTURE);
  assert.equal(picture.bytes, 3072);
  assert.equal(picture.width, 640);
  assert.throws(() => checkScreenshot(null), /no screenshot came back/u);
  assert.throws(
    () => checkScreenshot({ ...PICTURE, data: "AAAA" }),
    /not a picture of a window/u,
  );
  assert.throws(
    () => checkScreenshot({ ...PICTURE, height: 10 }),
    /not a picture of a window/u,
  );
});

test("a toolbar button is found by what it is called, when it can be pressed", () => {
  assert.equal(pressableNamed(RICH, ["bold"])?.ref, "e7");
  assert.equal(pressableNamed(RICH, ["save"]), null);
  assert.equal(pressableNamed(TYPED, ["bold"]), null);
  const disabled = RICH.replace("e7] AXButton", "e7] AXCheckBox").replace(
    "enabled=true focused=false\n[e2]",
    "enabled=false focused=false\n[e2]",
  );
  assert.equal(pressableNamed(disabled, ["bold"]), null);
  const loose = RICH.replace(
    "frame=12,40,32,30 actions=AXPress",
    "frame=12,40,32,30",
  );
  assert.equal(pressableNamed(loose, ["bold"]), null);
  assert.equal(scrollable(RICH)?.ref, "e4");
  assert.equal(scrollable(RICH.replace("AXScrollDownByPage,", "")), null);
  const off = AREA.replace("enabled=true", "enabled=false");
  assert.equal(scrollable(PLAIN.replace(AREA, off)), null);
  // The scroll bar's buttons are found by what they are, and only when they can be pressed.
  assert.equal(pageButton(FILLED, "down")?.ref, "e9");
  assert.equal(pageButton(FILLED, "up")?.ref, "e10");
  assert.equal(pageButton(FILLED, "left"), null);
  assert.equal(pageButton(RICH, "down"), null);
  assert.equal(
    pageButton(
      FILLED.replace(
        "e9] AXButton=AXIncrementPage frame=630,120,15,100 actions=AXPress",
        "e9] AXButton=AXIncrementPage frame=630,120,15,100",
      ),
      "down",
    ),
    null,
  );
});

test("on a window that has all of it, every step passes and asks for what it meant to", async () => {
  const { report, helper, saved } = await probe();
  assert.deepEqual(
    report.steps.map((one) => [one.name, one.status]),
    ORDER.map((name) => [name, "passed"]),
  );
  assert.equal(report.ok, true);
  // The write goes to the control that held the document, replaces it, and says so.
  const writes = helper.calls.filter((one) => one.method === "type");
  assert.deepEqual(
    writes.map((one) => one.params.actionId),
    ["probe-1-type", "probe-4-fill"],
  );
  assert.deepEqual(writes[0].params, {
    clientId: "probe",
    actionId: "probe-1-type",
    expect: { pid: NOBODY, bundleId: PROBE_APP, windowId: 456 },
    ref: "e5",
    text: DOCUMENT_TYPED,
    replace: true,
  });
  assert.equal(
    helper.calls.find((one) => one.method === "click").params.ref,
    "e7",
  );
  // Before a page is turned, more than a page is written into the same text view.
  assert.equal(writes[1].params.ref, "e5");
  assert.equal(writes[1].params.text, DOCUMENT_FILLED);
  const scroll = helper.calls.find((one) => one.method === "scroll");
  assert.deepEqual(
    { ref: scroll.params.ref, direction: scroll.params.direction },
    { ref: "e4", direction: "down" },
  );
  // Every read is of the same window, the whole tree, and is kept with its picture.
  const reads = helper.calls.filter((one) => one.method === "state");
  assert.equal(reads.length, 6);
  assert.ok(reads.every((one) => one.params.full === true));
  assert.ok(reads.every((one) => one.params.target.pid === NOBODY));
  assert.deepEqual(Object.keys(saved), [
    "1-opened.txt",
    "1-opened",
    "2-typed.txt",
    "2-typed",
    "3-after-key.txt",
    "3-after-key",
    "4-after-click.txt",
    "4-after-click",
    "5-filled.txt",
    "5-filled",
    "6-after-scroll.txt",
    "6-after-scroll",
  ]);
  assert.equal(saved["5-filled.txt"], FILLED);
  assert.deepEqual(stepNamed(report, S.scroll).detail, {
    by: "the scroll area's page action",
    control: "e4",
    direction: "down",
    action: "AXScrollDownByPage",
    verification: { state: "verified" },
  });
  assert.equal(saved["2-typed.txt"], TYPED);
  assert.deepEqual(stepNamed(report, S.read).detail, {
    axStatus: "populated",
    controls: 5,
    picture: "640x480",
    document: "e5",
  });
  assert.deepEqual(stepNamed(report, S.key).detail, {
    menuPath: ["Format", "Make Rich Text"],
    controlsBefore: 5,
    controlsAfter: 7,
  });
  assert.equal(stepNamed(report, S.click).detail.title, "Bold");
});

test("a window without a toolbar button or a scrollable area skips those two, and that is not a failure", async () => {
  const bare = [WINDOW, BUTTONS, view(DOCUMENT_TYPED)].join("\n");
  const { report, helper } = await probe({
    trees: { typed: bare, rich: bare },
  });
  const byName = statuses(report);
  assert.equal(byName[S.click], "skipped");
  assert.equal(byName[S.scroll], "skipped");
  assert.equal(report.ok, true);
  // Nothing is written for a page that cannot be turned.
  assert.equal(helper.calls.filter((one) => one.method === "type").length, 1);
});

test("a page the app is already at the end of: down is refused, up turns it, and the report says both", async () => {
  const { report, helper } = await probe({
    refusals: {
      scroll: (params) =>
        params.direction === "down"
          ? {
              code: "action_unsupported",
              message:
                "The control does not allow pressing AXScrollDownByPage.",
            }
          : undefined,
    },
  });
  assert.equal(statuses(report)[S.scroll], "passed");
  assert.equal(report.ok, true);
  assert.deepEqual(stepNamed(report, S.scroll).detail, {
    by: "the scroll area's page action",
    control: "e4",
    direction: "up",
    action: "AXScrollUpByPage",
    verification: { state: "verified" },
    beforeThat: [
      "scroll: action_unsupported The control does not allow pressing AXScrollDownByPage.",
    ],
  });
  assert.deepEqual(
    helper.calls
      .filter((one) => one.method === "scroll")
      .map((one) => one.params.direction),
    ["down", "up"],
  );
});

test("the app refuses the page action its scroll area lists: the scroll bar's page button turns the page, and the report says both", async () => {
  // What TextEdit does on macOS 15: the action is listed, and answered `action_unsupported`.
  const { report, helper } = await probe({
    refusals: {
      scroll: {
        code: "action_unsupported",
        message: "The control does not allow pressing AXScrollDownByPage.",
      },
    },
  });
  assert.equal(statuses(report)[S.scroll], "passed");
  assert.equal(report.ok, true);
  assert.deepEqual(stepNamed(report, S.scroll).detail, {
    by: "the scroll bar's page button",
    control: "e9",
    direction: "down",
    action: "press",
    verification: { state: "suspected_noop" },
    beforeThat: [
      "scroll: action_unsupported The control does not allow pressing AXScrollDownByPage.",
      "scroll: action_unsupported The control does not allow pressing AXScrollDownByPage.",
    ],
  });
  const asked = helper.calls
    .filter((one) => one.method === "scroll" || one.method === "click")
    .map((one) => [one.method, one.params.ref]);
  assert.deepEqual(asked, [
    ["click", "e7"],
    ["scroll", "e4"],
    ["scroll", "e4"],
    ["click", "e9"],
  ]);
});

test("nothing in the window turns a page: skipped with the helper's words, and that is not a failure", async () => {
  const { report } = await probe({
    trees: {
      filled: FILLED.split("\n")
        .filter(
          (line) =>
            !line.includes("AXIncrementPage") &&
            !line.includes("AXDecrementPage"),
        )
        .join("\n"),
    },
    refusals: {
      scroll: {
        code: "action_unsupported",
        message: "The control does not allow pressing AXScrollDownByPage.",
      },
    },
  });
  const scroll = stepNamed(report, S.scroll);
  assert.equal(scroll.status, "skipped");
  assert.match(
    scroll.reason,
    /^nothing turned a page: scroll: action_unsupported .* \| scroll: action_unsupported /u,
  );
  assert.equal(report.ok, true);
});

test("a scroll after which the window looks the same did not turn the page", async () => {
  const { report } = await probe({ turnedPage: false });
  const scroll = stepNamed(report, S.scroll);
  assert.equal(scroll.status, "failed");
  assert.match(
    scroll.error,
    /the page did not turn: the window looks the same/u,
  );
});

test("a write that does not land fails, what it leads to is skipped, and the rest still runs", async () => {
  const { report } = await probe({
    results: {
      type: {
        typed: [...DOCUMENT_TYPED].length,
        method: "ax_value",
        verification: { state: "failed" },
      },
    },
  });
  const byName = statuses(report);
  assert.equal(byName[S.typed], "failed");
  assert.match(stepNamed(report, S.typed).error, /did not land/u);
  assert.equal(byName[S.back], "skipped");
  assert.match(stepNamed(report, S.back).reason, /did not pass before it/u);
  // What tries the rest of the window is not held back by it.
  for (const name of [S.key, S.click, S.scroll]) {
    assert.equal(byName[name], "passed", name);
  }
  assert.equal(report.ok, false);
});

test("what was written is read back, not only taken as landed", async () => {
  const still = [WINDOW, BUTTONS, AREA, view(DOCUMENT_BEFORE)].join("\n");
  const { report } = await probe({ trees: { typed: still } });
  const byName = statuses(report);
  assert.equal(byName[S.typed], "passed");
  assert.equal(byName[S.back], "failed");
  assert.match(stepNamed(report, S.back).error, /does not read back/u);
});

test("a chord with no menu item is a failure, and the steps after it still run", async () => {
  const { report } = await probe({
    results: { key: { delivery: "suppressed" } },
  });
  const byName = statuses(report);
  assert.equal(byName[S.key], "failed");
  assert.match(stepNamed(report, S.key).error, /was suppressed/u);
  assert.equal(byName[S.click], "passed");
  assert.equal(byName[S.scroll], "passed");
  assert.equal(report.ok, false);
});

test("a click the helper refuses is a failure with the helper's code", async () => {
  const { report } = await probe({
    refusals: {
      click: { code: "action_unsupported", message: "The control is disabled" },
    },
  });
  const click = stepNamed(report, S.click);
  assert.equal(click.status, "failed");
  assert.equal(click.code, "action_unsupported");
  assert.equal(statuses(report)[S.scroll], "passed");
});

test("an app that never shows a window stops the probe there, and says what it did see", async () => {
  const { report, helper } = await probe({
    apps: [{ ...TEXT_EDIT, windows: [] }],
  });
  const byName = statuses(report);
  assert.equal(byName[S.listed], "failed");
  const error = stepNamed(report, S.listed).error;
  assert.match(error, /no window of com\.apple\.TextEdit on this desktop/u);
  assert.match(error, /com\.apple\.TextEdit \(0 windows\)/u);
  for (const name of ORDER.slice(2)) {
    assert.equal(byName[name], "skipped", name);
  }
  // Its pid is kept: the probe may be what started it, and has to be able to end it.
  assert.equal(report.pid, NOBODY);
  assert.ok(helper.calls.every((one) => one.method === "apps"));
  assert.equal(report.ok, false);
});

test("the probe says whether TextEdit was running before it, for whoever ends it", async () => {
  const apps = [];
  const helper = world({ apps });
  const report = await runProbe({
    ask: helper.ask,
    openDocument: () => {
      apps.push(TEXT_EDIT);
    },
    pause: () => {},
    timeoutMs: 5,
  });
  assert.equal(report.wasRunning, false);
  assert.equal(report.ok, true);
  const again = await probe();
  assert.equal(again.report.wasRunning, true);
});

test("a helper that lists itself is wrong, and nothing is opened on its word", async () => {
  const { report } = await probe({
    apps: [{ ...TEXT_EDIT, bundleId: "dev.yuki.computer-use" }],
  });
  assert.equal(statuses(report)[S.opened], "failed");
  assert.match(stepNamed(report, S.opened).error, /lists itself/u);
  assert.equal(report.steps.length, ORDER.length);
  assert.equal(report.pid, undefined);
});

test("the summary says how it went, step by step", async () => {
  const { report } = await probe({
    results: { key: { delivery: "suppressed" } },
  });
  const text = summary({
    ...report,
    launchedWith: "open",
    helper: {
      version: "0.1.0",
      osVersion: "15.8.3",
      permissions: { accessibility: true, screenRecording: true },
    },
  });
  assert.match(text, /on com\.apple\.TextEdit: FAILED/u);
  assert.match(text, /Started with: open/u);
  assert.match(text, /accessibility true, screen recording true/u);
  assert.match(text, /\| type writes its document \| passed \|/u);
  assert.match(
    text,
    /\| key presses the menu item for cmd\+shift\+t \| failed \|/u,
  );
});

/** A stand-in for the Swift helper: one file, answering the probe from memory over a socket. */
function scriptedHelper(t, { ignoreShutdown = false, readyProtocol = 1 } = {}) {
  const app = join(tempDir(t, "yuki-cu-fake-"), "Scripted Helper.app");
  const binary = computerUseBinary(app);
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(
    binary,
    `#!/usr/bin/env node
"use strict";
const net = require("node:net");
const fs = require("node:fs");
const named = (flag) => { const at = process.argv.indexOf(flag); return process.argv[at + 1]; };
const socketPath = named("--socket");
const dataDir = named("--data-dir");
const token = fs.readFileSync(named("--token-file"), "utf8").trim();
// How this one came up without accessibility: "1" refuses to read, as the helper does; "answers"
// answers, as an older helper did; anything else refuses with another code.
const WITHOUT = process.env.YUKI_SCRIPTED_WITHOUT_ACCESSIBILITY ?? "";
const READINGS = ["apps", "resolve", "state"];
const NO_ACCESS = { code: "permission_missing", message: "Yuki Computer Use has no Accessibility permission." };
const DATA = ${JSON.stringify({
      handshake: HANDSHAKE,
      textEdit: TEXT_EDIT,
      picture: PICTURE,
      plain: PLAIN,
      typed: TYPED,
      rich: RICH,
      filled: FILLED,
      pictureAfter: PICTURE_AFTER,
    })};
// TextEdit is "running" once the probe has written the document it opens.
const apps = () => (fs.existsSync(dataDir + "/probe.txt") ? [DATA.textEdit] : []);
const server = net.createServer((socket) => {
  let buffer = "";
  let authed = false;
  let stage = "plain";
  let writes = 0;
  let turned = false;
  const reply = (value) => socket.write(JSON.stringify(value) + "\\n");
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let end = buffer.indexOf("\\n");
    while (end !== -1) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let message;
      try { message = JSON.parse(line); } catch { message = undefined; }
      if (message !== undefined) {
        if (!authed) {
          if (message.type === "auth" && message.token === token) {
            authed = true;
            reply({ type: "ready", protocol: ${readyProtocol} });
          } else {
            reply({ type: "error", error: { code: "unauthorized", message: "The token is wrong." } });
            socket.end();
          }
        } else if (message.method === "shutdown") {
          reply({ id: message.id, ok: true, result: {} });
          socket.end();
          ${ignoreShutdown ? "" : "server.close(() => { try { fs.unlinkSync(socketPath); } catch { /* gone */ } process.exit(0); });"}
        } else if (WITHOUT !== "" && READINGS.includes(message.method)) {
          if (WITHOUT === "answers") {
            reply({ id: message.id, ok: true, result: message.method === "apps" ? { apps: apps() } : {} });
          } else {
            reply({ id: message.id, ok: false, error: WITHOUT === "1" ? NO_ACCESS : { code: "app_not_found", message: "No such app." } });
          }
        } else if (message.method === "state") {
          const tree = DATA[stage];
          reply({ id: message.id, ok: true, result: {
            pid: DATA.textEdit.pid, bundleId: DATA.textEdit.bundleId, windowId: 456, windowTitle: "probe.txt",
            window: DATA.textEdit.windows[0].bounds, axStatus: "populated", tree, isDiff: false,
            elements: tree.split("\\n").length, changed: 0, removed: 0, unchanged: tree.split("\\n").length,
            coordinateSpace: "window", scale: 1, screenshot: turned ? DATA.pictureAfter : DATA.picture,
          } });
        } else if (message.method === "handshake") {
          // The helper does push a notification; here it comes first and in the same read.
          const handshake = WITHOUT === "" ? DATA.handshake : { ...DATA.handshake, permissions: { ...DATA.handshake.permissions, accessibility: false } };
          reply({ type: "notification", method: "permissionsChanged", params: { permissions: handshake.permissions } });
          reply({ id: message.id, ok: true, result: handshake });
        } else if (message.method === "apps") {
          reply({ id: message.id, ok: true, result: { apps: apps() } });
        } else if (message.method === "resolve") {
          reply({ id: message.id, ok: true, result: {
            pid: DATA.textEdit.pid, bundleId: DATA.textEdit.bundleId, name: "TextEdit",
            windowId: 456, windowTitle: "probe.txt", bounds: DATA.textEdit.windows[0].bounds,
          } });
        } else if (message.method === "type") {
          writes += 1;
          stage = writes > 1 ? "filled" : "typed";
          reply({ id: message.id, ok: true, result: {
            typed: [...message.params.text].length, method: "ax_value", verification: { state: "landed" },
          } });
        } else if (message.method === "key") {
          stage = "rich";
          reply({ id: message.id, ok: true, result: { delivery: "menu_ax_press", menuPath: ["Format", "Make Rich Text"] } });
        } else if (message.method === "click") {
          reply({ id: message.id, ok: true, result: {
            ref: message.params.ref, delivery: "ax", action: "press", verification: { state: "suspected_noop" },
          } });
        } else if (message.method === "scroll") {
          turned = true;
          reply({ id: message.id, ok: true, result: {
            ref: message.params.ref, delivery: "ax", action: "AXScrollDownByPage", verification: { state: "verified" },
          } });
        } else {
          reply({ id: message.id, ok: false, error: { code: "invalid_args", message: "unknown method " + message.method } });
        }
      }
      end = buffer.indexOf("\\n");
    }
  });
});
server.listen(socketPath);
`,
    { mode: 0o755 },
  );
  return app;
}

/** What starting a bundle with `open` comes to, on a machine that has no `open`. */
const startedByOpen = (bundle, args) => {
  spawn(computerUseBinary(bundle), args, { stdio: "ignore" }).unref();
};

/** The same, on a machine where what `open` starts comes up without accessibility. */
const startedByOpenWithoutAccessibility = (how) => (bundle, args) => {
  spawn(computerUseBinary(bundle), args, {
    stdio: "ignore",
    env: { ...process.env, YUKI_SCRIPTED_WITHOUT_ACCESSIBILITY: how },
  }).unref();
};

test("what a helper without accessibility is asked, and what must come back", async () => {
  const asked = [];
  const refusing = (method, params) => {
    asked.push([method, params]);
    throw Object.assign(new Error(`${method}: permission_missing`), {
      code: "permission_missing",
    });
  };
  assert.deepEqual(await readingsRefused(refusing), {
    refused: ["apps", "resolve", "state"],
  });
  // Three ways of reading, each with what the host sends.
  assert.deepEqual(asked, [
    ["apps", { clientId: "probe" }],
    [
      "resolve",
      { clientId: "probe", target: { bundleId: "com.apple.finder" } },
    ],
    ["state", { clientId: "probe", target: { bundleId: "com.apple.finder" } }],
  ]);
  // Answered: not refused. Said at once, and the other two are not asked.
  let answered = 0;
  await assert.rejects(
    readingsRefused(() => {
      answered += 1;
    }),
    /apps answered: it has no accessibility to read with/u,
  );
  assert.equal(answered, 1);
  // Refused with another code: that refusal stands, and is not read as this one.
  await assert.rejects(
    readingsRefused(() => {
      throw Object.assign(new Error("apps: app_not_found No such app."), {
        code: "app_not_found",
      });
    }),
    /apps: app_not_found No such app\./u,
  );
});

test("the smoke starts a helper, shakes hands with it and stops it", async (t) => {
  const handshake = await smokeComputerUseHelper(scriptedHelper(t), {
    platform: "darwin",
  });
  assert.deepEqual(handshake, HANDSHAKE);
  assert.deepEqual(readdirSync(scratch), [], "the run directory is gone");
});

test("the smoke refuses a helper of another protocol, and leaves nothing behind", async (t) => {
  await assert.rejects(
    smokeComputerUseHelper(scriptedHelper(t, { readyProtocol: 2 }), {
      platform: "darwin",
      timeoutMs: 5000,
    }),
    /refused the token.*"protocol":2/u,
  );
  assert.deepEqual(readdirSync(scratch), []);
});

test("the smoke gives up on a helper that does not stop when told, and takes it away", async (t) => {
  await assert.rejects(
    smokeComputerUseHelper(scriptedHelper(t, { ignoreShutdown: true }), {
      platform: "darwin",
      timeoutMs: 500,
    }),
    /did not exit on shutdown/u,
  );
  assert.deepEqual(readdirSync(scratch), []);
});

test("the probe, on a helper started the way the host starts it", async (t) => {
  const out = tempDir(t, "yuki-cu-out-");
  const signalled = [];
  const report = await probeComputerUseHelper(scriptedHelper(t), {
    platform: "darwin",
    out,
    summaryFile: undefined,
    system: {
      open: startedByOpen,
      openDocument: () => {},
      stop: (pid, signal) => {
        signalled.push([pid, signal]);
      },
    },
  });
  assert.equal(report.launchedWith, "open");
  assert.deepEqual(
    report.steps.map((one) => [one.name, one.status]),
    [[STARTED, "passed"], ...ORDER.map((name) => [name, "passed"])],
  );
  assert.equal(report.shutdown, "exited on shutdown");
  assert.equal(report.ok, true, JSON.stringify(report.steps));
  // Of the handshake, what says which helper it was and what it may do.
  assert.deepEqual(report.helper, {
    version: HANDSHAKE.version,
    osVersion: HANDSHAKE.osVersion,
    console: true,
    locked: false,
    permissions: HANDSHAKE.permissions,
  });
  // TextEdit was not running before, so the probe is the one to end it.
  assert.deepEqual(signalled, [[NOBODY, "SIGKILL"]]);
  // Every read is kept with what it looked like, and so is the report.
  assert.deepEqual(readdirSync(out).toSorted(), [
    "1-opened.jpg",
    "1-opened.txt",
    "2-typed.jpg",
    "2-typed.txt",
    "3-after-key.jpg",
    "3-after-key.txt",
    "4-after-click.jpg",
    "4-after-click.txt",
    "5-filled.jpg",
    "5-filled.txt",
    "6-after-scroll.jpg",
    "6-after-scroll.txt",
    "report.json",
  ]);
  assert.equal(readFileSync(join(out, "1-opened.jpg")).length, 3072);
  assert.equal(readFileSync(join(out, "2-typed.txt"), "utf8"), `${TYPED}\n`);
  assert.equal(readFileSync(join(out, "3-after-key.txt"), "utf8"), `${RICH}\n`);
  const written = JSON.parse(readFileSync(join(out, "report.json"), "utf8"));
  assert.deepEqual(written.steps, report.steps);
  assert.deepEqual(readdirSync(scratch), []);
});

test("when open cannot start it, the probe says so, goes on with the executable, and does not pass", async (t) => {
  const out = tempDir(t, "yuki-cu-out-");
  const signalled = [];
  const report = await probeComputerUseHelper(scriptedHelper(t), {
    platform: "darwin",
    out,
    summaryFile: undefined,
    system: {
      open: () => {
        throw new Error("open: could not launch the app");
      },
      openDocument: () => {},
      stop: (pid, signal) => {
        signalled.push([pid, signal]);
      },
    },
  });
  assert.deepEqual(report.steps[0], {
    name: STARTED,
    status: "failed",
    error: "open: could not launch the app",
  });
  assert.equal(report.launchedWith, "the executable directly");
  assert.equal(report.shutdown, "exit code 0");
  assert.ok(report.steps.slice(1).every((one) => one.status === "passed"));
  assert.equal(report.ok, false);
  assert.deepEqual(signalled, [[NOBODY, "SIGKILL"]]);
  assert.deepEqual(readdirSync(scratch), []);
});

test("started the host's way without accessibility, the probe says so, has what it answers, and goes on with one started directly", async (t) => {
  const out = tempDir(t, "yuki-cu-out-");
  const signalled = [];
  const report = await probeComputerUseHelper(scriptedHelper(t), {
    platform: "darwin",
    out,
    summaryFile: undefined,
    system: {
      open: startedByOpenWithoutAccessibility("1"),
      openDocument: () => {},
      stop: (pid, signal) => {
        signalled.push([pid, signal]);
      },
    },
  });
  // The steps ran on the second one; the first is told of in its own place.
  assert.equal(report.launchedWith, "the executable directly");
  assert.deepEqual(report.startedTheHostsWay, {
    permissions: { ...HANDSHAKE.permissions, accessibility: false },
    shutdown: "exited on shutdown",
  });
  assert.deepEqual(
    report.steps.map((one) => [one.name, one.status]),
    [
      [STARTED, "passed"],
      [WITHOUT_ACCESSIBILITY, "passed"],
      ...ORDER.map((name) => [name, "passed"]),
    ],
  );
  assert.deepEqual(report.steps[1].detail, {
    refused: ["apps", "resolve", "state"],
  });
  assert.equal(report.shutdown, "exit code 0");
  assert.equal(report.ok, true, JSON.stringify(report.steps));
  // The run's summary page says what was gone around, and how.
  assert.match(summary(report), /without accessibility on this machine/u);
  assert.deepEqual(signalled, [[NOBODY, "SIGKILL"]]);
  assert.deepEqual(readdirSync(scratch), []);
});

for (const [how, failedStep] of [
  ["answers", { error: "apps answered: it has no accessibility to read with" }],
  [
    "other-code",
    { error: "apps: app_not_found No such app.", code: "app_not_found" },
  ],
]) {
  test(`started the host's way without accessibility, a helper that ${
    how === "answers" ? "answers a reading" : "refuses with another code"
  } is a failed step, and the probe does not pass`, async (t) => {
    const out = tempDir(t, "yuki-cu-out-");
    const report = await probeComputerUseHelper(scriptedHelper(t), {
      platform: "darwin",
      out,
      summaryFile: undefined,
      system: {
        open: startedByOpenWithoutAccessibility(how),
        openDocument: () => {},
        stop: () => {},
      },
    });
    assert.deepEqual(report.steps[1], {
      name: WITHOUT_ACCESSIBILITY,
      status: "failed",
      ...failedStep,
    });
    // Gone on with all the same: what the steps found stands on its own.
    assert.ok(report.steps.slice(2).every((one) => one.status === "passed"));
    assert.equal(report.ok, false);
    assert.deepEqual(readdirSync(scratch), []);
  });
}

test("a helper that does not leave when told is signalled, and that is a failed step", async (t) => {
  const out = tempDir(t, "yuki-cu-out-");
  const signalled = [];
  const report = await probeComputerUseHelper(
    scriptedHelper(t, { ignoreShutdown: true }),
    {
      platform: "darwin",
      out,
      summaryFile: undefined,
      lingerMs: 100,
      pause: (ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, Math.min(ms, 20));
        }),
      system: {
        open: startedByOpen,
        openDocument: () => {},
        stop: (pid, signal) => {
          signalled.push([pid, signal]);
          try {
            process.kill(pid, signal);
          } catch {
            // Gone already.
          }
        },
      },
    },
  );
  assert.equal(
    report.shutdown,
    "did not leave on shutdown, so it was signalled",
  );
  assert.ok(
    signalled.some(([pid, signal]) => pid !== NOBODY && signal === "SIGTERM"),
  );
  assert.deepEqual(report.steps.at(-1), {
    name: "it stops when it is told to",
    status: "failed",
    error: report.shutdown,
  });
  assert.equal(report.ok, false);
  assert.deepEqual(readdirSync(scratch), []);
});

test("the probe needs a Mac, somewhere to write, and an app", async (t) => {
  await assert.rejects(
    probeComputerUseHelper("/nowhere/Yuki Computer Use.app", {
      platform: "linux",
      out: "/nowhere",
    }),
    /only runs on a Mac/u,
  );
  await assert.rejects(
    probeComputerUseHelper("/nowhere/Yuki Computer Use.app", {
      platform: "darwin",
    }),
    /--out <dir>/u,
  );
  // An app that is not there is said before anything is made or opened.
  const out = join(tempDir(t, "yuki-cu-never-made-"), "report");
  await assert.rejects(
    probeComputerUseHelper("/nowhere/Yuki Computer Use.app", {
      platform: "darwin",
      out,
      system: {
        open: () => assert.fail("nothing is opened"),
        openDocument: () => assert.fail("nothing is opened"),
      },
    }),
    /No app at \/nowhere\/Yuki Computer Use\.app: build it first/u,
  );
  assert.equal(existsSync(out), false);
});

// The bug these pin: the probe used to be started through the build script's `main()`, which
// imported it back while its own top-level await was still pending. That import never settled,
// and the process left with exit code 13 and not a word, which the workflow showed as a step
// that went well.
const PROBE_SCRIPT = fileURLToPath(
  new URL("mac-computer-use-probe.mjs", import.meta.url),
);

test("the probe's own command says why it cannot run, and says it at once", () => {
  const ran = spawnSync(
    process.execPath,
    [
      PROBE_SCRIPT,
      "--app",
      "/nowhere/Yuki Computer Use.app",
      "--out",
      "/nowhere",
    ],
    { encoding: "utf8" },
  );
  assert.equal(ran.status, 1, ran.stderr);
  // Elsewhere there is no Mac to run on; on a Mac there is no app to run.
  assert.match(
    ran.stderr,
    process.platform === "darwin"
      ? /No app at \/nowhere\/Yuki Computer Use\.app/u
      : /only runs on a Mac/u,
  );
  assert.doesNotMatch(ran.stderr, /unsettled top-level await/u);
});

test("the probe's command says how it is used", () => {
  const ran = spawnSync(process.execPath, [PROBE_SCRIPT], { encoding: "utf8" });
  assert.equal(ran.status, 1);
  assert.match(
    ran.stderr,
    /Usage: node scripts\/mac-computer-use-probe\.mjs --app <path> --out <dir>/u,
  );
});
