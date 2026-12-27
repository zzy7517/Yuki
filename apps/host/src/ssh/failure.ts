/*
 * Why a connection to an SSH host failed, in words, and what to do about it.
 *
 * The kinds are orca's (stablyai/orca, MIT, at the commit in `scripts/vendor/ORCA_COMMIT`; its
 * notice is kept whole in `scripts/vendor/orca-LICENSE`): the table of
 * `src/main/ssh/connection/ssh-connect-failure-next-step.ts` (host key, sign-in, refused, name,
 * unreachable, timeout), and the patterns `ssh-reconnect-error-classification.ts` reads ssh's
 * own words by (`isAuthError`, and the network fragments). Changed: orca has a kind of its own
 * for a passphrase it could not unlock (ssh2's error); with the system `ssh` a word of the user
 * is asked through the askpass helper (`ssh/askpass.ts`), and a word declined is told apart from
 * a sign-in refused by the host, though both end the attempt as a refused sign-in and neither is
 * tried again; what ssh says is OpenSSH's stderr rather than ssh2's errors, so OpenSSH's own
 * sentences are what are read, and a key ssh could not load is the sign-in's too; and the
 * sentences are this host's, written for a page to show (`SshFailure`): one line, no code, no
 * path at the start, under 240 characters.
 *
 * A host's key not known is taken and remembered now (`ssh/knownhosts.ts`), so the host-key
 * failure is a key that changed; its step names the remedy orca's does (`ssh-keygen -R`) and
 * says which file has the old key, as OpenSSH's own warning tells of it. And a connection that
 * was up and ended is told apart from one that never was (`failureOfDrop`).
 */
import type { SshFailure, SshFailureKind } from "@yuki/client-contracts";
import { Refusal } from "@yuki/host-core/wire";

/**
 * A host that could not be reached, as a call says it: the code a page knows (`ssh_failed`),
 * the sentence and the step as the message and the detail, and the failure whole.
 */
export class SshRefused extends Refusal {
  readonly failure: SshFailure;
  /** Whether trying again may mend it: false of a sign-in refused, a key changed, and what no try would change (`ssh/connection.ts`). */
  readonly retry: boolean;
  constructor(failure: SshFailure, retry = true) {
    const detail = `${failure.text} ${failure.next}`;
    super("ssh_failed", detail, { detail, kind: failure.kind });
    this.failure = failure;
    this.retry = retry;
  }
}

/** The step to take for each kind, as the host says it. */
const NEXT: Record<SshFailureKind, string> = {
  // A key that changed or one refused: `changedKeyFailure` and `unknownKeyFailure` write these.
  "host-key": "",
  auth: "Check the user name, the key and the password, then try again.",
  refused:
    "Check the host name and the port, and that the SSH server is running on the host.",
  "host-name":
    "Check the name and this computer's network connection, then try again.",
  unreachable: "Check the network or the VPN, then try again.",
  timeout:
    "Check that the host is reachable from this computer (network, VPN, firewall), then try again.",
  other:
    "Run ssh to this host in a terminal to see what it says, then try again.",
};

/** What happened, for each kind. */
const TEXT: Record<SshFailureKind, string> = {
  "host-key": "",
  auth: "The host did not accept the sign-in: the user name may be wrong, or the key or the password may not be allowed there.",
  refused:
    "Nothing answered at that address: the host name or the port may be wrong, or no SSH server is running there.",
  "host-name": "The host name could not be looked up.",
  unreachable: "There is no network route to the host.",
  timeout: "The connection did not finish in time.",
  other: "The SSH connection failed.",
};

/**
 * The command that forgets a host's old key in a file, as a person runs it in a terminal:
 * `ssh-keygen -R`, on the host as OpenSSH writes it in the file (`[host]:port` off the default
 * port), which is why it is kept for the details and not put in a page's sentence.
 */
