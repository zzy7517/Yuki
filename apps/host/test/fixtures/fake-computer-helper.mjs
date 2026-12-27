#!/usr/bin/env node
/**
 * A stand-in for the Computer Use helper (`native/computer-use/README.md`) that speaks the same
 * socket protocol: one JSON object a line, a token read from a file before it listens, and the
 * methods the host calls. It is what the host's tests start in place of the Swift app, in a
 * temporary directory and on no real app.
 *
 *   fake-computer-helper.mjs --socket <path> --token-file <path> --data-dir <dir> [--idle-seconds N]
 *
 * It answers in the shapes the helper's own encoder writes, id for id: what has no value is left
 * out of the line (`path`, `signer`, a window's `title`, `menuPath`), what the protocol marks
 * nullable is written `null` (`windowId`, `windowTitle`, `bounds`, `window`, `scale`,
 * `screenshot`), an app with no bundle id goes as an empty one, and `requestPermission` answers
 * its permissions under their own key. `computer-wire-golden.test.ts` holds what it answers to
 * the lines the helper's encoder wrote (`native/computer-use/Tests/Fixtures/wire-lines.json`).
 *
 * What it answers is shaped by `YUKI_TEST_HELPER`, a JSON object in the environment:
 *
 *   protocol       the number `ready` and `handshake` answer with (default 1)
 *   console        `console` in the handshake (default true; false is a host nobody is logged into)
 *   locked         `locked` in the handshake and `status` (default false)
 *   version        the version the handshake names (default `0.0.0-fake`)
 *   osVersion      the one the handshake names (default `15.1`)
 *   capabilities   the handshake's capabilities, whole
 *   permissions    the permissions it starts with (default none granted)
 *   busyApps       what `status` says is under a lease (default 0)
 *   rejectToken    answer every token with `unauthorized`
 *   apps           what `apps` lists and what `resolve` finds, each in the README's shape; an app
 *                  with no bundle id is one whose `bundleId` is `""` or left out
 *   appsFile       a file the apps are read from again before each answer, in the same shape, so
 *                  a test can change what runs between two calls (a window minimized, an app quit)
 *   installed      bundle ids `launch` accepts; any app in `apps` is installed too
 *   launched       `{ bundleId: app }`: what `launch` brings up for a bundle id that is installed
 *                  and not running, in the README's shape; the app runs from then on. Without one
 *                  a bare app with no window is brought up
 *   tree           the lines of the control tree `state` reads (default two controls); an empty
 *                  list is an app whose tree stays empty
 *   screenshot     the screenshot `state` takes, whole (default a 1x1 PNG); `scale` is its width
 *                  over the window's, and null when none is taken
 *   verification   the `verification.state` actions answer with (default `verified` for clicks
 *                  and scrolls, `landed` for writes), or `{ method: state }` for one method alone
 *   menus          chords `key` finds a menu item for; any other is `suppressed`
 *   errors         `{ method: { code, message, hint? } }`: what a method refuses with
 *   hang           methods that never answer; an action under way is begun in the log and never
 *                  ended, as a helper that hung mid-action would leave it
 *   malformed      methods answered with a result of no shape the protocol has
 *   delay          `{ method: ms }`: how long to wait before answering a method
 *   crashOn        a method: its action is begun in the log, then the process exits
 *   ignoreShutdown do not answer `shutdown`, nor exit on it
 *   ignoreTerm     stay alive through SIGTERM (and note it in `signals.log`)
 *   notify         a permissions object sent as `permissionsChanged` after the handshake
 *   exitAfter      exit once this many requests were answered (the helper's idle exit)
 *
 * Under the data directory it keeps `actions.jsonl` as the protocol says: a `begin` line before
 * an action, an `end` line after with what became of it, and a repeated `actionId` is answered
 * from that log and never repeated: the earlier result with `replayed`, the earlier refusal, or
 * `duplicate_action` when the earlier one never reported. `requests.log` has each request as it
 * was read, and `wire.log` every line as it came, byte for byte.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname } from "node:path";

const args = process.argv.slice(2);
const named = (flag) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};
const socketPath = named("--socket");
const tokenFile = named("--token-file");
const dataDir = named("--data-dir");
if (!socketPath || !tokenFile || !dataDir) {
  process.stderr.write(
    "usage: --socket <path> --token-file <path> --data-dir <dir>\n",
  );
  process.exit(64);
}
const config = JSON.parse(process.env.YUKI_TEST_HELPER ?? "{}");
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const log = (file, line) => {
  appendFileSync(`${dataDir}/${file}`, `${JSON.stringify(line)}\n`);
};
/** A line as it came off the socket, byte for byte: what the host really writes. */
const wire = (text) => {
  appendFileSync(`${dataDir}/wire.log`, `${text}\n`);
};
const token = readFileSync(tokenFile, "utf8").trim();
mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
if (existsSync(socketPath)) {
  rmSync(socketPath);
}

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PROTOCOL = config.protocol ?? 1;
const VERSION = config.version ?? "0.0.0-fake";
const OS_VERSION = config.osVersion ?? "15.1";
const ON_CONSOLE = config.console ?? true;
const LOCKED = config.locked ?? false;
const capabilities = config.capabilities ?? {
  elements: true,
  screenshot: true,
  axActions: true,
  launch: true,
  treeDiff: true,
  syntheticInput: false,
  hotkey: false,
};
const NONE = {
  accessibility: false,
  screenRecording: false,
  screenRecordingExpired: false,
};
let permissions = config.permissions ?? NONE;
const busyApps = config.busyApps ?? 0;
const screenshotOf = config.screenshot ?? {
  mime: "image/png",
  width: 1,
  height: 1,
  data: PNG_1X1,
};
const DEFAULT_TREE = [
  '[e1] role=button "Save" frame=10,10,80,24 actions=press enabled=true focused=false',
  '[e2] role=textfield "Name" value="" frame=10,40,80,24 actions= enabled=true focused=false',
];
/** The methods that are actions: written to the log, and refused while paused. */
const ACTION_METHODS = new Set([
  "launch",
  "click",
  "type",
  "set",
  "key",
  "scroll",
]);
const pause = { paused: false };
const sockets = new Set();
let answered = 0;
/** Requests under way on the helper's side: a host that sends one at a time keeps it at 0 or 1. */
let inFlight = 0;
const delays = config.delay ?? {};
/** The apps `launch` brought up, by bundle id, since this helper started. */
const launched = new Map();
/** The windows each client has read, for whether a read is a diff. */
const read = new Set();

