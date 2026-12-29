import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolveBloodServerBinary } from "../blood-server";
import {
  deployBloodRemoteBinary,
  createLinkBloodRemoteExecutor,
} from "./blood-remote-deploy";
import { REMOTE_ROOT_NAME, AGENT_SOCKET_NAME } from "@yuki/remote-protocol";
import {
  RemoteNoDaemon,
  RemoteProgram,
  type RemoteOptions,
  type RemoteSession,
} from "./remote";
import { shellQuote } from "./run";
import type { LinkAccess } from "./transfer";
import type { Machine } from "./deploy";

export interface BloodRemoteTarget {
  readonly bin: string;
  readonly root: string;
}
export function resolveBloodRemote(machine: Machine): BloodRemoteTarget | null {
  if (
    process.env.YUKI_SSH_BACKEND === "node" ||
    machine.home === undefined ||
    machine.os !== "linux" ||
    machine.arch !== "x86_64" ||
    !machine.have.has("sha256sum") ||
    !machine.have.has("flock") ||
    !machine.have.has("setsid")
  ) {
    return null;
  }
  const configured = process.env.YUKI_SSH_BLOOD_BIN?.trim();
  if (
    (configured === undefined || configured === "") &&
    (process.platform !== "linux" || process.arch !== "x64")
  ) {
    return null;
  }
  const bin = resolveBloodServerBinary(configured);
  return bin === null
    ? null
    : { bin, root: `${machine.home}/${REMOTE_ROOT_NAME}` };
}

export async function openBloodRemote(
  link: LinkAccess,
  { bin, root }: BloodRemoteTarget,
  sessions: Map<string, RemoteSession>,
  options: Omit<RemoteOptions, "sha256"> | undefined,
  nodeSha: string | null,
): Promise<{ program: RemoteProgram; update: boolean } | null> {
  const remoteRoot = `${root}/${nodeSha !== null ? "bridge" : "blood"}`;
  const socket =
    nodeSha !== null
      ? `${root}/run/${AGENT_SOCKET_NAME}`
      : `${remoteRoot}/agent.sock`;
  const bytes = await readFile(bin);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const executor = createLinkBloodRemoteExecutor(link);
  const joined: { program?: RemoteProgram } = {};
  const connect = async (
    path: string,
    expectedSha = nodeSha ?? sha,
  ): Promise<RemoteProgram> =>
    RemoteProgram.open(
      await link.stream(
        `exec ${shellQuote(path)} remote-daemon --stdio-bridge ${shellQuote(socket)}`,
      ),
      { sha256: expectedSha, ...options },
      sessions,
    );
  try {
    const result = await deployBloodRemoteBinary({
      remoteRoot,
      binaryBytes: bytes,
      expectedSha256: sha,
      executor,
      handshake: async (path, active) => {
        if (nodeSha === null) {
          link.deploying("starting");
          try {
            // Always reconnect to the daemon that owns the journal. An upgrade can wait
            // for idle exit, including a live PTY with no active ACP session.
            joined.program = await connect(path, active?.sha256 ?? sha);
            return joined.program.hello.sha256 !== sha ? "defer" : "ready";
          } catch (error) {
            if (!(error instanceof RemoteNoDaemon)) {
              throw error;
            }
          }
          await startDaemon(link, path, socket, remoteRoot, sha);
        }
        joined.program = await connect(path);
        return "ready";
      },
    });
    if (result.outcome === "fallback_two_file_js") {
      link.note(result.negotiation.detail);
      return null;
    }
    if (joined.program === undefined) {
      throw new Error(
        result.outcome === "rolled_back" ? result.reason : result.outcome,
      );
    }
    link.note(
      `Blood SSH ${nodeSha !== null ? "bridge" : "daemon"} ${sha.slice(0, 12)}: ${result.outcome}`,
    );
    return { program: joined.program, update: result.outcome === "deferred" };
  } catch (error) {
    joined.program?.close();
    throw error;
  }
}

async function startDaemon(
  link: LinkAccess,
  path: string,
  socket: string,
  root: string,
  sha: string,
): Promise<void> {
  const command = [
    'exec setsid env -i HOME="$HOME" USER="$(id -un)" SHELL="$SHELL" PATH="$PATH"',
    shellQuote(path),
    "remote-daemon --socket",
    shellQuote(socket),
    "--root",
    shellQuote(root),
    "--fingerprint",
    sha,
    `</dev/null >>${shellQuote(`${root}/daemon.log`)} 2>&1`,
  ].join(" ");
  const start = await link.command(
    [
      "umask 077",
      `socket=${shellQuote(socket)}`,
      'old=$(stat -c %d:%i:%z "$socket" 2>/dev/null)',
      `(trap '' HUP; ${command}) &`,
      "for n in $(seq 1 100); do",
      '  if [ -S "$socket" ] && [ "$(stat -c %d:%i:%z "$socket")" != "$old" ]; then exit 0; fi',
      "  sleep .05",
      "done; exit 1",
    ].join("\n"),
  );
  if (start.code !== 0) {
    throw new Error("Blood remote daemon did not start");
  }
}
