import {
  UPGRADE_PHASES,
  UPGRADE_STATES,
  type UpgradeStatusView,
} from "@yuki/client-contracts";
import {
  isRecord,
  isList,
  isStringArray,
  isOneOf,
  parseJson,
} from "@yuki/json";
import { AUTHED_GET_TIMEOUTS, authedGet } from "./authed-fetch";
import { hostStorageKey, type HostAddress } from "./host-storage-key";
import { signal, Storage, untracked } from "nsh";

/** The host also finishes with done when a second fetch found nothing to install. */
export function verifiedUpdate(status: UpgradeStatusView): boolean {
  return (
    status.state === "done" &&
    status.phase === "verifying" &&
    !status.failedPhase &&
    (status.error === undefined || status.error === "") &&
    !!status.from.trim() &&
    (status.to?.trim() ?? "") !== "" &&
    status.to !== status.from
  );
}

/** Only the host on the freshly installed, clean checkout can confirm a mismatched desktop upgrade. */
export async function verifyRestart(
  address: HostAddress,
  id: string,
  commit: string,
): Promise<boolean> {
  if (address.relay) {
    return false;
  }
  try {
    const response = await authedGet(address, "/upgrade/verification", {
      signal: AbortSignal.timeout(AUTHED_GET_TIMEOUTS.probe),
      cache: "no-store",
    });
    if (response.status !== 200) {
      return false;
    }
    const proof: unknown = await response.json();
    return (
      typeof proof === "object" &&
      proof !== null &&
      "id" in proof &&
      proof.id === id &&
      "commit" in proof &&
      proof.commit === commit
    );
  } catch {
    return false;
  }
}

/** An upgrade ended without succeeding (`failed`, `rolled-back`, `broken`, `cancelled`, `lost`). */
export function isUpgradeFailure(
  status: UpgradeStatusView | undefined,
): boolean {
  return (
    status !== undefined &&
    status.state !== "running" &&
    status.state !== "done"
  );
}

const activeInterval = 600;
const idleInterval = 20_000;
// The supervisor can wait two minutes for the new host, then two more for the way back, so a
// Host away for five minutes is not normal: the update screen says so then. The upgrade is only
// given up on (and the app goes back to reconnecting as usual) well after that.
const restartWindow = 30 * 60_000;

function isBusyItem(item: unknown): boolean {
  return (
    isRecord(item) &&
    isOneOf(item.kind, ["task", "reply"]) &&
    typeof item.name === "string" &&
    (item.number === undefined || typeof item.number === "number")
  );
}

function isUpgradeStatus(state: unknown): state is UpgradeStatusView {
  return (
    isRecord(state) &&
    typeof state.id === "string" &&
    typeof state.from === "string" &&
    (state.to === undefined || typeof state.to === "string") &&
    typeof state.startedAt === "number" &&
    (state.finishedAt === undefined || typeof state.finishedAt === "number") &&
    (state.error === undefined || typeof state.error === "string") &&
    isOneOf(state.state, UPGRADE_STATES) &&
    isOneOf(state.phase, UPGRADE_PHASES) &&
    (state.failedPhase === undefined ||
      isOneOf(state.failedPhase, UPGRADE_PHASES)) &&
    (state.busy === undefined ||
      (isList(state.busy) && state.busy.every(isBusyItem))) &&
    isStringArray(state.log)
  );
}

// Browsers send the Host's same-origin session cookie when the Host is gated, and nothing when
// it is not (the loopback host has no cookie and asks no token). A redirect must not carry a
// credential away.
async function readUpgradeStatus(
  address: HostAddress,
  signal: AbortSignal,
): Promise<{ status: UpgradeStatusView | null } | "unavailable" | "unknown"> {
  try {
    const response = await authedGet(address, "/upgrade/status", {
      signal,
      cache: "no-store",
    });
    if (response.status === 204) {
      return { status: null };
    }
    if (!response.ok) {
      return response.status >= 500 ? "unavailable" : "unknown";
    }
    if (
      response.headers.get("content-type")?.includes("application/json") !==
      true
    ) {
      return "unknown";
    }
    const status: unknown = await response.json();
    return status === null || isUpgradeStatus(status) ? { status } : "unknown";
  } catch {
    return "unavailable";
  }
}