const line = (value) => `${JSON.stringify(value)}\n`;

/** What a line says, or nothing when it is not JSON. */
const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/* ------------------------------------------------------------ the app list */

/** What runs now: the configured list, or the file's when a test keeps one, and what was launched. */
const runningApps = () => {
  let listed = config.apps ?? [];
  if (config.appsFile !== undefined && existsSync(config.appsFile)) {
    listed = JSON.parse(readFileSync(config.appsFile, "utf8"));
  }
  const known = new Set(listed.map((one) => one.bundleId ?? ""));
  const fresh = [...launched.values()].filter(
    (one) => !known.has(one.bundleId ?? ""),
  );
  return [...listed, ...fresh];
};

const appOf = (target) =>
  runningApps().find(
    (one) =>
      (target.bundleId !== undefined &&
        (one.bundleId ?? "") === target.bundleId) ||
      (target.pid !== undefined && one.pid === target.pid),
  );

/**
 * The window a target names, as the README picks one: the window asked for; else the first on
 * the current desktop that is not minimized; else none.
 */
const windowOf = (app, target) =>
  app.windows.find((one) => one.windowId === target.windowId) ??
  (target.windowId === undefined
    ? app.windows.find((one) => !one.minimized && !one.otherSpace)
    : undefined);

const present = (value) => value !== undefined && value !== null;

