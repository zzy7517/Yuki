/*
 * The host's key: taken and remembered the first time it is seen, refused when it has changed,
 * never written where the user keeps theirs. After orca's rule (stablyai/orca, MIT, at the commit
 * in `scripts/vendor/ORCA_COMMIT`; its notice is kept whole in `scripts/vendor/orca-LICENSE`),
 * `host-keys/ssh-host-key-decision.ts`: a key known already, by the user's `known_hosts` or by
 * orca's own store, is taken; one that changed is refused, with the remedy `ssh-keygen -R`; one
 * not known is taken and remembered.
 *
 * orca reads the files itself and verifies the key in its own handshake (ssh2). The system `ssh`
 * does both, and is told only where to look: `UserKnownHostsFile` is given as the host's own
 * file first and the user's own after it, `StrictHostKeyChecking=accept-new` takes a key not
 * known and writes it to the first of the files, and a key that changed is refused whichever file
 * has the old one. That is how OpenSSH reads several files (checked on 9.9: all are read, a key
 * matching in any of them is taken, a new one goes to the first alone), so the user's file is
 * read as their config says of it and never written to; what the user's config says of the
 * checking (`StrictHostKeyChecking yes`) is kept: one is refused when the user said so.
 *
 * What the user's config would have ssh do is asked of ssh itself, once for a route (`ssh -G`),
 * as the picker asks it: the files, the strictness, and the name ssh connects to, which is what
 * a key is known by (`[name]:port` off the default port).
 */
import { parseSshGOutput } from "./config";
import type { ConfigWorld } from "./config-lexer";
import {
  CONFIG_MS,
  configArgs,
  type HostKeys,
  runSsh,
  type SshOptions,
  type SshRoute,
} from "./run";

/** What OpenSSH reads when no config says else: the user's own, `~` as ssh expands it. */
const DEFAULT_USER_FILES: readonly string[] = [
  "~/.ssh/known_hosts",
  "~/.ssh/known_hosts2",
];

/** How a route comes to ssh, as its own `ssh -G` says of it. */
interface RouteConfig {
  /** The name ssh connects to: the config's for an alias; empty when ssh could not say. */
  hostname: string;
  port: number;
  /** The files the user's config has the key looked for in: OpenSSH's default where ssh did not say. */
  knownHostsFiles: readonly string[];
  /** What the user's config makes of a key not known. */
  strict: "ask" | "accept-new" | "yes" | "no";
}

export class KnownHosts {
  readonly #file: string;
  readonly #program: () => string;
  readonly #options: SshOptions;
  readonly #world: () => ConfigWorld;
  /** What `ssh -G` said of a route, by route: asked once for as long as the host runs. */
  readonly #asked = new Map<string, Promise<RouteConfig>>();

  constructor(options: {
    file: string;
    program: () => string;
    options: SshOptions;
    world: () => ConfigWorld;
  }) {
    this.#file = options.file;
    this.#program = options.program;
    this.#options = options.options;
    this.#world = options.world;
  }

  /** The host's own `known_hosts`, under the data directory: where a new key is written, and nowhere else. */
  get own(): string {
    return this.#file;
  }

  /** The host as OpenSSH writes it in `known_hosts` and `ssh-keygen -R` takes it: the name, `[name]:port` off the default port. */
  static target(hostname: string, port: number): string {
    return port === 22 ? hostname : `[${hostname}]:${port}`;
  }

  /** What `ssh -G` says of a route, asked once. `dialed` is what ssh is given: an alias, or the host with its port. */
  resolved(route: SshRoute, byAlias: boolean): Promise<RouteConfig> {
    const key = JSON.stringify([route, byAlias]);
    let asked = this.#asked.get(key);
    if (asked === undefined) {
      asked = this.#ask(route, byAlias);
      // Not said: not kept, and asked again next time (ssh may be installed since).
      asked.catch(() => {
        if (this.#asked.get(key) === asked) {
          this.#asked.delete(key);
        }
      });
      this.#asked.set(key, asked);
    }
    return asked;
  }

  /**
   * What ssh is told of the key for a route: the files (the host's own first), and how strict to
   * be. A route ssh could not be asked of is one OpenSSH's defaults are read for, and a key not
   * known is taken there as it is everywhere.
   */
  async keys(route: SshRoute, byAlias: boolean): Promise<HostKeys> {
    const resolved = await this.resolved(route, byAlias);
    return {
      files: [
        this.#file,
        ...resolved.knownHostsFiles.filter((file) => file !== this.#file),
      ],
      strict: resolved.strict === "ask" ? "accept-new" : resolved.strict,
    };
  }

  async #ask(route: SshRoute, byAlias: boolean): Promise<RouteConfig> {
    const said = await runSsh(
      this.#program(),
      configArgs(route.host, this.#options),
      CONFIG_MS,
    ).catch(() => undefined);
    if (said === undefined || said.code !== 0) {
      return this.#default(route);
    }
    const resolved = parseSshGOutput(said.stdout, this.#world());
    return {
      hostname: resolved.hostname,
      // A host dialed by its alias is reached as the config says; one described by hand as it says.
      port: byAlias ? resolved.port : route.port,
      knownHostsFiles: resolved.knownHostsFiles ?? DEFAULT_USER_FILES,
      strict: resolved.strictHostKeyChecking,
    };
  }

  #default(route: SshRoute): RouteConfig {
    return {
      hostname: "",
      port: route.port,
      knownHostsFiles: DEFAULT_USER_FILES,
      strict: "ask",
    };
  }
}