interface UpgradeHint {
  status: UpgradeStatusView;
  seenAt: number;
}

interface Probe {
  address: HostAddress;
  key?: string;
  request?: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  rerun: boolean;
  answered: boolean;
  supported: boolean;
  seenAt: number;
  savedAt: number;
}

function storageKey(address: HostAddress): string | undefined {
  return hostStorageKey("yuki.upgrade-restart", address);
}

function sameUpgradeAddress(
  a: HostAddress | undefined,
  b: HostAddress,
): boolean {
  if (!a) {
    return false;
  }
  return (
    a.origin === b.origin &&
    a.token === b.token &&
    a.relay?.mode === b.relay?.mode &&
    a.relay?.url === b.relay?.url &&
    a.relay?.relayHostId === b.relay?.relayHostId
  );
}

export type WireUpgradeStatusReader = (
  signal: AbortSignal,
) => Promise<{ status: unknown } | "unavailable" | "unknown">;

async function storeHint(key: string, hint?: UpgradeHint): Promise<void> {
  try {
    await (hint
      ? Storage.setItem(key, JSON.stringify(hint))
      : Storage.removeItem(key));
  } catch {
    // A failed restart hint must not interrupt a live upgrade.
  }
}

function forget(probe: Probe): void {
  if (probe.key !== undefined && probe.key !== "") {
    void storeHint(probe.key);
  }
  probe.savedAt = 0;
}

