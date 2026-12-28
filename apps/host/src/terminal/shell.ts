/**
 * The shell a person's terminal starts, and the environment it starts with.
 *
 * A terminal is for a person at a keyboard, so it runs the shell the person logs in with, as a
 * login shell: the profile then sets PATH and everything else the way a new terminal window
 * would. This is deliberately not the shell the host runs its own scripts with — those want
 * one known shell everywhere.
 *
 * The choice, in order: `YUKI_TERMINAL_SHELL` (a full path), `$SHELL`, the account's login
 * shell from the user database, then the usual suspects (zsh, bash, /bin/sh). An account whose
 * shell is nologin or false is skipped — that account cannot hold a terminal.
 *
 * The environment is whittled down to what a login starts from. Whatever the host itself was
 * started with beyond that — its own settings, tokens a service was handed — is not the
 * person's environment and does not leak into the terminal.
 */
import { execFileSync } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, win32 } from "node:path";
import process from "node:process";

export interface TerminalShell {
  file: string;
  args: string[];
  env: Record<string, string>;
}

/** What the choice below looks at; a test hands in its own. */
export interface ShellProbe {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  /** The account's login shell, when the system can say one. */
  loginShell: () => string | undefined;
  /** Whether this file can be executed. */
  runnable: (path: string) => boolean;
}

function executable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    if (process.platform === "win32") {
      return true;
    }
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The account's login shell, asked of the user database rather than of `$SHELL`: a service
 * does not have the person's `$SHELL`, and `os.userInfo().shell` answers from it.
 *
 * Linux asks NSS first (`getent passwd`, so LDAP and systemd-homed accounts are found) and
 * falls back to `/etc/passwd`; macOS asks the directory service (`dscl`).
 */
export function accountShell(
  platform: NodeJS.Platform = process.platform,
  run: (file: string, args: string[]) => string = (file, args) =>
    execFileSync(file, args, { encoding: "utf8", timeout: 3000 }),
  passwd: () => string = () => readFileSync("/etc/passwd", "utf8"),
): string | undefined {
  if (platform === "win32") {
    return undefined;
  }
  const { uid, username } = userInfo();
  const shellIn = (line: string | undefined): string | undefined => {
    const shell = line?.trim().split(":")[6];
    return shell === undefined || shell === "" ? undefined : shell;
  };
  if (platform === "darwin") {
    try {
      const answer = run("dscl", [
        ".",
        "-read",
        `/Users/${username}`,
        "UserShell",
      ]);
      const found = /UserShell:\s*(\S+)/u.exec(answer);
      if (found?.[1] !== undefined) {
        return found[1];
      }
    } catch {
      // No directory service to ask: the fallbacks below decide.
    }
    return undefined;
  }
  try {
    const shell = shellIn(run("getent", ["passwd", String(uid)]));
    if (shell !== undefined) {
      return shell;
    }
  } catch {
    // No getent on a minimal image: read the file.
  }
  try {
    return shellIn(
      passwd()
        .split("\n")
        .find((line) => line.split(":")[2] === String(uid)),
    );
  } catch {
    return undefined;
  }
}

/** The probe the choice reads, with the environment it reads it from. */
export function shellProbe(
  env: Readonly<Record<string, string | undefined>>,
): ShellProbe {
  return {
    platform: process.platform,
    env,
    loginShell: () => accountShell(),
    runnable: executable,
  };
}

export const localShellProbe: ShellProbe = shellProbe(process.env);

/** The variables a POSIX login starts from; the profile does the rest. */
const LOGIN_KEEPS: readonly string[] = [
  "HOME",
  "USER",
  "LOGNAME",
  "PATH",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "SSH_AUTH_SOCK",
];
const LOGIN_PREFIXES: readonly string[] = ["LC_", "XDG_"];

// Windows environment keys are case-insensitive. Keep only the standard
// interactive profile and executable lookup paths, including for ssh.exe.
const WINDOWS_KEEPS = new Set([
  ...LOGIN_KEEPS,
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "USERNAME",
  "USERDOMAIN",
  "HOMEDRIVE",
  "HOMEPATH",
  "TEMP",
  "TMP",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PSMODULEPATH",
]);

/** The login variables of `source`, and nothing else of it. */
export function keptEnvironment(
  source: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== "string") {
      continue;
    }
    if (platform === "win32") {
      const name = key.toUpperCase();
      if (WINDOWS_KEEPS.has(name)) {
        env[name] = value;
      }
      continue;
    }
    if (
      LOGIN_KEEPS.includes(key) ||
      LOGIN_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      env[key] = value;
    }
  }
  return env;
}

/** Candidate shells once `$SHELL` and the account's own have been ruled out. */
const KNOWN_SHELLS: readonly string[] = [
  "/bin/zsh",
  "/usr/bin/zsh",
  "/usr/local/bin/zsh",
  "/opt/homebrew/bin/zsh",
  "/bin/bash",
  "/usr/bin/bash",
  "/usr/local/bin/bash",
  "/opt/homebrew/bin/bash",
  "/bin/sh",
];

/** The shell a terminal on this machine starts, with its arguments and environment. */
export function findShell(probe: ShellProbe = localShellProbe): TerminalShell {
  const override = probe.env.YUKI_TERMINAL_SHELL;
  const env = keptEnvironment(probe.env, probe.platform);
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  if (probe.platform === "win32") {
    const system = win32.join(
      env.SYSTEMROOT ?? String.raw`C:\Windows`,
      "System32",
    );
    const shell = [override, env.COMSPEC, win32.join(system, "cmd.exe")].find(
      (path): path is string =>
        path !== undefined && win32.isAbsolute(path) && probe.runnable(path),
    );
    if (shell === undefined) {
      throw new Error("no runnable Windows terminal shell");
    }
    const args = /^(?:powershell|pwsh)\.exe$/iu.test(win32.basename(shell))
      ? ["-NoLogo"]
      : [];
    return { file: shell, args, env };
  }
  const candidates = [
    ...(override !== undefined && override !== "" ? [override] : []),
    probe.env.SHELL,
    probe.loginShell(),
    ...KNOWN_SHELLS,
  ].filter(
    (path): path is string =>
      typeof path === "string" &&
      isAbsolute(path) &&
      !path.endsWith("/nologin") &&
      !path.endsWith("/false"),
  );
  const file = candidates.find((path) => probe.runnable(path)) ?? "/bin/sh";
  env.SHELL = file;
  env.PATH ??= "/usr/local/bin:/usr/bin:/bin";
  return { file, args: loginArgs(file), env };
}

/** How each known shell is started as a login shell, by the name it is called. */
function loginArgs(file: string): string[] {
  const name = (file.split(/[\\/]/u).at(-1) ?? file).toLowerCase();
  if (name === "pwsh" || name === "powershell") {
    return ["-NoLogo"];
  }
  if (name === "cmd") {
    return [];
  }
  // zsh, bash, dash, fish and ksh all take `-l` for a login shell.
  return ["-l"];
}
