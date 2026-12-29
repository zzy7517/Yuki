/** Install the checkout's Linux user service. SSH only runs the two fixed IPC verbs. */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import process from "node:process";

const script = import.meta.filename;
const checkout = resolve(import.meta.dirname, "..");
const data = join(homedir(), ".yuki-devbox");
const socketPath = join(data, "host.sock");
const name = "yuki-devbox.service";
const service = join(
  process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
  "systemd/user",
  name,
);
const launcher = join(homedir(), ".local/bin/yuki-devbox");
const marker = "# Managed by Yuki Devbox";
const quote = (s) => `'${s.replaceAll("'", String.raw`'\''`)}'`;
const unitValue = (s) => {
  if (/[\r\n]/u.test(s)) {
    throw new Error("Unsupported newline in service path");
  }
  const escaped = s
    .replaceAll("%", "%%")
    .replaceAll(/["\\]/gu, (c) => String.fromCodePoint(92) + c);
  return `"${escaped}"`;
};

function run(program, ...args) {
  const result = spawnSync(program, args, { stdio: "inherit" });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${program} failed`);
  }
}

function checkOwned(path) {
  if (
    existsSync(path) &&
    !readFileSync(path, "utf8").split("\n").slice(0, 2).includes(marker)
  ) {
    throw new Error(`Refusing to replace an unmanaged file at ${path}`);
  }
}

function replace(path, text) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}`;
  writeFileSync(tmp, text, {
    mode: path === launcher ? 0o700 : 0o600,
    flag: "wx",
  });
  renameSync(tmp, path);
}

function install() {
  if (!existsSync(join(checkout, "apps/host/node_modules/tsx"))) {
    throw new Error("Run pnpm install first");
  }
  checkOwned(launcher);
  checkOwned(service);
  const exec = [
    process.execPath,
    "--import",
    "tsx",
    "src/main.ts",
    "--devbox",
    "--port",
    "0",
    "--data-dir",
    data,
  ]
    .map((value) => unitValue(value).replaceAll("$", "$$$$"))
    .join(" ");
  const path = [
    ...new Set([
      dirname(process.execPath),
      join(homedir(), ".local/bin"),
      ...(process.env.PATH ?? "")
        .split(":")
        .filter((part) => part.startsWith("/")),
    ]),
  ].join(":");
  const unit = [
    marker,
    "[Unit]",
    "Description=Yuki Devbox Host",
    "[Service]",
    "Type=simple",
    "UMask=0077",
    `WorkingDirectory=${join(checkout, "apps/host").replaceAll("%", "%%")}`,
    `Environment=${unitValue(`PATH=${path}`)}`,
    `ExecStart=${exec}`,
    "Restart=on-failure",
    "RestartSec=5",
    "TimeoutStopSec=45",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  replace(
    launcher,
    `#!/bin/sh\n${marker}\nexec ${quote(process.execPath)} ${quote(
      script,
    )} "$@"\n`,
  );
  replace(service, unit);
  run("systemctl", "--user", "daemon-reload");
  run("systemctl", "--user", "enable", name);
  run("systemctl", "--user", "restart", name);
  const linger = spawnSync(
    "loginctl",
    ["show-user", String(process.getuid()), "-p", "Linger", "--value"],
    { encoding: "utf8" },
  );
  if (linger.stdout?.trim() !== "yes") {
    console.warn(
      "User lingering not confirmed. To keep the Host after logout, run loginctl enable-linger for this account.",
    );
  }
}

function fail(error) {
  console.error(error.message);
  process.exitCode = 1;
}

function main(verb) {
  if (process.platform !== "linux") {
    throw new Error("Devbox service requires Linux");
  }
  switch (verb) {
    case "install":
      install();
      return;
    case "status":
      run("systemctl", "--user", "status", name, "--no-pager");
      return;
    case "logs":
      run("journalctl", "--user", "-u", name, "-n", "100", "--no-pager");
      return;
    case "uninstall":
      checkOwned(service);
      checkOwned(launcher);
      if (existsSync(service)) {
        run("systemctl", "--user", "disable", "--now", name);
        unlinkSync(service);
        run("systemctl", "--user", "daemon-reload");
      }
      if (existsSync(launcher)) {
        unlinkSync(launcher);
      }
      return;
    case "relay":
    case "pair":
    case "offer": {
      const headers = {};
      const paths = { offer: "/pair", pair: "/phone", relay: "/relay" };
      if (verb === "relay") {
        const url = new URL(process.argv[3]);
        if (
          url.protocol !== "wss:" ||
          url.username ||
          url.password ||
          url.pathname !== "/" ||
          url.search ||
          url.hash ||
          process.stdin.isTTY
        ) {
          throw new Error(
            "Supply a wss:// relay origin and pipe its join secret on stdin",
          );
        }
        const secret = readFileSync(0, "utf8").trim();
        if (!secret || !/^[!-~]{1,4096}$/u.test(secret)) {
          throw new Error("Invalid join secret");
        }
        headers.authorization = `Bearer ${secret}`;
        headers["x-yuki-relay"] = url.origin;
      }
      const req = request(
        {
          socketPath,
          method: "POST",
          path: paths[verb],
          headers,
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            fail(
              new Error("Devbox request refused. Check Host and relay status."),
            );
            return;
          }
          res.pipe(process.stdout);
        },
      );
      req.on("error", fail);
      req.setTimeout(5000, () =>
        req.destroy(new Error("Devbox did not answer")),
      );
      req.end();
      return;
    }
    case "connect": {
      const socket = connect(socketPath);
      socket.on("error", fail);
      socket.on("close", () => process.stdin.destroy());
      process.stdout.on("error", () => socket.destroy());
      process.stdin.on("error", () => socket.destroy());
      process.stdin.pipe(socket).pipe(process.stdout);
      return;
    }
    default:
      throw new Error(
        "Usage: pnpm devbox install|status|logs|relay|pair|uninstall",
      );
  }
}
try {
  main(process.argv[2]);
} catch (error) {
  fail(error);
}