/** An identity as the helper encodes it: no path or signer when there is neither, the rest null. */
const identityOf = (app, window) => ({
  pid: app.pid,
  bundleId: app.bundleId ?? "",
  name: app.name,
  ...(present(app.path) ? { path: app.path } : {}),
  ...(present(app.signer) ? { signer: app.signer } : {}),
  windowId: window?.windowId ?? null,
  windowTitle: window?.title ?? null,
  bounds: window?.bounds ?? null,
});

/** A window as `apps` encodes it: its title only when it has one. */
const windowEntry = (one) => ({
  windowId: one.windowId,
  ...(present(one.title) ? { title: one.title } : {}),
  minimized: one.minimized,
  otherSpace: one.otherSpace,
  bounds: one.bounds,
});

/** An app as `apps` encodes it. */
const entryOf = (app) => ({
  pid: app.pid,
  bundleId: app.bundleId ?? "",
  name: app.name,
  ...(present(app.path) ? { path: app.path } : {}),
  ...(present(app.signer) ? { signer: app.signer } : {}),
  hidden: app.hidden,
  windows: app.windows.map(windowEntry),
});

/* ----------------------------------------------------------------- answers */

const error = (code, message, hint) => ({
  ok: false,
  error: { code, message, ...(hint === undefined ? {} : { hint }) },
});
const ok = (result) => ({ ok: true, result });

const invalidArgs = (detail) =>
  error("invalid_args", `Invalid or missing argument: ${detail}`);

/** The action log: what was begun and ended under an id, read back for a repeated one. */
const actionLog = () => {
  const file = `${dataDir}/actions.jsonl`;
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((one) => one.trim() !== "")
    .map((one) => JSON.parse(one));
};

/** What an action's verification says, by method. */
const verificationOf = (method, fallback) => ({
  state:
    (typeof config.verification === "string"
      ? config.verification
      : config.verification?.[method]) ?? fallback,
});

/** A chord's key, or nothing when it names modifiers alone or a key the helper does not know. */
const MODIFIERS = new Set([
  "cmd",
  "command",
  "meta",
  "super",
  "ctrl",
  "control",
  "shift",
  "opt",
  "option",
  "alt",
  "fn",
  "function",
]);
const keyOf = (combo) => {
  const parts = combo
    .toLowerCase()
    .split("+")
    .map((one) => one.trim())
    .filter((one) => one !== "");
  const keys = parts.filter((one) => !MODIFIERS.has(one));
  if (keys.length > 1) {
    return `"${combo}" names two keys`;
  }
  if (keys.length === 0) {
    return `"${combo}" has no key, only modifiers`;
  }
  return undefined;
};

/** How many characters a value is, as the helper counts them: by character, not by code unit. */
const characters = (value) => [...String(value)].length;

const perform = (method, params) => {
  if (pause.paused && ACTION_METHODS.has(method)) {
    return error(
      "paused",
      "Computer use is paused.",
      "A person resumes it in Yuki.",
    );
  }
  if (method === "launch") {
    const bundleId = params.bundleId;
    const running = appOf({ bundleId });
    if (running !== undefined) {
      return ok({
        ...identityOf(running, windowOf(running, {})),
        launched: false,
      });
    }
    const installed = new Set([
      ...(config.installed ?? []),
      ...(config.apps ?? []).map((one) => one.bundleId ?? ""),
    ]);
    if (!installed.has(bundleId)) {
      return error("app_not_installed", `${bundleId} is not installed.`);
    }
    const app = config.launched?.[bundleId] ?? {
      pid: 4242,
      bundleId,
      name: bundleId,
      hidden: false,
      windows: [],
    };
    launched.set(bundleId, app);
    return ok({ ...identityOf(app, windowOf(app, {})), launched: true });
  }
  if (method === "click") {
    return ok({
      ref: params.ref,
      delivery: "ax",
      action: "press",
      verification: verificationOf(method, "verified"),
    });
  }
  if (method === "type" || method === "set") {
    const value = method === "type" ? params.text : params.value;
    return ok({
      typed: typeof value === "string" ? characters(value) : 0,
      method: "ax_value",
      verification: verificationOf(method, "landed"),
    });
  }
  if (method === "key") {
    const invalid = keyOf(params.combo);
    if (invalid !== undefined) {
      return invalidArgs(`combo: ${invalid}`);
    }
    if ((config.menus ?? ["cmd+s"]).includes(params.combo)) {
      return ok({ delivery: "menu_ax_press", menuPath: ["File", "Save"] });
    }
    return ok({ delivery: "suppressed" });
  }
  if (method === "scroll") {
    const direction = params.direction ?? "down";
    const action = `AXScroll${direction[0].toUpperCase()}${direction.slice(1)}ByPage`;
    return ok({
      ref: params.ref,
      delivery: "ax",
      action,
      verification: verificationOf(method, "verified"),
    });
  }
  return error("internal", `the fake helper does not know ${method}`);
};

