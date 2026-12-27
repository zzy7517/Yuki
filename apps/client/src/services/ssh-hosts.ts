import type {
  SshConnectionStatus,
  SshCredentialPrompt,
  SshFailure,
  SshHostView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { effect } from "nsh";
import { shownWhile } from "../ui/pending";
import { localizedText, uiText } from "../i18n";
import { follow, useHost } from "./host";
import { problemText } from "./problem-text";

/**
 * The SSH hosts the host has (`sshHosts.list`, sent with its `hello`): a computer reached with
 * `ssh`, whose folders can be walked and added as projects. None for a host without
 * `sshHosts.add`, which is how a page knows not to offer them.
 */
export function useSshHosts(): () => SshHostView[] {
  const host = useHost();
  follow(() =>
    host.can("sshHosts.add") || host.can("sshHosts.details")
      ? "sshHosts"
      : undefined,
  );
  return () => host.list<SshHostView>("sshHosts");
}

/**
 * Whether the host keeps a connection to each SSH host (`sshHosts.connect`), as orca does, or
 * reaches one for a command at a time (the second phase's). On the latter nothing here has a
 * connection to show or to bring up, and a page falls back to "Test connection".
 */
export function useSshConnections(): () => boolean {
  const host = useHost();
  return () => host.can("sshHosts.connect");
}

/** The word ssh is waiting for (`sshHosts.prompt`), on a host that keeps connections; else nothing. */
export function useSshPrompt(): () => SshCredentialPrompt | undefined {
  const host = useHost();
  return () =>
    host.section<SshCredentialPrompt | null>("sshHosts", "prompt") ?? undefined;
}

/** A colour of a status dot, as the palette has it. */
export type SshTone = "green" | "warning" | "red";

/** What a row says of an SSH host's connection, and what its button does. */
interface SshStatus {
  /** The status word; nothing while the host is simply not connected (orca draws none). */
  word: string | undefined;
  tone: SshTone | undefined;
  /** What the row's button does; `none` where the host keeps no connection to bring up. */
  verb:
    | "connect"
    | "reconnect"
    | "retry"
    | "connecting"
    | "disconnect"
    /** The host's key changed: trying again would come to the same end, so the row opens the Details, where the way to forget the old key is. */
    | "details"
    | "none";
  /** A folder can be asked of the host now: it is up, or reached whenever it is asked. */
  ready: boolean;
}

/**
 * Whether an SSH host's connection never went through: it stands as being tried again, or given
 * up, without having stood once. The program's own report (`remote`) is missing both then and
 * when the program never started on a machine the connection had already reached. A home or a
 * system means the machine was asked and answered, so a later drop is a reconnect, not a first
 * try. Nothing is "re-" about a first connection that fails: it is being made, again.
 */
export const sshNeverUp = (host: SshHostView): boolean =>
  host.connection != null &&
  host.connection.remote === null &&
  host.home == null &&
  host.os == null;

/** The status word of a standing connection, as a row says it; a host not connected has none. */
function statusWord(host: SshHostView): string | undefined {
  const status = host.connection?.status ?? "disconnected";
  switch (status) {
    case "connected":
      return uiText("sshStatusConnected");
    case "connecting":
      return uiText("sshStatusConnecting");
    case "deploying":
      return uiText("sshStatusDeploying");
    case "reconnecting":
      return sshNeverUp(host)
        ? uiText("sshStatusConnecting")
        : uiText("sshStatusReconnecting");
    case "auth-failed":
      return uiText("sshStatusAuthFailed");
    case "reconnection-failed":
      return sshNeverUp(host)
        ? uiText("sshStatusConnectFailed")
        : uiText("sshStatusReconnectFailed");
    case "error":
      return uiText("sshStatusError");
    default:
      return undefined;
  }
}

/** What each status comes to for a row: its dot's colour, what its button does, whether the host can be asked for a folder. */
const standing: Record<
  SshConnectionStatus,
  [SshTone | undefined, SshStatus["verb"], boolean]
> = {
  disconnected: [undefined, "connect", false],
  connecting: ["warning", "connecting", false],
  deploying: ["warning", "connecting", false],
  connected: ["green", "disconnect", true],
  reconnecting: ["warning", "connecting", false],
  "auth-failed": ["red", "reconnect", false],
  "reconnection-failed": ["red", "retry", false],
  error: ["red", "retry", false],
};

/**
 * How an SSH host's connection stands (after orca's `SshTargetCard` and
 * `ssh-connect-verb`): a refused sign-in is "connected" again, a failure that gave up is
 * retried, a host being brought up shows no button to press, and one that is simply not
 * connected shows no status at all. A connection missing from a host that keeps them is one
 * that is not up.
 */
export function sshStatus(host: SshHostView, keeps: boolean): SshStatus {
  if (!keeps) {
    // Reached for a command at a time: what the last connection came to, as before.
    const test = sshTestStatus(host);
    return {
      word: test.label,
      tone:
        test.tone === "ok"
          ? "green"
          : test.tone === "failed"
            ? "red"
            : undefined,
      verb: "none",
      ready: true,
    };
  }
  const status = host.connection?.status ?? "disconnected";
  const [tone, stood, ready] = standing[status];
  const verb =
    stood === "retry" && host.connection?.failure?.kind === "host-key"
      ? "details"
      : stood;
  return { word: statusWord(host), tone, verb, ready };
}

/** Whether the host is bringing its connection up: signing in, putting its program there, or trying again after the connection dropped. */
export const sshSettling = (host: SshHostView): boolean => {
  const status = host.connection?.status;
  return (
    status === "connecting" ||
    status === "deploying" ||
    status === "reconnecting"
  );
};

/**
 * The host as a row or a panel says of it (DESIGN §12, a wait matched to its length). While
 * its connection is being brought up, and that has not lasted `motion.reveal` yet, the host as
 * it stood before, so a connection that comes up at once never flashes "Connecting…", its dot
 * and its notes; from then on the host as it is. What has to be at once (a button disabled)
 * reads the host itself, not this. `underway` says whether the connection is being brought up;
 * a page that started one itself adds its own word to it, as the host has not said so yet.
 * `host` is the host as it is said to stand; `saying`, whether its being brought up is said yet.
 */
export function useSshSaid(
  host: () => SshHostView,
  underway: () => boolean = () => sshSettling(host()),
): { host: () => SshHostView; saying: () => boolean } {
  const shown = shownWhile(underway);
  // The host as it stood before the connection was brought up: a row that arrives while one is
  // has nothing earlier to stand in, and says what is being done at once.
  let stood = host();
  effect(() => {
    const now = host();
    if (!underway()) {
      stood = now;
    }
  });
  const saying = (): boolean => underway() && shown();
  return { host: () => (underway() && !shown() ? stood : host()), saying };
}

/** What the row's button is called for what it does. */
export function sshVerbLabel(verb: SshStatus["verb"]): string {
  switch (verb) {
    case "connect":
      return uiText("connect");
    case "reconnect":
      return uiText("sshReconnect");
    case "retry":
      return uiText("sshRetry");
    case "connecting":
      return uiText("sshConnecting");
    case "details":
      return uiText("sshDetails");
    default:
      return uiText("sshDisconnect");
  }
}

/** What is being done to bring a connection up, in the host's own stage. */
function sshStageLine(
  stage: NonNullable<SshHostView["connection"]>["stage"],
  name: string,
): string | undefined {
  switch (stage) {
    case "probing":
      return uiText("sshStageProbing", { name });
    case "uploading":
      return uiText("sshStageUploading", { name });
    case "updating":
      return uiText("sshStageUpdating", { name });
    case "starting":
      return uiText("sshStageStarting", { name });
    case "connecting":
      return uiText("sshStageJoining", { name });
    default:
      return undefined;
  }
}

/**
 * The lines said under an SSH host's name while its connection is being brought up (the stage
 * it is on, and what that means) or tried again after it dropped. Nothing else has any.
 */
export function sshConnectionNotes(host: SshHostView): string[] {
  const now = host.connection;
  if (!now) {
    return [];
  }
  const out: string[] = [];
  if (now.status === "deploying" || now.status === "connecting") {
    const stage = sshStageLine(now.stage, host.name);
    if (stage !== undefined) {
      out.push(stage);
    }
    out.push(uiText("sshStageNote", { name: host.name }));
  }
  if (now.status === "reconnecting") {
    out.push(
      sshNeverUp(host)
        ? uiText("sshFirstTryNote", { n: now.attempts })
        : uiText("sshConnectingNote"),
    );
  }
  return out;
}

/** Whether an SSH host's standing connection is up. */
export const sshUp = (host: SshHostView): boolean =>
  host.connection?.status === "connected";

/** How the remote program stands on a connected host, as a row says of it. */
interface SshProgramNote {
  tone: "warning" | "muted";
  /** Yuki's own sentence; what came of it is the host's, under it. */
  title: string;
  failure: SshFailure | null;
}

/**
 * What a row adds of the remote program on a connected SSH host: that it did not start there
 * (the machine can be browsed, but nothing runs on it), with the host's own sentence of why and
 * what to do; or that an older one is still running there until its tasks finish. Nothing when
 * it runs, when the host puts no program anywhere, or before it is connected.
 */
export function sshProgram(host: SshHostView): SshProgramNote | undefined {
  const program = host.connection?.program;
  if (!program || program.status === "running") {
    return undefined;
  }
  return program.status === "failed"
    ? {
        tone: "warning",
        title: uiText("sshProgramFailed"),
        failure: program.failure,
      }
    : { tone: "muted", title: uiText("sshProgramUpdate"), failure: null };
}

/** What the picker says under a connected host's name of its remote program; nothing when it runs. */
export function sshProgramDetail(host: SshHostView): string | undefined {
  const program = host.connection?.program;
  if (!program || program.status === "running") {
    return undefined;
  }
  return program.status === "failed"
    ? uiText("sshProgramFailedShort")
    : uiText("sshProgramUpdateShort");
}

/** What a person types for a host, read as orca's form reads it (`ssh-target-draft.ts`). */
interface SshTarget {
  host: string;
  username?: string;
  port?: number;
}

/**
 * `server`, `user@server`, `user@server:2222`, `ssh://user@server:2222/`, an IPv6 address in
 * brackets: the host, the user when one is said, the port when one is said. Null when nothing
 * is typed or no port that is one came with it; what was typed is then sent as it is, for the
 * host to refuse in its own words. After orca's `parseSshHostInput` and
 * the fields that were left as they were.
 */
export function parseSshTarget(raw: string): SshTarget | null {
  const input = raw.trim();
  if (input === "") {
    return null;
  }
  let rest = input;
  let username: string | undefined;
  if (/^ssh:\/\//iu.test(input)) {
    try {
      const url = new URL(input);
      if (url.protocol !== "ssh:" || !url.hostname) {
        return null;
      }
      const port = url.port === "" ? undefined : Number(url.port);
      if (port !== undefined && !Number.isInteger(port)) {
        return null;
      }
      return {
        host: url.hostname.replaceAll(/^\[|\]$/gu, ""),
        ...(url.username === ""
          ? {}
          : { username: decodeURIComponent(url.username) }),
        ...(port === undefined ? {} : { port }),
      };
    } catch {
      return null;
    }
  }
  const at = rest.lastIndexOf("@");
  if (at > 0) {
    username = rest.slice(0, at).trim();
    rest = rest.slice(at + 1).trim();
  }
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/u.exec(rest);
  if (match === null) {
    return null;
  }
  const host = match[1].replaceAll(/^\[|\]$/gu, "");
  const port = match[2] === undefined ? undefined : Number(match[2]);
  if (port !== undefined && !(port >= 1 && port <= 65_535)) {
    return null;
  }
  return {
    host,
    ...(username === undefined || username === "" ? {} : { username }),
    ...(port === undefined ? {} : { port }),
  };
}

/** The port ssh connects on when none is said. */
export const DEFAULT_PORT = 22;

/** `user@host:port`, the port left out when it is the usual one. */
export function sshAddress(host: {
  host: string;
  port: number;
  username?: string | null;
}): string {
  const who =
    host.username !== undefined &&
    host.username !== null &&
    host.username !== ""
      ? `${host.username}@`
      : "";
  return `${who}${host.host}${host.port === DEFAULT_PORT ? "" : `:${host.port}`}`;
}

/** The host a machine is, when it is one of these (a project's or a place's `machineId`). */
export function sshHostOf(
  hosts: readonly SshHostView[],
  machineId: string | null | undefined,
): SshHostView | undefined {
  return machineId === null || machineId === undefined
    ? undefined
    : hosts.find((one) => one.machineId === machineId);
}

/** What the last connection said: `untested`, `ok`, or `failed`. */
type SshTestTone = "untested" | "ok" | "failed";

/** What the last connection said, as a row's status lane shows it. */
function sshTestStatus(host: SshHostView): {
  label: string;
  tone: SshTestTone;
  at: number | undefined;
} {
  const test = host.lastTest;
  if (test === null) {
    return {
      label: localizedText("Not tested", "未测试"),
      tone: "untested",
      at: undefined,
    };
  }
  return test.ok
    ? { label: localizedText("Connected", "已连接"), tone: "ok", at: test.at }
    : {
        label: localizedText("Failed", "连接失败"),
        tone: "failed",
        at: test.at,
      };
}

/**
 * Why the host refused an SSH host, in the user's words: by the code it sent, each is said in
 * the interface's language; a connection's failure is the host's own two sentences (English).
 * A host not taken (`host_invalid`) is the host's own sentence too: it says which field, and
 * what is wrong with it (a space or a control character in the user or the jump host, a proxy
 * command beside a jump host), as no field of the form is marked.
 */
export function sshFailure(problem: unknown): string {
  const code = problem instanceof WireError ? problem.problem?.code : undefined;
  switch (code) {
    case "host_required":
      return localizedText(
        "Enter a host name or an ssh config alias.",
        "请输入主机名或 ssh config 里的别名。",
      );
    case "port_invalid":
      return localizedText(
        "The port is a number from 1 to 65535.",
        "端口是 1 到 65535 之间的数字。",
      );
    case "identity_invalid":
      return localizedText(
        "The identity file is an absolute path.",
        "identity file 要写绝对路径。",
      );
    case "identity_missing":
      return localizedText(
        "There is no file at that path on this machine.",
        "这台机器上没有这个文件。",
      );
    case "host_exists":
      return localizedText(
        "Another SSH host reaches that computer, port and user already.",
        "已经有一台 SSH 主机用的是这个地址、端口和用户。",
      );
    case "unknown_alias":
      return localizedText(
        "~/.ssh/config has no host with that alias.",
        "~/.ssh/config 里没有这个别名。",
      );
    case "config_unresolved":
      return localizedText(
        "ssh could not read its configuration for that alias.",
        "ssh 读不出这个别名的配置。",
      );
    default:
      // A connection that did not hold (`ssh_failed`), a host that is not there, a project on a
      // host: the host's own sentence, written for a page to show.
      return problemText(problem);
  }
}