export function forgetKeyCommand(target: string, file: string): string {
  const word = /[\s'[\]]/u.test(target)
    ? `'${target.replaceAll("'", `'\\''`)}'`
    : target;
  return `ssh-keygen -R ${word} -f ${file}`;
}

/**
 * The failure when the host's key changed. `files` are those that have the old key, and `ours`
 * whether Yuki's own is among them (the rest are the user's). The step names the remedy
 * orca's does and says whose file to clear; the command for each file is kept for the details
 * of the host (`ssh/connection.ts`).
 */
export function changedKeyFailure(
  files: readonly string[],
  ours: boolean,
): SshFailure {
  const next = !ours
    ? "If the host was rebuilt, run ssh-keygen -R on the host to forget its old key, then connect again."
    : files.length === 1
      ? "If the host was rebuilt, forget its old key with ssh-keygen -R as Settings › Logs says, then connect again."
      : "If the host was rebuilt, run ssh-keygen -R on the host and forget the key Yuki kept as Settings › Logs says, then connect again.";
  return {
    kind: "host-key",
    text: "The host's key has changed since it was trusted, so the connection was stopped before signing in.",
    next,
  };
}

/** The failure when the word ssh asked for was declined, by the user or by nobody answering in time. */
export const DECLINED: SshFailure = {
  kind: "auth",
  text: "The word ssh asked for was declined, so the sign-in was not made.",
  next: "Connect again to be asked once more.",
};

/** The failure when ssh itself could not be run: there is none on this machine. */
export const NO_SSH: SshFailure = {
  kind: "other",
  text: "The ssh program is not on this machine, so no SSH host can be reached.",
  next: "Install the OpenSSH client tools, then try again.",
};

/** The failure when the host stopped waiting: the command ran longer than it is given. */
export const TOO_SLOW: SshFailure = {
  kind: "timeout",
  text: TEXT.timeout,
  next: NEXT.timeout,
};

/** The failure when a command said more than a command may: it was stopped. */
export const TOO_MUCH: SshFailure = {
  kind: "other",
  text: "The host said more than could be read, so it was stopped.",
  next: "Open a folder with fewer entries in it, then try again.",
};

/** The failure when the host answered, but not with where its home directory is. */
export const UNREADABLE: SshFailure = {
  kind: "other",
  text: "The host answered, but not with where its home directory is.",
  next: "Check that a command run over ssh on the host prints its home directory, then try again.",
};

/** The failure when something of the host's own went wrong, of which ssh said nothing. */
export const INTERNAL: SshFailure = {
  kind: "other",
  text: "Yuki could not make the connection, through a fault of its own.",
  next: "Look at what is kept of the attempt in Settings › Logs, then try again.",
};

/**
 * The failure when the host's key is not known and ssh was told to refuse one it does not know
 * (`StrictHostKeyChecking yes`, the user's own word in their config): the step of the second
 * phase's, to look at the key once in a terminal.
 */
function unknownKeyFailure(): SshFailure {
  return {
    kind: "host-key",
    text: "The host's key is not in your known_hosts file, and your ssh configuration refuses one it does not know, so the connection was stopped before signing in.",
    next: "Run ssh to this host once in a terminal, check the key it shows, and try again.",
  };
}

export const failureOf = (kind: SshFailureKind): SshFailure => ({
  kind,
  text: TEXT[kind],
  next: NEXT[kind],
});
/**
 * What ssh said, sorted into a failure. `own` is the host's own `known_hosts`, to tell a changed
 * key that Yuki took from one the user did: OpenSSH's warning names the file. Its own
 * sentences are matched, not codes: the order is the one a person would rule them out in (the
 * host's key, then who is asking, then where it is).
 */
export function classify(stderr: string, own?: string): SshFailure {
  const kind = classifyKind(stderr);
  if (kind !== "host-key") {
    return failureOf(kind);
  }
  const files = [
    ...new Set(
      [...stderr.matchAll(/Offending \S+ key in (.+):\d+/gu)].map(
        (match) => match[1]!,
      ),
    ),
  ];
  return files.length === 0
    ? unknownKeyFailure()
    : changedKeyFailure(files, own !== undefined && files.includes(own));
}

/** The files OpenSSH's warning says have the old key of the host; empty when it said none. */
export const offendingFiles = (stderr: string): string[] => [
  ...new Set(
    [...stderr.matchAll(/Offending \S+ key in (.+):\d+/gu)].map(
      (match) => match[1]!,
    ),
  ),
];

/**
 * The failure of a connection that was up and is no more, by what ssh said as it ended. What
 * ssh says of a connection that ends is not what it says of one that never was: the host was
 * there, and then it was not answering, or it closed the connection.
 */
export function failureOfDrop(stderr: string): SshFailure {
  switch (classifyKind(stderr)) {
    case "timeout":
      return {
        kind: "timeout",
        text: "The host stopped answering the connection that was made, so it was closed.",
        next: NEXT.timeout,
      };
    case "refused":
    case "host-name":
    case "unreachable":
      return failureOf(classifyKind(stderr));
    case "host-key":
      return {
        kind: "host-key",
        text: "The host's key changed under the connection that was made, so it was closed.",
        next: "Connect again: the key is looked at anew, and the step for a changed one is given then.",
      };
    case "auth":
      return {
        kind: "auth",
        text: "The host refused the connection that was made, so it was closed.",
        next: NEXT.auth,
      };
    default:
      return {
        kind: "other",
        text: "The connection to the host was closed from the other side.",
        next: "Check the network or the VPN if it does not come back on its own, then connect again.",
      };
  }
}

function classifyKind(stderr: string): SshFailureKind {
  const text = stderr.toLowerCase();
  if (
    /host key verification failed|host key for .+ has changed|no \S+ host key is known|remote host identification has changed|offending \S+ key/u.test(
      text,
    )
  ) {
    return "host-key";
  }
  if (
    // A key ssh could not load, or one it is not allowed to offer. "Permission denied" counts
    // only as ssh says it of a sign-in (orca's `isAuthError`): with the ways it offered in
    // brackets, or asking to try again; a proxy command of the user's may print the same words.
    /permission denied(?:, please try again\.?| \([^)]*(?:publickey|password|keyboard-interactive|gssapi|hostbased)[^)]*\))|all configured authentication methods failed|authentication failed|too many authentication failures|no more authentication methods|no supported authentication methods|load key .*: (?:invalid format|permission denied)|sign_and_send_pubkey/u.test(
      text,
    )
  ) {
    return "auth";
  }
  if (/connection refused|econnrefused/u.test(text)) {
    return "refused";
  }
  if (
    /could not resolve hostname|name or service not known|nodename nor servname|temporary failure in name resolution|no address associated with hostname|enotfound|eai_again/u.test(
      text,
    )
  ) {
    return "host-name";
  }
  if (
    /no route to host|network is unreachable|ehostunreach|enetunreach|network is down|host is down/u.test(
      text,
    )
  ) {
    return "unreachable";
  }
  // The last is OpenSSH's own, as a master ends when the host has not answered its keepalives.
  if (
    /connection timed out|operation timed out|timed out|timeout, server|etimedout/u.test(
      text,
    )
  ) {
    return "timeout";
  }
  return "other";
}