export function createUpgradeWatch(
  onFinished: () => void,
  readOverWire?: WireUpgradeStatusReader,
) {
  const status = signal<UpgradeStatusView>();
  const unreachable = signal(false);
  let current: Probe | undefined;
  // The upgrade this app is following: the one it saw running, in this run of the app or as the
  // page came back during it. Its end is kept apart (`outcome`): a status that ended long ago,
  // read by the idle asking, is the Update page's to show and never a screen of its own.
  let followed: string | undefined;
  let consumed: string | undefined;
  /** How the upgrade that was followed ended, until the user puts it away. */
  const outcome = signal<UpgradeStatusView>();

  function taken(next: UpgradeStatusView | undefined): void {
    status.set(next);
    if (next === undefined) {
      return;
    }
    if (next.state === "running") {
      if (followed !== next.id) {
        outcome.set(undefined);
      }
      followed = next.id;
    } else if (followed === next.id && followed !== undefined) {
      // Consume this run once. Idle polls still update Settings, but must not
      // restart navigation or reopen an outcome the user already dismissed.
      followed = undefined;
      consumed = next.id;
      outcome.set(next);
    }
  }

  async function restore(probe: Probe): Promise<void> {
    if (probe.key === undefined || probe.key === "") {
      return;
    }
    try {
      const saved = await Storage.getItem(probe.key);
      if (
        saved === null ||
        saved === "" ||
        current !== probe ||
        probe.answered
      ) {
        return;
      }
      const hint = parseJson(saved);
      if (
        !isRecord(hint) ||
        !isUpgradeStatus(hint.status) ||
        hint.status.state !== "running" ||
        typeof hint.seenAt !== "number" ||
        !Number.isFinite(hint.seenAt) ||
        hint.seenAt > Date.now() ||
        Date.now() - hint.seenAt >= restartWindow
      ) {
        forget(probe);
        return;
      }
      probe.seenAt = hint.seenAt;
      probe.savedAt = hint.seenAt;
      taken(hint.status);
      refresh();
    } catch {
      // A bad or unavailable preference must not interfere with connecting.
    }
  }

  function remember(
    probe: Probe,
    next: UpgradeStatusView,
    previous?: UpgradeStatusView,
  ): void {
    if (probe.key === undefined || probe.key === "") {
      return;
    }
    if (
      next.id === previous?.id &&
      next.phase === previous.phase &&
      Date.now() - probe.savedAt < idleInterval
    ) {
      return;
    }
    // Persist only the identifying phase and versions, never logs or credentials.
    const { id, state, phase, from, to, startedAt } = next;
    const hint: UpgradeHint = {
      status: { id, state, phase, from, to, startedAt, log: [] },
      seenAt: probe.seenAt,
    };
    probe.savedAt = probe.seenAt;
    void storeHint(probe.key, hint);
  }

  async function read(probe: Probe): Promise<void> {
    // Relayed hosts have no direct HTTP origin reachable from the client; query over Wire when wired up.
    if (probe.address.relay && !readOverWire) {
      unreachable.set(false);
      return;
    }
    const request = new AbortController();
    probe.request = request;
    const timeout = setTimeout(() => {
      request.abort();
    }, AUTHED_GET_TIMEOUTS.probe);
    let reply: { status: UpgradeStatusView | null } | "unavailable" | "unknown";
    if (probe.address.relay) {
      try {
        const raw = await readOverWire!(request.signal);
        if (raw === "unavailable" || raw === "unknown") {
          reply = raw;
        } else {
          reply =
            raw.status === null || isUpgradeStatus(raw.status)
              ? { status: raw.status }
              : "unknown";
        }
      } catch {
        reply = "unavailable";
      }
    } else {
      reply = await readUpgradeStatus(probe.address, request.signal);
    }
    clearTimeout(timeout);
    if (current !== probe) {
      return;
    }
    probe.request = undefined;
    unreachable.set(reply === "unavailable");
    const previous = untracked(status);
    if (reply === "unavailable") {
      if (
        previous?.state === "running" &&
        Date.now() - probe.seenAt >= restartWindow
      ) {
        taken(undefined);
        forget(probe);
      }
    } else {
      probe.answered = true;
      if (reply === "unknown") {
        probe.supported = false;
        taken(undefined);
        forget(probe);
      } else {
        // A whole run can fit between polls during a disconnect. Recheck once
        // for a changed result, never for repeated reads of an old one.
        const result = reply.status;
        const ended =
          result &&
          result.state !== "running" &&
          (followed === result.id ||
            (probe.supported && previous?.id !== result.id));
        probe.supported = true;
        probe.seenAt = Date.now();
        taken(result ?? undefined);
        if (ended === true) {
          onFinished();
        }
        if (reply.status?.state === "running") {
          remember(probe, reply.status, previous);
        } else if (probe.savedAt || !previous) {
          forget(probe);
        }
      }
    }
    if (probe.rerun) {
      probe.rerun = false;
      refresh();
    } else if (untracked(status)?.state === "running") {
      probe.timer = setTimeout(refresh, activeInterval);
    } else if (probe.supported) {
      probe.timer = setTimeout(refresh, idleInterval);
    }
  }

  function refresh(): void {
    if (!current) {
      return;
    }
    clearTimeout(current.timer);
    if (current.request) {
      current.rerun = true;
    } else {
      void read(current);
    }
  }

  function start(address: HostAddress | null): void {
    if (address && sameUpgradeAddress(current?.address, address)) {
      return;
    }
    current?.request?.abort();
    clearTimeout(current?.timer);
    current = address
      ? {
          address,
          key: storageKey(address),
          rerun: false,
          answered: false,
          supported: false,
          seenAt: 0,
          savedAt: 0,
        }
      : undefined;
    status.set(undefined);
    outcome.set(undefined);
    followed = undefined;
    consumed = undefined;
    unreachable.set(false);
    if (current) {
      void restore(current);
      refresh();
    }
  }

  return {
    status,
    unreachable,
    start,
    refresh,
    // A short run may already have ended by the first poll after upgrade.start.
    follow(id: string): void {
      if (!current || consumed === id) {
        return;
      }
      followed = id;
      refresh();
    },
    outcome,
    /** The user has seen how the followed upgrade ended. */
    acknowledge(): void {
      outcome.set(undefined);
    },
  };
}
