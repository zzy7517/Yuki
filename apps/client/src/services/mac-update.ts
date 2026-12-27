import type {
  UpgradeCheckView,
  UpgradeStatusView,
} from "@yuki/client-contracts";
import {
  type AppUpdate,
  checkForUpdate,
  downloadUpdate,
  installAndRestart,
  shellInfo,
} from "nsh/updater";
import { appInfo, platform, signal, Storage } from "nsh";

import { uiText } from "../i18n";
import { verifiedUpdate } from "./upgrade-watch";
import { macCommit } from "./mac-release";

export interface MacInstaller {
  commit: string;
  version: string;
  check(): Promise<AppUpdate | null>;
  download(signal: AbortSignal): Promise<void>;
  install(): Promise<void>;
}

function installer(): MacInstaller | undefined {
  if (
    platform.os !== "macos" ||
    macCommit === undefined ||
    macCommit === "" ||
    appInfo().development
  ) {
    return;
  }
  const version = shellInfo().version;
  if (
    version === undefined ||
    version === null ||
    version === "" ||
    version !== appInfo().version
  ) {
    return;
  }
  return {
    commit: macCommit,
    version,
    check: () => checkForUpdate(),
    download: async (abortSignal) => {
      await downloadUpdate(null, { signal: abortSignal });
    },
    install: installAndRestart,
  };
}

interface Connection {
  origin(): string | undefined;
  online(): boolean;
  verifyRestart(id: string, commit: string): Promise<boolean>;
  status(): UpgradeStatusView | undefined;
  check(): Promise<UpgradeCheckView>;
  start(release: string): Promise<{ id: string }>;
  follow(id: string): void;
}

// The URL, including its immutable release tag, is covered by nsh's manifest
// signature. Never take an installer URL, channel or public key from the host.
function releaseOf(update: AppUpdate): string {
  const url = new URL(update.url);
  const match =
    /\/v(\d+\.\d+\.\d+)-([0-9a-f]{40})\/Yuki-\1-macos-(aarch64|x86_64)\.tar\.gz$/u.exec(
      url.pathname,
    );
  if (
    url.protocol !== "https:" ||
    !match ||
    match[1] !== update.version ||
    !match[2]
  ) {
    throw new Error(uiText("macReleaseMismatch"));
  }
  return match[2];
}

// Waiting, fetching, installing, building twice and restarting can each
// use their full host budget before the last reconnect. One app binary exists
// per Mac, so the receipt is app-wide (recording `origin` inside) rather than per token.
const verificationWindow = 90 * 60_000;
const receiptKey = "yuki.mac.install";
interface Receipt {
  origin: string;
  version: string;
  commit: string;
}

function matches(view: UpgradeCheckView, commit: string): boolean {
  return (
    view.runningCommit === commit &&
    view.commit === commit &&
    (view.error === null || view.error === "") &&
    view.blocked !== "dirty" &&
    view.dirty.length === 0
  );
}

/** Only a local confirmation can arm an install. A receipt survives exit for
 * verification only. Neither a status poll nor reopening can retry a restart. */
