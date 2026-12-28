#!/usr/bin/env node
// The v2 host CLI contract, using directory copies in place of kernel mounts.
// Git in these directories is real. No home, Store or credentials outside the fixture.
const fs = require("node:fs");
const paths = require("node:path");

const [family, op, name, arg, ...flags] = process.argv.slice(2);
const root = process.env.LAYERFS_ROOT ?? "";

/** @param {string|undefined} value */
function required(value) {
  if (value === undefined || value === "") {
    return refuse("InvalidInput");
  }
  return value;
}
/** @param {...(string|undefined)} names */
const at = (...names) =>
  paths.join(root, ...names.map((part) => required(part)));
/**
 * @param {string|undefined} a
 * @param {string|undefined} b
 */
function copy(a, b) {
  fs.cpSync(required(a), required(b), { recursive: true });
}
const hostMachine = process.platform === "darwin" ? "macos-host" : "linux-host";
/**
 * @param {unknown} data
 * @returns {never}
 */
function answer(data) {
  console.log(JSON.stringify(data));
  process.exit(0);
}
/**
 * @param {string} error
 * @param {string} [message]
 * @returns {never}
 */
function refuse(error, message = error) {
  console.error(JSON.stringify({ error, message }));
  process.exit(125);
}
/**
 * @param {unknown} value
 * @returns {value is Record<string,unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {string} path
 * @returns {Record<string, unknown>|undefined}
 */
function readObject(path) {
  /** @type {unknown} */
  const parsed = JSON.parse(fs.readFileSync(path, "utf8"));
  return isRecord(parsed) ? parsed : undefined;
}

/** @param {string} file */
function readMount(file) {
  const data = readObject(file);
  if (data === undefined) {
    return undefined;
  }
  const { workspace, path, project, branch } = data;
  if (
    typeof workspace !== "string" ||
    typeof path !== "string" ||
    path === "" ||
    typeof project !== "string" ||
    typeof branch !== "string"
  ) {
    return undefined;
  }
  return { workspace, path, project, branch };
}

const machineRecordPath = (machine = hostMachine) =>
  at("home", "machine", machine, "record.json");
const readMachineRecord = (machine = hostMachine) => {
  const file = machineRecordPath(machine);
  if (!fs.existsSync(file)) {
    return undefined;
  }
  return readObject(file);
};
/**
 * @param {Record<string,unknown>} data
 * @param {string} [machine]
 */
const writeMachineRecord = (data, machine = hostMachine) => {
  const file = machineRecordPath(machine);
  fs.mkdirSync(paths.join(root, "home", "machine", machine), {
    recursive: true,
  });
  fs.writeFileSync(file, JSON.stringify(data));
};
const listMounted = () => {
  if (!fs.existsSync(root)) {
    return [];
  }
  const items = [];
  for (const file of fs.readdirSync(root)) {
    if (!file.endsWith(".json")) {
      continue;
    }
    try {
      const parsed = readMount(at(file));
      if (parsed !== undefined) {
        items.push(parsed);
      }
    } catch {
      // Ignore non-mount JSON files.
    }
  }
  return items;
};
const capacity = () => {
  const rec = readMachineRecord();
  return typeof rec?.workspaces === "number" && Number.isInteger(rec.workspaces)
    ? rec.workspaces
    : 16;
};
const daemonAlive = () =>
  listMounted().length > 0 || fs.existsSync(at("daemon-running"));
if (
  root === "" ||
  !/yuki-(layer-test|test|remote|ssh)-/u.test(root) ||
  !process.argv.includes("--json") ||
  (process.env.LAYERFS_CALLER ?? "") === ""
) {
  refuse("InvalidInput");
}
fs.mkdirSync(root, { recursive: true });
/** @param {string|undefined} id */
const state = (id) => at(`${required(id).replace("host:", "")}.json`);
function load() {
  const file = state(name);
  if (!fs.existsSync(file)) {
    return refuse("NotFound");
  }
  return readMount(file) ?? refuse("InvalidInput");
}
/** @param {ReturnType<typeof load>} record */
function save({ path, project, branch }) {
  fs.rmSync(at(project, branch), { recursive: true, force: true });
  copy(path, at(project, branch));
}

