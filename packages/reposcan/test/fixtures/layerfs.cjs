#!/usr/bin/env node
// The v2 host CLI contract, using directory copies in place of kernel mounts.
// Git in these directories is real. No home, Store or credentials outside the fixture.
const fs = require("node:fs");
const { join } = require("node:path");
const [family, op, name, arg, ...flags] = process.argv.slice(2);
const root = process.env.LAYERFS_ROOT;
const at = (...names) => join(root, ...names);
const copy = (a, b) => fs.cpSync(a, b, { recursive: true });
const hostMachine = process.platform === "darwin" ? "macos-host" : "linux-host";
const answer = (data) => {
  console.log(JSON.stringify(data));
  process.exit(0);
};
const refuse = (error, message = error) => {
  console.error(JSON.stringify({ error, message }));
  process.exit(125);
};
const machineRecordPath = (machine = hostMachine) =>
  at("home", "machine", machine, "record.json");
const readMachineRecord = (machine = hostMachine) => {
  const file = machineRecordPath(machine);
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, "utf8"));
};
const writeMachineRecord = (data, machine = hostMachine) => {
  const file = machineRecordPath(machine);
  fs.mkdirSync(join(root, "home", "machine", machine), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
};
const listMounted = () => {
  if (!fs.existsSync(root)) return [];
  const items = [];
  for (const file of fs.readdirSync(root)) {
    if (!file.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(at(file), "utf8"));
      if (parsed && typeof parsed.workspace === "string" && parsed.path) {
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
  return rec && Number.isInteger(rec.workspaces) ? rec.workspaces : 16;
};
const daemonAlive = () =>
  listMounted().length > 0 || fs.existsSync(at("daemon-running"));
if (
  !root ||
  !root.match(/yuki-(layer-test|test|remote|ssh)-/) ||
  !process.argv.includes("--json") ||
  !process.env.LAYERFS_CALLER
)
  refuse("InvalidInput");
fs.mkdirSync(root, { recursive: true });
const state = (id) => at(id.replace("host:", "") + ".json");
const load = () =>
  fs.existsSync(state(name))
    ? JSON.parse(fs.readFileSync(state(name)))
    : refuse("NotFound");
const save = ({ path, project, branch }) => {
  fs.rmSync(at(project, branch), { recursive: true, force: true });
  copy(path, at(project, branch));
};
const commit = "a".repeat(64);
switch (family + "." + op) {
  case "home.get":
    answer({
      state: "ready",
      version: fs.existsSync(at("old-version")) ? "2.0.0" : "2.0.1",
    });
  case "home.init":
    fs.mkdirSync(at("home", "machine", hostMachine), { recursive: true });
    if (!fs.existsSync(machineRecordPath())) {
      writeMachineRecord({ v: 1, name: hostMachine, platform: "host" });
    }
    answer({ home: at("home") });
  case "machine.get": {
    if (name !== "linux-host" && name !== "macos-host") refuse("NotFound");
    answer({
      platform: "host",
      state: "ready",
      machine: name,
      sandboxes: fs.existsSync(at("home", "sandbox", "host")) ? ["host"] : [],
    });
  }
  case "machine.update": {
    if (name !== "linux-host" && name !== "macos-host") refuse("NotFound");
    const idx = process.argv.indexOf("--workspaces");
    if (idx < 0) refuse("InvalidInput");
    const raw = Number(process.argv[idx + 1]);
    if (!Number.isInteger(raw) || raw < 1 || raw > 256) refuse("InvalidInput");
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
    answer({
      ok: true,
      outcome: "updated",
      machine: name,
      platform: "host",
      workspaces: null,
    });
  }
  case "sandbox.get": {
    if (name !== "host") refuse("NotFound");
    const mounted = listMounted();
    if (mounted.length === 0 && !fs.existsSync(at("home", "sandbox", "host"))) {
      refuse("NotFound", "no Sandbox named host");
    }
    const max = capacity();
    const alive = daemonAlive();
    answer({
      state: "ready",
      sandbox: "host",
      machine: hostMachine,
      workspace_capacity: max,
      workspaces: mounted.map((item) => ({
        workspace: item.workspace,
        branch: item.branch,
        path: item.path,
        state: "ready",
      })),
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
    if (mounted.length === 0 && !fs.existsSync(at("home", "sandbox", "host"))) {
      refuse("NotFound", "no Sandbox named host");
    }
    answer({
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
    if (!fs.existsSync(at(name))) refuse("NotFound");
    answer({ state: "ready", commit });
  case "store.create":
    fs.mkdirSync(at(name));
    answer({ ok: true });
  case "project.export":
    copy(at(name, flags[flags.indexOf("--branch") + 1]), arg);
    answer({ commit });
  case "project.init":
    copy(arg, at(name, "main"));
    answer({ commit });
  case "project.list": {
    const storeIdx = process.argv.indexOf("--store");
    const store = storeIdx >= 0 ? process.argv[storeIdx + 1] : "tasks";
    const items = fs.existsSync(at(store))
      ? fs.readdirSync(at(store)).map((entry) => ({
          project: store + "/" + entry,
          state: "ready",
          store,
          commit,
        }))
      : [];
    answer({ items });
  }
  case "project.delete": {
    if (!fs.existsSync(at(name))) refuse("NotFound");
    const branches = fs.readdirSync(at(name)).filter((b) => b !== "main");
    if (branches.length > 0) refuse("Busy");
    for (const file of fs.readdirSync(root)) {
      if (!file.endsWith(".json")) continue;
      try {
        const mounted = JSON.parse(fs.readFileSync(at(file), "utf8"));
        if (mounted && mounted.project === name) refuse("Busy");
      } catch {
        // Not a mount record.
      }
    }
    fs.rmSync(at(name), { recursive: true, force: true });
    answer({ ok: true });
  }
  case "branch.fork":
    copy(at(name, "main"), at(name, arg));
    answer({ commit });
  case "branch.remove":
    fs.rmSync(at(name, arg), { recursive: true });
    answer({ ok: true });
  case "workspace.mount": {
    const path = flags[flags.indexOf("--path") + 1];
    const workspace = "host:" + flags[flags.indexOf("--name") + 1];
    if (fs.existsSync(state(workspace))) refuse("Exists");
    if (fs.existsSync(at("fail-mount"))) refuse("Unavailable");
    if (listMounted().length >= capacity()) refuse("Capacity");
    copy(at(name, arg), path);
    fs.mkdirSync(at("home", "sandbox", "host"), { recursive: true });
    fs.writeFileSync(
      state(workspace),
      JSON.stringify({ path, workspace, branch: arg, project: name }),
    );
    answer({ workspace, path });
  }
  case "workspace.status":
    load();
    answer({ changes: [] });
  case "workspace.commit":
    if (
      fs.existsSync(at("retained")) &&
      !fs.existsSync(join(load().path, ".git"))
    )
      refuse("Failed", "teardown custody retained at Requests; do not resend");
    if (fs.existsSync(at("fail-save"))) refuse("Busy");
    save(load());
    answer({ commit });
  case "workspace.unmount": {
    const { path } = load();
    const force = process.argv.includes("--force");
    const discard = process.argv.includes("--discard");
    fs.appendFileSync(
      at("unmounts.log"),
      `${JSON.stringify({ name, force, discard })}\n`,
    );
    if (fs.existsSync(at("retained")))
      refuse("Failed", "teardown custody retained at Requests; do not resend");
    if (!force && fs.existsSync(at("busy"))) refuse("Busy");
    if (!discard && fs.existsSync(at("dirty-on-unmount"))) refuse("Dirty");
    if (fs.existsSync(path)) {
      for (const f of fs.readdirSync(path))
        fs.rmSync(join(path, f), { recursive: true, force: true });
    }
    fs.unlinkSync(state(name));
    answer({ ok: true });
  }
  default:
    refuse("InvalidInput");
}