/**
 * An action, under its id: answered from the log when the id came before, as the helper's
 * journal answers it, and done and logged when it is new.
 */
const act = (method, params) => {
  const entries = actionLog();
  const ended = entries.find(
    (one) => one.actionId === params.actionId && one.kind === "end",
  );
  if (ended !== undefined) {
    return ended.failure
      ? error(ended.failure.code, ended.failure.message, ended.failure.hint)
      : ok({ ...ended.result, replayed: true });
  }
  if (
    entries.some(
      (one) => one.actionId === params.actionId && one.kind === "begin",
    )
  ) {
    return error(
      "duplicate_action",
      `Action ${params.actionId} was started earlier and never reported a result. Whether it happened is not known, so it was not run again.`,
      "Read the state to see whether it did.",
    );
  }
  log("actions.jsonl", {
    kind: "begin",
    actionId: params.actionId,
    method,
    at: Date.now(),
  });
  if (config.crashOn === method) {
    process.exit(1);
  }
  // Hung mid-action: begun and never ended, which is what a replay of it will find.
  if ((config.hang ?? []).includes(method)) {
    return undefined;
  }
  const result = perform(method, params);
  log("actions.jsonl", {
    kind: "end",
    actionId: params.actionId,
    method,
    ...(result.ok ? { result: result.result } : { failure: result.error }),
    at: Date.now(),
  });
  return result;
};

/** The window as `state` reads it: the whole tree on a first read, what changed after. */
const stateOf = (app, target, params) => {
  const window = windowOf(app, target);
  if (window === undefined) {
    return error("window_not_found", "no window");
  }
  const shot = params.screenshot === false ? null : screenshotOf;
  const lines = config.tree ?? DEFAULT_TREE;
  const key = `${params.clientId}:${String(app.pid)}:${String(window.windowId)}`;
  const whole = params.full === true || !read.has(key);
  read.add(key);
  return ok({
    pid: app.pid,
    bundleId: app.bundleId ?? "",
    windowId: window.windowId,
    windowTitle: window.title ?? null,
    window: window.bounds,
    axStatus: lines.length === 0 ? "empty_after_wakeup" : "populated",
    tree: whole ? lines.join("\n") : "",
    isDiff: !whole,
    elements: lines.length,
    changed: 0,
    removed: 0,
    unchanged: lines.length,
    coordinateSpace: "window",
    scale: shot === null ? null : shot.width / window.bounds.width,
    screenshot: shot,
  });
};