const commit = "a".repeat(64);
function run() {
  switch (`${family}.${op}`) {
    case "home.get":
      return answer({
        state: "ready",
        version: fs.existsSync(at("old-version")) ? "2.0.0" : "2.0.1",
      });
    case "home.init":
      fs.mkdirSync(at("home", "machine", hostMachine), { recursive: true });
      if (!fs.existsSync(machineRecordPath())) {
        writeMachineRecord({ v: 1, name: hostMachine, platform: "host" });
      }
      return answer({ home: at("home") });
    case "machine.get": {
      if (name !== "linux-host" && name !== "macos-host") {
        refuse("NotFound");
      }
      return answer({
        platform: "host",
        state: "ready",
        machine: name,
        sandboxes: fs.existsSync(at("home", "sandbox", "host")) ? ["host"] : [],
      });
    }
    case "machine.update": {
      if (name !== "linux-host" && name !== "macos-host") {
        refuse("NotFound");
      }
      const idx = process.argv.indexOf("--workspaces");
      if (idx === -1) {
        refuse("InvalidInput");
      }
      const raw = Number(process.argv[idx + 1]);
      if (!Number.isInteger(raw) || raw < 1 || raw > 256) {
        refuse("InvalidInput");
      }
      if (daemonAlive()) {
        refuse(
          "InUse",
          `Sandbox host runs on machine ${name}: unmount its Workspaces and wait for its daemons to end once idle`,
        );
      }
      const prev = readMachineRecord(name) ?? {
        v: 1,
        name,
        platform: "host",
      };
      writeMachineRecord({ ...prev, workspaces: raw }, name);
      // LayerFS prints workspaces: null in machine update --detail for host machines.
      return answer({
        ok: true,
        outcome: "updated",
        machine: name,
        platform: "host",
        workspaces: null,
      });
    }
    case "sandbox.get": {
      if (name !== "host") {
        refuse("NotFound");
      }
      const mounted = listMounted();
      if (
        mounted.length === 0 &&
        !fs.existsSync(at("home", "sandbox", "host"))
      ) {
        refuse("NotFound", "no Sandbox named host");
      }
      const max = capacity();
      const alive = daemonAlive();
      const omitNames = fs.existsSync(at("omit-sandbox-workspaces"))
        ? new Set(
            fs
              .readFileSync(at("omit-sandbox-workspaces"), "utf8")
              .split(/\r?\n/u)
              .map((s) => s.trim())
              .filter(Boolean),
          )
        : new Set();
      return answer({
        state: "ready",
        sandbox: "host",
        machine: hostMachine,
        workspace_capacity: max,
        workspaces: mounted
          .filter((item) => !omitNames.has(item.branch))
          .map((item) => {
            if (fs.existsSync(at(`retained-${item.branch}`))) {
              return {
                workspace: item.workspace,
                branch: item.branch,
                path: item.path,
                state: "busy",
                op: { name: "unmount", phase: "closing", started_at: null },
              };
            }
            return {
              workspace: item.workspace,
              branch: item.branch,
              path: item.path,
              state: "ready",
            };
          }),
        daemons: [
          {
            store: "tasks",
            workspaces: max,
            started: true,
            mounted: alive ? mounted.length : null,
            ended: !alive,
          },
        ],
      });
    }
    case "workspace.list": {
      const mounted = listMounted();
      if (
        mounted.length === 0 &&
        !fs.existsSync(at("home", "sandbox", "host"))
      ) {
        refuse("NotFound", "no Sandbox named host");
      }
      return answer({
        items: mounted.map((item) => ({
          workspace: item.workspace,
          branch: item.branch,
          project: item.project,
          path: item.path,
          caller: process.env.LAYERFS_CALLER,
        })),
      });
    }
    case "store.get":
    case "project.get":
      if (!fs.existsSync(at(name))) {
        refuse("NotFound");
      }
      return answer({ state: "ready", commit });
    case "store.create":
      fs.mkdirSync(at(name));
      return answer({ ok: true });
    case "project.export":
      copy(at(name, flags[flags.indexOf("--branch") + 1]), arg);
      return answer({ commit });
    case "project.init":
      copy(arg, at(name, "main"));
      return answer({ commit });
    case "project.list": {
      const storeIdx = process.argv.indexOf("--store");
      const store =
        storeIdx !== -1 ? required(process.argv[storeIdx + 1]) : "tasks";
      const items = fs.existsSync(at(store))
        ? fs.readdirSync(at(store)).map((entry) => ({
            project: `${store}/${entry}`,
            state: "ready",
            store,
            commit,
          }))
        : [];
      return answer({ items });
    }
    case "project.delete": {
      if (!fs.existsSync(at(name))) {
        refuse("NotFound");
      }
      const branches = fs.readdirSync(at(name)).filter((b) => b !== "main");
      if (branches.length > 0) {
        refuse("Busy");
      }
      for (const file of fs.readdirSync(root)) {
        if (!file.endsWith(".json")) {
          continue;
        }
        try {
          const mounted = readObject(at(file));
          if (mounted !== undefined && mounted.project === name) {
            refuse("Busy");
          }
        } catch {
          // Not a mount record.
        }
      }
      fs.rmSync(at(name), { recursive: true, force: true });
      return answer({ ok: true });
    }
    case "branch.fork":
      copy(at(name, "main"), at(name, arg));
      return answer({ commit });
    case "branch.remove":
      fs.rmSync(at(name, arg), { recursive: true });
      return answer({ ok: true });
    case "workspace.mount": {
      const path = required(flags[flags.indexOf("--path") + 1]);
      const workspace = `host:${required(flags[flags.indexOf("--name") + 1])}`;
      if (fs.existsSync(state(workspace))) {
        refuse("Exists");
      }
      if (fs.existsSync(at("fail-mount"))) {
        refuse("Unavailable");
      }
      if (listMounted().length >= capacity()) {
        refuse("Capacity");
      }
      copy(at(name, arg), path);
      fs.mkdirSync(at("home", "sandbox", "host"), { recursive: true });
      fs.writeFileSync(
        state(workspace),
        JSON.stringify({ path, workspace, branch: arg, project: name }),
      );
      return answer({ workspace, path });
    }
    case "workspace.status":
      load();
      return answer({ changes: [] });
    case "workspace.commit":
      if (
        fs.existsSync(at("retained")) &&
        !fs.existsSync(paths.join(load().path, ".git"))
      ) {
        refuse(
          "Failed",
          "teardown custody retained at Requests; do not resend",
        );
      }
      if (fs.existsSync(at("fail-save"))) {
        refuse("Busy");
      }
      save(load());
      return answer({ commit });
    case "workspace.unmount": {
      const { path, branch } = load();
      const force = process.argv.includes("--force");
      const discard = process.argv.includes("--discard");
      fs.appendFileSync(
        at("unmounts.log"),
        `${JSON.stringify({ name, force, discard })}\n`,
      );
      if (
        fs.existsSync(at("retained")) ||
        fs.existsSync(at(`retained-${branch}`))
      ) {
        refuse(
          "Failed",
          "teardown custody retained at Requests; do not resend",
        );
      }
      if (
        !force &&
        (fs.existsSync(at("busy")) || fs.existsSync(at(`busy-${branch}`)))
      ) {
        refuse("Busy");
      }
      if (!discard && fs.existsSync(at("dirty-on-unmount"))) {
        refuse("Dirty");
      }
      if (fs.existsSync(path)) {
        for (const f of fs.readdirSync(path)) {
          fs.rmSync(paths.join(path, f), { recursive: true, force: true });
        }
      }
      fs.unlinkSync(state(name));
      return answer({ ok: true });
    }
    default:
      return refuse("InvalidInput");
  }
}
run();