export function createMacUpdate(connection: Connection, runtime = installer()) {
  const message = signal("");
  const busy = signal(false);
  const installing = signal(false);
  let current: AbortController | undefined;
  let waiting:
    | { id: string; resolve(view: UpgradeCheckView | undefined): void }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let guard: () => Promise<boolean> = async () => false;

  function finish(text: string): void {
    clearTimeout(timer);
    waiting?.resolve(undefined);
    waiting = undefined;
    current?.abort();
    current = undefined;
    installing.set(false);
    message.set(text);
  }

  function checked(view?: UpgradeCheckView): void {
    if (!waiting) {
      return;
    }
    const result = connection.status();
    if (!result || result.state === "running" || result.id !== waiting.id) {
      return;
    }
    if (result.state !== "done") {
      // Keep the host's detailed failure, rollback or recovery instructions.
      finish("");
      return;
    }
    waiting.resolve(verifiedUpdate(result) ? view : undefined);
  }

  async function start(): Promise<void> {
    const origin = connection.origin();
    if (!runtime || busy() || origin === undefined || origin === "") {
      return;
    }
    const job = new AbortController();
    current = job;
    busy.set(true);
    const active = (): boolean =>
      current === job && connection.origin() === origin;
    let transition: { id: string; commit: string } | null = null;
    const hostReady = (): boolean => {
      const status = connection.status();
      if (!active() || status?.state === "running") {
        return false;
      }
      if (!transition) {
        return connection.online();
      }
      return (
        status?.id === transition.id &&
        status.to === transition.commit &&
        verifiedUpdate(status)
      );
    };
    const ready = async (): Promise<void> => {
      if (
        !hostReady() ||
        (transition &&
          !(await connection.verifyRestart(
            transition.id,
            transition.commit,
          ))) ||
        !hostReady()
      ) {
        throw new Error(uiText("macHostUnverified"));
      }
      // Saving and upload state can change while the restarted host answers.
      // Keep the editor guard last, with no further asynchronous checks.
      if (!(await guard())) {
        throw new Error(uiText("macUnsaved"));
      }
      if (!hostReady()) {
        throw new Error(uiText("macHostUnverified"));
      }
    };
    let failure = uiText("macCheckFailed");
    try {
      message.set(uiText("macChecking"));
      await ready();
      const update = await runtime.check();
      if (!active()) {
        return;
      }
      if (update && (!update.canInstall || update.shell)) {
        throw new Error(uiText("macReadOnly"));
      }
      const commit = update ? releaseOf(update) : runtime.commit;
      const version = update?.version ?? runtime.version;
      if (update) {
        failure = uiText("macDownloadFailed");
        message.set(uiText("macDownloading", { version }));
        await runtime.download(job.signal);
        if (!active()) {
          return;
        }
      }
      failure = uiText("macHostUnverified");
      message.set(uiText("macVerifying"));
      const view = await connection.check();
      await ready();
      if (!matches(view, commit)) {
        if (
          view.releasePin !== true ||
          view.target !== commit ||
          !view.available ||
          view.blocked ||
          (view.error !== null && view.error !== "") ||
          view.commit === null ||
          view.commit === "" ||
          view.runningCommit !== view.commit ||
          view.commit === commit
        ) {
          throw new Error(uiText("macReleaseMismatch"));
        }
        const { id } = await connection.start(commit);
        if (!active()) {
          return;
        }
        const answer = new Promise<UpgradeCheckView | void>((resolve) => {
          waiting = { id, resolve };
          timer = setTimeout(() => {
            resolve();
          }, verificationWindow);
        });
        connection.follow(id);
        const after = await answer;
        if (!active()) {
          return;
        }
        clearTimeout(timer);
        waiting = undefined;
        const result = connection.status();
        if (
          result?.id !== id ||
          result.to !== commit ||
          !verifiedUpdate(result)
        ) {
          throw new Error(failure);
        }
        if (after) {
          if (!matches(after, commit)) {
            throw new Error(failure);
          }
        } else {
          transition = { id, commit };
        }
        await ready();
      }
      if (!update) {
        finish(uiText("macCurrent", { version, commit: commit.slice(0, 7) }));
        return;
      }
      failure = uiText("macInstallFailed");
      // Write before exit, even if the next launch cannot reach this host.
      const receipt: Receipt = { version, commit, origin };
      installing.set(true);
      message.set(uiText("macInstalling", { version }));
      await Storage.setItem(receiptKey, JSON.stringify(receipt));
      await ready();
      await runtime.install();
      // nsh quits on success. A resolved call in this process did not restart.
      throw new Error(failure);
    } catch (error) {
      if (!active()) {
        return;
      }
      if (installing()) {
        await Storage.removeItem(receiptKey).catch(() => {});
      }
      if (!active()) {
        return;
      }
      const detail = error instanceof Error ? error.message : "";
      finish(detail && detail !== failure ? `${failure} ${detail}` : failure);
    } finally {
      // nsh downloads the last checked offer. A cancelled check cannot be
      // interrupted, so hold the lock until that native call has settled.
      busy.set(false);
    }
  }

  const hasActiveJob = (): boolean => current !== undefined;
  let restored = false;
  async function restore(): Promise<void> {
    if (!runtime || restored) {
      return;
    }
    restored = true;
    const raw = await Storage.getItem(receiptKey).catch(() => null);
    if (raw === null || raw === "" || current) {
      return;
    }
    let result = uiText("macLaunchFailed");
    try {
      const receipt = JSON.parse(raw) as Receipt;
      if (
        receipt.version === runtime.version &&
        receipt.commit === runtime.commit &&
        receipt.origin === connection.origin()
      ) {
        const view = await connection.check();
        if (
          receipt.origin === connection.origin() &&
          matches(view, receipt.commit)
        ) {
          result = uiText("macCurrent", {
            version: runtime.version,
            commit: runtime.commit.slice(0, 7),
          });
        }
      }
    } catch {
      // An unreadable receipt or a failed check proves nothing.
    }
    if (hasActiveJob()) {
      return;
    }
    await Storage.removeItem(receiptKey).catch(() => {});
    if (!hasActiveJob()) {
      message.set(result);
    }
  }

  return {
    enabled: !!runtime,
    message,
    busy,
    installing,
    start,
    checked,
    restore,
    setGuard(check: () => Promise<boolean>): void {
      guard = check;
    },
    dismiss(): void {
      if (!installing()) {
        finish("");
      }
    },
    reset(): void {
      finish("");
    },
  };
}