const answer = (request) => {
  const { method, params = {} } = request;
  const refusal = config.errors?.[method];
  if (refusal !== undefined) {
    return error(
      refusal.code,
      refusal.message ?? "refused by the test",
      refusal.hint,
    );
  }
  if ((config.hang ?? []).includes(method) && !ACTION_METHODS.has(method)) {
    return undefined;
  }
  if ((config.malformed ?? []).includes(method)) {
    return { ok: true, result: "not the shape" };
  }
  switch (method) {
    case "handshake":
      return ok({
        protocol: PROTOCOL,
        version: VERSION,
        platform: "darwin",
        osVersion: OS_VERSION,
        console: ON_CONSOLE,
        locked: LOCKED,
        capabilities,
        permissions,
      });
    case "status":
      return ok({
        console: ON_CONSOLE,
        locked: LOCKED,
        permissions,
        busyApps,
      });
    case "requestPermission":
      permissions = { ...permissions, [params.kind]: true };
      return ok({ permissions });
    case "apps":
      return ok({ apps: runningApps().map((one) => entryOf(one)) });
    case "resolve": {
      const app = appOf(params.target ?? {});
      if (app === undefined) {
        const bundleId = params.target?.bundleId;
        return installed().has(bundleId)
          ? error("app_not_found", `${bundleId} is not running.`)
          : error("app_not_installed", `${bundleId} is not installed.`);
      }
      return ok(identityOf(app, windowOf(app, params.target)));
    }
    case "state": {
      const app = appOf(params.target ?? {});
      if (app === undefined) {
        return error("app_not_found", "no such app");
      }
      return stateOf(app, params.target, params);
    }
    case "pause":
      pause.paused = true;
      return ok({ paused: true });
    case "resume":
      pause.paused = false;
      return ok({ paused: false });
    case "shutdown":
      if (config.ignoreShutdown === true) {
        return undefined;
      }
      return ok({});
    case "launch":
    case "click":
    case "type":
    case "set":
    case "key":
    case "scroll":
      return act(method, params);
    default:
      return invalidArgs(`unknown method "${method}"`);
  }
};

/** The bundle ids that are installed: any the test names, and any that run. */
const installed = () =>
  new Set([
    ...(config.installed ?? []),
    ...runningApps().map((one) => one.bundleId ?? ""),
    ...launched.keys(),
  ]);

if (config.ignoreTerm === true) {
  process.on("SIGTERM", () => {
    log("signals.log", { signal: "SIGTERM", at: Date.now() });
  });
}

const server = createServer((socket) => {
  sockets.add(socket);
  let buffer = "";
  let authed = false;
  socket.setEncoding("utf8");

  /** Answer a request after its delay, as a helper busy with something else would. */
  const answerLater = (request, wait) => {
    inFlight += 1;
    setTimeout(() => {
      inFlight -= 1;
      socket.write(line({ id: request.id, ...answer(request) }));
    }, wait);
  };

  /** What the helper does once an answer is flushed: leave when told to, and shut down. */
  const afterFlushed = (request) => () => {
    if (config.exitAfter !== undefined && answered >= config.exitAfter) {
      socket.end();
      server.close();
      process.exit(0);
    }
    if (request.method === "shutdown") {
      socket.end();
      server.close();
      process.exit(0);
    }
  };

  socket.on("data", (chunk) => {
    buffer += chunk;
    while (true) {
      const end = buffer.indexOf("\n");
      if (end === -1) {
        return;
      }
      const text = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (text.trim() === "") {
        continue;
      }
      wire(text);
      const request = parseJson(text);
      if (request === undefined) {
        socket.write(
          line({ type: "notification", method: "malformed", params: { text } }),
        );
        continue;
      }
      log("requests.log", { ...request, inFlight });
      if (!authed) {
        if (
          request.type === "auth" &&
          request.token === token &&
          config.rejectToken !== true
        ) {
          authed = true;
          socket.write(line({ type: "ready", protocol: PROTOCOL }));
          if (config.notify !== undefined) {
            socket.write(
              line({
                type: "notification",
                method: "permissionsChanged",
                params: { permissions: config.notify },
              }),
            );
          }
        } else {
          socket.write(
            line({
              type: "error",
              error: {
                code: "unauthorized",
                message:
                  "The token is wrong, or the first line was not the auth line.",
              },
            }),
          );
          socket.end();
        }
        continue;
      }
      const wait = delays[request.method];
      if (wait !== undefined) {
        answerLater(request, wait);
        continue;
      }
      const reply = answer(request);
      if (reply === undefined) {
        continue;
      }
      answered += 1;
      // The answer is flushed to the kernel before any exit, or the host would never read it.
      socket.write(line({ id: request.id, ...reply }), afterFlushed(request));
    }
  });
  socket.on("error", () => undefined);
  socket.on("close", () => sockets.delete(socket));
});
server.listen(socketPath, () => {
  if (config.readyFile !== undefined) {
    writeFileSync(config.readyFile, "ready");
  }
});
