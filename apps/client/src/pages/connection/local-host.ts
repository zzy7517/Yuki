import type { DesktopHostCommand } from "@yuki/client-contracts/host-launcher";
import type { ChildProcess } from "process";
import type { HostAddress } from "../../services/host";
import { spawn } from "process";
import {
  bootstrapExitKind,
  desktopHostLauncherCommand,
} from "@yuki/client-contracts/host-launcher";
import { appInfo, platform, signal } from "nsh";
import { packagedHostBootstrap } from "../../../packaged-host-bootstrap";
import { isFlatpak } from "../../services/flatpak";
import { addressFrom } from "../../services/host";
import { problemDetail } from "../../services/problem-text";
import { uiText } from "../../i18n";

export const isDesktopPlatform = ["macos", "linux", "windows"].includes(
  platform.os,
);
export const canStartHost = isDesktopPlatform && !isFlatpak;
export const localProgress = signal<
  { version?: string; received?: number; total?: number } | undefined
>(undefined);

export class LocalHostError extends Error {
  constructor(
    readonly kind: string,
    message: string,
  ) {
    super(message);
  }
}

/** Bootstrap and process errors belong in Details, before generic RPC mapping. */
export function localHostDetail(cause: unknown): string {
  if (
    cause &&
    typeof cause === "object" &&
    "message" in cause &&
    typeof cause.message === "string"
  ) {
    const code =
      "code" in cause && typeof cause.code === "string" ? cause.code : "";
    if (code && !cause.message.includes(code))
      return `${code}: ${cause.message}`;
    if (cause.message) return cause.message;
  }
  return problemDetail(cause) || uiText("localHostCouldNotStart");
}

let pending: Promise<HostAddress> | undefined;
// Allow the packaged launcher's 30 s probe loop to report its own failure.
const launchDeadlineMs = 40_000;
const localOrigin = "http://127.0.0.1:8788";

function missing(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT",
  );
}

function accessDenied(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error.code === "EACCES" || error.code === "EPERM"),
  );
}

function bootstrap(): DesktopHostCommand[] {
  const version = appInfo().version ?? "0.1.0";
  if (appInfo().development) return [];
  const launcher = packagedHostBootstrap();
  const command = launcher
    ? desktopHostLauncherCommand(platform.os, launcher, version)
    : undefined;
  return command ? [command] : [];
}

async function runningLocalHost(): Promise<HostAddress | undefined> {
  try {
    const up = await fetch(`${localOrigin}/up`);
    if (!up.ok) return undefined;
    const version = await fetch(`${localOrigin}/version`);
    if (!version.ok) return undefined;
    const body = (await version.json()) as { name?: string };
    if (body?.name !== "yuki") return undefined;
    return { origin: addressFrom(localOrigin) };
  } catch {
    return undefined;
  }
}

async function prepare(): Promise<HostAddress> {
  if (isFlatpak) {
    throw new LocalHostError("sandbox", uiText("localHostFlatpak"));
  }
  let launchError: unknown;
  for (const launch of bootstrap()) {
    const result = await spawnHost(launch).catch((cause: unknown) => {
      if (
        missing(cause) ||
        accessDenied(cause) ||
        (cause instanceof LocalHostError && cause.kind === "missing")
      ) {
        launchError = cause;
        return undefined;
      }
      throw cause;
    });
    if (result) return result;
  }
  const running = await runningLocalHost();
  if (running) return running;
  if (launchError) throw launchError;
  throw new Error(uiText("localHostInstallFirst"));
}

interface HostLine {
  phase?: "download" | "start";
  failure?: string;
  detail?: string;
  version?: string;
  total?: number;
  received?: number;
  address?: string;
  token?: string;
  host?: string;
  port?: number;
}

function spawnHost(launch: DesktopHostCommand): Promise<HostAddress> {
  return new Promise((resolve, reject) => {
    const owned: ChildProcess = spawn(launch.command, launch.args, {
      lines: true,
    });
    let detail = "";
    let timer: number | undefined;
    function setDeadline(ms: number) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        localProgress.set(undefined);
        reject(
          new Error(
            [uiText("localHostStartTimeout"), detail.trim()]
              .filter(Boolean)
              .join("\n"),
          ),
        );
        owned.kill();
      }, ms);
    }
    function ready(address: HostAddress) {
      clearTimeout(timer);
      localProgress.set(undefined);
      resolve(address);
    }
    setDeadline(launchDeadlineMs);
    owned.on("stderr", (line) => {
      if (line.trim()) detail = (detail + line.trimEnd() + "\n").slice(0, 4096);
    });
    owned.on("stdout", (line) => {
      let frame: HostLine;
      try {
        frame = JSON.parse(line) as HostLine;
      } catch {
        return;
      }
      if (frame?.phase === "download") {
        localProgress.set(frame);
        setDeadline(100_000);
      } else if (frame?.phase === "start") {
        localProgress.set(undefined);
        setDeadline(launchDeadlineMs);
      } else if (frame?.failure) {
        clearTimeout(timer);
        localProgress.set(undefined);
        reject(
          new LocalHostError(
            frame.failure,
            frame.detail ?? uiText("localHostCouldNotStart"),
          ),
        );
      } else if (frame?.address) {
        ready({ origin: addressFrom(frame.address), token: frame.token });
      } else if (
        frame?.host === "127.0.0.1" &&
        Number.isInteger(frame.port) &&
        frame.port! > 0
      ) {
        ready({ origin: `http://127.0.0.1:${frame.port}` });
      }
    });
    owned.on("exit", (result) => {
      clearTimeout(timer);
      localProgress.set(undefined);
      reject(
        new LocalHostError(
          bootstrapExitKind(platform.os, result.code),
          [
            uiText("localHostExitedEarly"),
            `yuki-bootstrap: ${result.signal ?? result.code ?? "?"}`,
            detail.trim(),
          ]
            .filter(Boolean)
            .join("\n"),
        ),
      );
    });
  });
}

export function startLocalHost(): Promise<HostAddress> {
  pending ??= prepare().finally(() => {
    pending = undefined;
  });
  return pending;
}
