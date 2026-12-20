#!/usr/bin/env node
// The v2 host CLI contract, using directory copies in place of kernel mounts.
// Git in these directories is real. No home, Store or credentials outside the fixture.
const fs = require("node:fs");
const { join } = require("node:path");
const [family, op, name, arg, ...flags] = process.argv.slice(2);
const root = process.env.LAYERFS_ROOT;
const at = (...names) => join(root, ...names);
const copy = (a, b) => fs.cpSync(a, b, { recursive: true });
const answer = (data) => {
  console.log(JSON.stringify(data));
  process.exit(0);
};
const refuse = (error) => {
  console.error(JSON.stringify({ error, message: error }));
  process.exit(125);
};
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
    answer({ state: "ready", version: "2.0.0" });
  case "home.init":
    answer({ home: root });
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
    copy(at(name, arg), path);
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
    if (fs.existsSync(at("fail-save"))) refuse("Busy");
    save(load());
    answer({ commit });
  case "workspace.unmount": {
    const { path } = load();
    if (fs.existsSync(at("busy"))) refuse("Busy");
    for (const f of fs.readdirSync(path))
      fs.rmSync(join(path, f), { recursive: true, force: true });
    fs.unlinkSync(state(name));
    answer({ ok: true });
  }
  default:
    refuse("InvalidInput");
}
