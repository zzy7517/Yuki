/*
 * What a person types for an SSH host: `server`, `user@server`, `user@server:2222`,
 * `ssh://user@server:2222/`, an IPv6 address in brackets.
 *
 * Ported from orca's `ssh-target-draft.ts` (stablyai/orca, MIT, at the commit in
 * `scripts/vendor/ORCA_COMMIT`; its notice is kept whole in `scripts/vendor/orca-LICENSE`):
 * `parseSshHostInput`, `parseSshUrl`, `parseSshUrlWithInvalidPort`, `decodeSshUrlUsername`,
 * `parseHostAndOptionalPort`, `parsePort` and `isValidPort`, as they are. Left out: the form the
 * parsed value was a draft for (`EditingTarget`, `applyParsedSshHostInput`, ...), which spreads
 * one typed field over a form's fields and is the client's here.
 */
import { Refusal } from "@yuki/host-core/wire";

interface ParsedHost {
  host: string;
  username?: string;
  port?: number;
  /** The text said a port that is not one (`host:port`); `host` is still what came before it. */
  invalidPort?: true;
}

/** The port ssh connects on when none is said. */
export const DEFAULT_PORT = 22;

export function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

/**
 * What `raw` names: null when it is blank. A `user@` before the host is the user; a `:port`
 * after it is the port (an IPv6 address has its colons, so it is in brackets when it has one).
 */
export function parseSshHostInput(rawInput: string): ParsedHost | null {
  const input = rawInput.trim();
  if (!input) {
    return null;
  }

  if (/^ssh:\/\//iu.test(input)) {
    return parseSshUrl(input);
  }

  const atIndex = input.lastIndexOf("@");
  const username = atIndex > 0 ? input.slice(0, atIndex).trim() : undefined;
  const hostPort = atIndex > 0 ? input.slice(atIndex + 1).trim() : input;
  const parsed = parseHostAndOptionalPort(hostPort);
  if (!parsed.host) {
    return null;
  }

  return {
    host: parsed.host,
    ...(username !== undefined ? { username } : {}),
    ...(parsed.port !== undefined ? { port: parsed.port } : {}),
    ...(parsed.invalidPort === true ? { invalidPort: true } : {}),
  };
}

function parseSshUrl(input: string): ParsedHost | null {
  try {
    const url = new URL(input);
    if (url.protocol !== "ssh:" || !url.hostname) {
      return null;
    }
    // URL retains IPv6 brackets; ssh and DNS need bare addresses.
    const host = url.hostname.replaceAll(/^\[|\]$/gu, "");
    const port = url.port ? parsePort(url.port) : undefined;
    const username = decodeSshUrlUsername(url.username);
    if (url.port && port === undefined) {
      return {
        host,
        ...(username !== undefined ? { username } : {}),
        invalidPort: true,
      };
    }
    return {
      host,
      ...(username !== undefined ? { username } : {}),
      ...(port !== undefined ? { port } : {}),
    };
  } catch {
    return parseSshUrlWithInvalidPort(input);
  }
}

function parseSshUrlWithInvalidPort(input: string): ParsedHost | null {
  const match = input.match(
    /^ssh:\/\/(?:([^@/?#]*)@)?(\[[^\]]+\]|[^:/?#]+):([^/?#]*)(?:[/?#]|$)/iu,
  );
  if (!match) {
    return null;
  }

  const rawHost = match[2]!;
  const host =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost;
  const port = parsePort(match[3]!);
  if (port !== undefined) {
    return null;
  }

  const username = decodeSshUrlUsername(match[1] ?? "");
  return {
    host,
    ...(username !== undefined ? { username } : {}),
    invalidPort: true,
  };
}

function decodeSshUrlUsername(value: string): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    return decodeURIComponent(value);
  } catch {
    // Malformed pasted usernames must remain editable rather than throwing during parsing.
    return value;
  }
}

function parseHostAndOptionalPort(input: string): ParsedHost {
  if (input.startsWith("[")) {
    const closeIndex = input.indexOf("]");
    if (closeIndex > 1) {
      const host = input.slice(1, closeIndex);
      const suffix = input.slice(closeIndex + 1);
      if (suffix.startsWith(":")) {
        const port = parsePort(suffix.slice(1));
        return port === undefined
          ? { host, invalidPort: true }
          : { host, port };
      }
      return { host };
    }
  }

  const firstColon = input.indexOf(":");
  if (firstColon !== -1 && firstColon === input.lastIndexOf(":")) {
    const host = input.slice(0, firstColon);
    const port = parsePort(input.slice(firstColon + 1));
    if (host) {
      return port === undefined ? { host, invalidPort: true } : { host, port };
    }
  }

  return { host: input };
}

/** `22`, `2222`: the number. Anything else, or out of range: undefined. */
function parsePort(value: string): number | undefined {
  if (!/^\d+$/u.test(value)) {
    return undefined;
  }
  const port = Number(value);
  return isValidPort(port) ? port : undefined;
}

/** A host as ssh takes it as an argument: a name, an address or an alias; one word, and not one that reads as an option. */
const HOST_OK = /^[^\s\0-\x1f\x7f-][^\s\0-\x1f\x7f]*$/u;

/** The host of a record: trimmed, and refused (`host_invalid`) when ssh could not take it as one word. */
export function hostOf(raw: string): string {
  const host = raw.trim();
  if (!HOST_OK.test(host)) {
    throw new Refusal(
      "host_invalid",
      "the host is one name, address or ssh config alias, with no space in it",
    );
  }
  return host;
}
