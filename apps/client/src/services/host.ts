import { isRecord } from "@yuki/json";
import { reflow } from "../ui/motion";
import type {
  AgentView,
  ArrayStateSectionNameOf,
  BoardTaskView,
  CaptainIdentitySection,
  ConversationSummary,
  DefaultListStateTarget,
  DeletedAgentView,
  DeletedProjectView,
  InteractionView,
  KnownStateTarget,
  MachineView,
  OperationArgsOf,
  OperationResultOf,
  ProjectView,
  StateListItemOf,
  StateSectionNameOf,
  StateSectionPayloadOf,
  UpgradeCheckView,
} from "@yuki/client-contracts";
import {
  type WireCallOptions,
  type WireEvent,
  type WireSocket,
  type WireSocketEvents,
  type WireState,
  fromWebSocket,
  initialWireState,
  Wire,
} from "@yuki/client-transport";
import { type WebSocketConnection, connect } from "websocket";

import {
  appInfo,
  batch,
  cleanup,
  computed,
  context,
  effect,
  lifecycle,
  network,
  platform,
  signal,
  untracked,
  UrlScheme,
  type Signal,
} from "nsh";

import { RELAY_LIMITS } from "@yuki/relay-contract";
import {
  isPaired,
  openPairedSocket,
  pairedRetryDelay,
  waitingForNetwork,
  type PairingIssue,
} from "./paired-connection";

import { AUTHED_GET_TIMEOUTS } from "./authed-fetch";
import { setLru } from "./bounded-lru";
import { createChatCache } from "./chat-cache";
import {
  hostIdentity,
  sameHostIdentity,
  type HostAddress,
} from "./host-storage-key";
import { completed } from "./completed";
import { noteDone, rowsMoved } from "./rows-moved";
import { uiText } from "../i18n";
import { machineOfAgent } from "./agent-machine";
import { machineRefusal, type RefusalNames } from "./machine-refusal";
import {
  logProblem,
  problemDetail,
  problemHasDetail,
  problemText,
} from "./problem-text";
import { createMacUpdate, type MacInstaller } from "./mac-update";
import { createTaskOutput } from "./task-output";
import {
  createUpgradeWatch,
  isUpgradeFailure,
  verifyRestart,
} from "./upgrade-watch";

export type { HostAddress } from "./host-storage-key";

/** How long a change shown ahead of the host stays after the host took it, for its copy to land. */
const optimisticHold = 2000;

function hasRowId(
  item: unknown,
): item is Record<string, unknown> & { id: string } {
  return (
    typeof item === "object" &&
    item !== null &&
    "id" in item &&
    typeof item.id === "string"
  );
}

/**
 * What a call answers: the type the caller named, else the catalog's for that target and action.
 */
type CallResult<Given, Target extends string, Action extends string> = [
  Given,
] extends [never]
  ? OperationResultOf<Target, Action>
  : Given;

export function addressFrom(value: string): string {
  const trimmed = value.trim();
  const withScheme = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
  const url = new URL(withScheme);
  if (
    !["http:", "https:", "ws:", "wss:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new Error(uiText("connectEnterHttpAddress"));
  }
  if (url.pathname !== "/" && url.pathname !== "/ws") {
    throw new Error(uiText("connectNoPagePath"));
  }
  return url.origin.replace(/^ws/u, "http");
}

export function defaultAddress(): HostAddress | null {
  if (platform.os !== "web") {
    if (!appInfo().development) {
      return null;
    }
    // NSH exposes environment metadata on the VM global.
    // eslint-disable-next-line node/prefer-global/process
    const devHost = globalThis.process?.env?.YUKI_HOST_ORIGIN;
    if (!devHost) {
      return null;
    }
    try {
      return { origin: addressFrom(devHost) };
    } catch {
      return null;
    }
  }
  const address = UrlScheme.url();
  if (address === null || address === "") {
    return null;
  }
  const url = new URL(address);
  const host = url.searchParams.get("host");
  try {
    return {
      origin: host !== null && host !== "" ? addressFrom(host) : url.origin,
    };
  } catch {
    return { origin: url.origin };
  }
}

function openDirectSocket(
  address: HostAddress,
  events: WireSocketEvents,
  deferList: boolean,
): WireSocket {
  const url = `${address.origin.replace(/^http/u, "ws")}/ws${
    deferList ? "?defer=conversations" : ""
  }`;
  if (
    platform.os === "web" ||
    address.token === undefined ||
    address.token === ""
  ) {
    const socket = new WebSocket(url);
    return fromWebSocket(
      {
        addEventListener: (type, listener) => {
          socket.addEventListener(type, (event) =>
            listener(event as typeof event & { data?: unknown }),
          );
        },
        send: (text) => {
          socket.send(text);
        },
        close: () => {
          socket.close();
        },
      },
      events,
    );
  }

  let socket: WebSocketConnection | undefined;
  let closed = false;
  const isClosed = (): boolean => closed;
  let writes: Promise<void> = Promise.resolve();
  function lost(): void {
    if (closed) {
      return;
    }
    closed = true;
    void socket?.close().catch(() => {});
    events.close();
  }
  void connect(url, { headers: { Authorization: `Bearer ${address.token}` } })
    .then(async (started) => {
      if (closed) {
        await started.close();
        return;
      }
      socket = started;
      events.open();
      for (;;) {
        const frame = await started.read();
        if (isClosed() || frame === null) {
          break;
        }
        if (typeof frame === "string") {
          events.message(frame);
        }
      }
      lost();
    })
    .catch(lost);
  return {
    send(text) {
      const current = socket;
      if (!current || closed) {
        throw new Error("Not connected.");
      }
      // The native connection bounds outstanding commands. Keep the bursts of
      // initial subscriptions in order with only one native write in flight.
      writes = writes
        .then(() => {
          if (!closed) {
            return current.write(text);
          }
        })
        .catch(lost);
    },
    close: lost,
  };
}

/**
 * How long the connection may be away before the app says so. Most drops (a phone switching
 * networks, a host restarting) are over sooner, and a notice that flashes for them is noise.
 */
const RECONNECT_GRACE_MS = 2000;

/**
 * How long the app stays given up after five attempts in a row never reached the host. A phone
 * saves its battery that way; a desktop window that stays open has nothing to wake it (the
 * foreground comes back only when the app is switched to, which never happens while it is being
 * watched), so after this long the host is tried again by itself: one that came back is found
 * without the app being reopened, foregrounded or relaunched.
 */
const GIVEN_UP_RETRY_MS = 60_000;

const PAIRED_WAKE_MS = 5000;

// upgrade.check and upgrade.start each include a Git fetch of up to 60 s.
export const upgradeTimeout = { timeoutMs: 120_000 };

export interface HostOptions {
  macInstaller?: MacInstaller;
  /** How a socket to `address` is opened; a test supplies its own. */
  openSocket?: (address: HostAddress, events: WireSocketEvents) => WireSocket;
}

/** Give the local preview a short head start. Connecting is independent of storage. */
async function connectAfterPreview(
  connection: Wire,
  preview: ReturnType<typeof createChatCache>,
): Promise<void> {
  await Promise.race([
    preview.load(),
    new Promise<void>((resolve) => {
      setTimeout(resolve, 60);
    }),
  ]);
  connection.connect();
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function targetEntry(
  targets: WireState["targets"],
  name: string,
): WireState["targets"][string] | undefined {
  return Object.hasOwn(targets, name) ? targets[name] : undefined;
}

export function createHost(options: HostOptions = {}) {
  const open = options.openSocket;
  let cache: ReturnType<typeof createChatCache> | undefined;
  cleanup(() => {
    void cache?.flush();
  });
  const initial = initialWireState();
  const rawState = signal<WireState>(initial);
  const statusSignal = signal<WireState["status"]>(initial.status);
  const stateErrorSignal = signal<string | undefined>(initial.error);
  const opsSignal = signal<string[]>(initial.ops);
  const opsSet = computed(() => new Set(opsSignal()));
  const opTargets = computed(() => {
    const targets = new Set<string>();
    for (const op of opsSignal()) {
      const dot = op.indexOf(".");
      if (dot > 0) {
        targets.add(op.slice(0, dot));
      }
    }
    return targets;
  });
  const sectionSignals = new Map<string, Map<string, Signal<unknown>>>();
  const missingSignals = new Map<string, Signal<boolean>>();
  const presenceSignals = new Map<string, Signal<boolean>>();
  const liveTargetSignals = new Map<string, Signal<boolean>>();
  const cachePreviewList = signal<ConversationSummary[] | undefined>();

  function sectionSignal(target: string, key: string): Signal<unknown> {
    let sections = sectionSignals.get(target);
    if (sections === undefined) {
      sections = new Map();
      sectionSignals.set(target, sections);
    }
    let sig = sections.get(key);
    if (sig === undefined) {
      sig = signal<unknown>(untracked(rawState).targets[target]?.sections[key]);
      sections.set(key, sig);
    }
    return sig;
  }

  function missingSignal(target: string): Signal<boolean> {
    let sig = missingSignals.get(target);
    if (sig === undefined) {
      sig = signal<boolean>(Boolean(untracked(rawState).missing[target]));
      missingSignals.set(target, sig);
    }
    return sig;
  }

  function presenceSignal(target: string): Signal<boolean> {
    let sig = presenceSignals.get(target);
    if (sig === undefined) {
      sig = signal<boolean>(target in untracked(rawState).targets);
      presenceSignals.set(target, sig);
    }
    return sig;
  }

  function liveTargetSignal(target: string): Signal<boolean> {
    let sig = liveTargetSignals.get(target);
    if (sig === undefined) {
      sig = signal<boolean>(
        (targetEntry(untracked(rawState).targets, target)?.version ?? 0) > 0,
      );
      liveTargetSignals.set(target, sig);
    }
    return sig;
  }

  function commitState(next: WireState): void {
    const previous = untracked(rawState);
    if (previous === next) {
      return;
    }
    batch(() => {
      rawState.set(next);
      if (previous.status !== next.status) {
        statusSignal.set(next.status);
      }
      if (previous.error !== next.error) {
        stateErrorSignal.set(next.error);
      }
      if (
        previous.ops !== next.ops &&
        !sameStringArray(previous.ops, next.ops)
      ) {
        opsSignal.set(next.ops);
      }
      if (previous.missing !== next.missing) {
        for (const [target, sig] of missingSignals) {
          const was = Boolean(previous.missing[target]);
          const now = Boolean(next.missing[target]);
          if (was !== now) {
            sig.set(now);
          }
        }
      }
      if (previous.targets !== next.targets) {
        for (const [target, sig] of presenceSignals) {
          const was = target in previous.targets;
          const now = target in next.targets;
          if (was !== now) {
            sig.set(now);
          }
        }
        for (const [target, sig] of liveTargetSignals) {
          const was = (targetEntry(previous.targets, target)?.version ?? 0) > 0;
          const now = (targetEntry(next.targets, target)?.version ?? 0) > 0;
          if (was !== now) {
            sig.set(now);
          }
        }
        for (const [target, sections] of sectionSignals) {
          const prevTarget = previous.targets[target];
          const nextTarget = next.targets[target];
          if (prevTarget === nextTarget) {
            continue;
          }
          for (const [key, sig] of sections) {
            const nextValue = nextTarget?.sections[key];
            if (!Object.is(untracked(sig), nextValue)) {
              confirmAhead(sig, nextValue);
              sig.set(nextValue);
            }
          }
        }
      }
    });
  }

  const state: Signal<WireState> = Object.assign(() => rawState(), {
    set: (next: WireState) => {
      commitState(next);
    },
    update: (update: (current: WireState) => WireState) => {
      commitState(update(untracked(rawState)));
    },
  });

  const error = signal("");
  const errorDetail = signal("");
  /** The machine the failed action asked for, when it was one not connected: the way to connect it is offered then. */
  const errorMachine = signal("");
  const address = signal<HostAddress | null>(null);
  const hasConnected = signal(false);
  /** This run has been online at least once: the workspace, once shown, is not thrown away. */
  const everConnected = signal(false);
  const failures = signal(0);
  const paused = signal(false);
  const pairingIssue = signal<PairingIssue | undefined>();
  const lastOnline = signal<number | null>(null);
  const upgrades = createUpgradeWatch(recheckUpgrade, async (abortSignal) => {
    const isAborted = (): boolean => abortSignal.aborted;
    const current = untracked(state);
    if (!wire || current.status !== "open") {
      return "unavailable";
    }
    if (!current.ops.includes("upgrade.status")) {
      return "unknown";
    }
    if (abortSignal.aborted) {
      return "unavailable";
    }
    try {
      const reply = await call<unknown>(
        "upgrade",
        "status",
        {},
        { timeoutMs: AUTHED_GET_TIMEOUTS.probe },
      );
      if (isAborted()) {
        return "unavailable";
      }
      if (!isRecord(reply)) {
        return "unknown";
      }
      return { status: reply.status };
    } catch {
      return "unavailable";
    }
  });
  const taskOutput = createTaskOutput();
  cleanup(taskOutput.dispose);
  const upgradeChecking = signal(false);
  let checkGeneration = 0;
  let recheckPending = false;
  const upgradeCheck = signal<UpgradeCheckView>();
  const mac = createMacUpdate(
    {
      origin: () => hostIdentity(untracked(address)),
      online: () => untracked(state).status === "open",
      verifyRestart: async (id, commit) => {
        const at = untracked(address);
        if (!at || untracked(statusSignal) !== "incompatible") {
          return false;
        }
        const valid = await verifyRestart(at, id, commit);
        const result = untracked(upgrades.status);
        return (
          valid &&
          at === untracked(address) &&
          untracked(statusSignal) === "incompatible" &&
          result?.id === id &&
          result.state === "done" &&
          result.to === commit
        );
      },
      status: () => untracked(upgrades.status),
      check: () =>
        call<UpgradeCheckView>("upgrade", "check", {}, upgradeTimeout),
      start: (release) =>
        call<{ id: string }>(
          "upgrade",
          "start",
          { release, force: false },
          upgradeTimeout,
        ),
      follow: (id) => {
        upgrades.follow(id);
        const status = untracked(upgrades.status);
        if (status?.id === id && status.state !== "running") {
          recheckUpgrade();
        }
      },
    },
    options.macInstaller,
  );
  cleanup(mac.reset);
  let wire: Wire | undefined;
  const subscriptionWire = signal<Wire | undefined>();

  // Drop stale live-output indicators whenever a connected host leaves `"open"`.
  let wasOpen = false;
  effect(() => {
    const openNow = statusSignal() === "open";
    if (!openNow && wasOpen) {
      taskOutput.reset();
    }
    wasOpen = openNow;
  });

  // `reconnecting` that has lasted the grace period: what the app shows as disconnected.
  const disconnected = signal(false);
  let grace: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    if (statusSignal() !== "reconnecting") {
      clearTimeout(grace);
      grace = undefined;
      disconnected.set(false);
      return;
    }
    // Every failed attempt sets the status again: the period runs from the first.
    if (grace !== undefined || untracked(disconnected)) {
      return;
    }
    grace = setTimeout(() => {
      grace = undefined;
      disconnected.set(true);
    }, RECONNECT_GRACE_MS);
  });
  cleanup(() => {
    clearTimeout(grace);
  });

  let active = untracked(lifecycle) === "active";
  let route = untracked(network);

  function pausePairIfNeeded(): void {
    const idle =
      !active &&
      untracked(failures) >= 5 &&
      untracked(upgrades.status)?.state !== "running";
    if (
      (untracked(pairingIssue) !== undefined ||
        waitingForNetwork(untracked(address), untracked(network).online) ||
        idle) &&
      wire?.pauseRetries() === true
    ) {
      paused.set(true);
    }
  }

  function wake(): void {
    const at = untracked(address);
    if (isPaired(at)) {
      if (
        untracked(pairingIssue) !== undefined ||
        waitingForNetwork(at, untracked(network).online)
      ) {
        return;
      }
      if (untracked(paused)) {
        failures.set(0);
        paused.set(false);
      }
      // Allow pairing and SSH startup their full handshake window. Once open,
      // the ping travels through the encrypted pipe to the Host.
      wire?.wake(
        at.relay.pair || (at.tunnel && untracked(statusSignal) !== "open")
          ? undefined
          : PAIRED_WAKE_MS,
      );
    } else if (untracked(paused) && at) {
      start(at, { keepWorkspace: true });
    } else {
      wire?.wake();
    }
  }

  effect(() => {
    const now = lifecycle() === "active";
    const link = network();
    const resumed = now && !active;
    const routeChanged =
      route.kind !== link.kind ||
      (route.cellularData === "restricted" &&
        link.cellularData === "notRestricted");
    const leaving = !now && active;
    route = link;
    active = now;
    untracked(() => {
      const at = address();
      const paired = isPaired(at);
      if (paired && (!now || waitingForNetwork(at, link.online))) {
        pausePairIfNeeded();
      } else if (resumed || (paired && routeChanged)) {
        wake();
      }
      if (leaving) {
        void cache?.flush();
      }
    });
  });

  // The retries gave up: the app stays given up for a while (a phone saves its battery), but not
  // forever — nothing may ever wake a desktop window that just sits there open, so the host is
  // tried again by itself, the same restart the foreground makes.
  let revive: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    clearTimeout(revive);
    revive = undefined;
    if (!paused()) {
      return;
    }
    const at = untracked(address);
    if (!at || isPaired(at)) {
      return;
    }
    revive = setTimeout(() => {
      revive = undefined;
      if (untracked(paused) && untracked(address) === at) {
        start(at, { keepWorkspace: true });
      }
    }, GIVEN_UP_RETRY_MS);
  });
  cleanup(() => {
    clearTimeout(revive);
  });

  /**
   * Opens the wire to `next`, or closes it. `keepWorkspace` is for the app waking up and
   * reconnecting by itself: the user did not ask for anything, so what they had open stays on
   * screen. Every other call starts over at the connection page.
   */
  function start(
    next: HostAddress | null,
    options: { keepWorkspace?: boolean } = {},
  ): void {
    const previousWire = wire;
    wire = undefined;
    previousWire?.close();
    clearAhead();
    openedSessions.delete(api);
    taskOutput.reset();
    void cache?.flush();
    cache = undefined;
    cachePreviewList.set(undefined);
    if (options.keepWorkspace !== true) {
      everConnected.set(false);
    }
    const previous = untracked(address);
    if (!next || !sameHostIdentity(previous, next)) {
      recheckPending = false;
      mac.reset();
    }
    pairingIssue.set(undefined);
    address.set(next);
    state.set(initialWireState());
    if (
      options.keepWorkspace !== true &&
      (!next || !sameHostIdentity(previous, next))
    ) {
      for (const target of [...sectionSignals.keys()]) {
        if (target.includes(".")) {
          sectionSignals.delete(target);
        }
      }
      for (const target of [...missingSignals.keys()]) {
        if (target.includes(".")) {
          missingSignals.delete(target);
        }
      }
      for (const target of [...presenceSignals.keys()]) {
        if (target.includes(".")) {
          presenceSignals.delete(target);
        }
      }
      for (const target of liveTargetSignals.keys()) {
        if (target.includes(".")) {
          liveTargetSignals.delete(target);
        }
      }
    }
    error.set("");
    errorDetail.set("");
    errorMachine.set("");
    failures.set(0);
    paused.set(false);
    hasConnected.set(false);
    resetUpgradeCheck();
    upgrades.start(next);
    if (!next) {
      subscriptionWire.set(undefined);
      if (previousWire) {
        dropKept(previousWire);
      }
      return;
    }
    const preview = createChatCache(next);
    cache = preview;
    const paired = isPaired(next);
    const connection = new Wire({
      compactState: (target): boolean => taskTarget.test(target),
      ...(next.tunnel
        ? {
            handshakeTimeoutMs:
              RELAY_LIMITS.sshConnectMs +
              RELAY_LIMITS.attachDeadlineMs +
              RELAY_LIMITS.challengeTimeoutMs,
          }
        : {}),
      ...(paired
        ? {
            retryDelayMs: (retry: number): number =>
              pairedRetryDelay(retry, untracked(address)),
          }
        : {}),
      open: (events) => {
        const current = untracked(address) ?? next;
        if (waitingForNetwork(current, untracked(network).online)) {
          events.close();
          return { send(): void {}, close(): void {} };
        }
        if (open) {
          return open(current, events);
        }
        const direct = (
          target: HostAddress,
          socketEvents: WireSocketEvents,
        ): WireSocket =>
          openDirectSocket(target, socketEvents, preview.hasList());
        if (!isPaired(current)) {
          return direct(current, events);
        }
        return openPairedSocket(current, events, {
          direct,
          onIssue(issue) {
            if (wire === connection) {
              pairingIssue.set(issue);
            }
          },
          onProfileChange(updatedRelay) {
            const latest = untracked(address);
            if (
              wire === connection &&
              latest?.relay?.deviceId === updatedRelay.deviceId &&
              latest.relay.relayHostId === updatedRelay.relayHostId
            ) {
              address.set({ ...latest, relay: updatedRelay });
            }
          },
        });
      },
      store: {
        getState: () => untracked(state),
        setState: (update) => {
          if (wire !== connection) {
            return;
          }
          const previous = untracked(state);
          const next = {
            ...previous,
            ...(typeof update === "function" ? update(previous) : update),
          };
          if (next.status === "open") {
            const prevMachines = targetEntry(previous.targets, "machines")
              ?.sections.list;
            const machines = next.targets.machines?.sections.list as
              | MachineView[]
              | undefined;
            if (previous.status !== "open" || machines !== prevMachines) {
              preview.identify(
                machines?.find((machine) => machine.kind === "primary")?.id,
              );
              const cachedList = preview.list();
              if (untracked(cachePreviewList) !== cachedList) {
                cachePreviewList.set(cachedList);
              }
            }
            const prevRows = targetEntry(previous.targets, "conversations")
              ?.sections.list;
            const rows = next.targets.conversations?.sections.list as
              | ConversationSummary[]
              | undefined;
            if (rows && rows !== prevRows) {
              preview.rememberList(rows);
              const cachedList = preview.list();
              if (untracked(cachePreviewList) !== cachedList) {
                cachePreviewList.set(cachedList);
              }
            }
          }
          // What the host says decides which rows a list has, so rows come and go as its
          // answer lands: they do it as a list does in this app (`reflow`), not with a jump.
          if (rowsMoved(previous, next)) {
            reflow();
          }
          noteDone(previous, next, completed);
          state.set(next);
        },
      },
      observer: {
        incompatible: (): void => {
          failures.set(1);
          upgrades.refresh();
          recheckUpgrade();
        },
        hello: () => {
          taskOutput.reset();
          lastOnline.set(Date.now());
          pairingIssue.set(undefined);
          hasConnected.set(true);
          everConnected.set(true);
          paused.set(false);
          failures.set(0);
          const ops = untracked(state).ops;
          if (ops.includes("upgrade.check") || ops.includes("upgrade.status")) {
            if (ops.includes("upgrade.check")) {
              void mac.restore();
            }
            upgrades.refresh();
            if (recheckPending && ops.includes("upgrade.check")) {
              recheckUpgrade();
            }
          }
        },
        dropped: () => {
          if (paired) {
            pausePairIfNeeded();
          }
          openedSessions.delete(connection);
          dropKept(connection);
          taskOutput.reset();
          upgrades.refresh();
        },
        attemptFailed: () => {
          const count = untracked(failures) + 1;
          if (count === 1 && untracked(hasConnected)) {
            lastOnline.set(Date.now());
          }
          failures.set(count);
          if (paired) {
            pausePairIfNeeded();
            return;
          }
          if (
            count >= 5 &&
            untracked(everConnected) &&
            untracked(upgrades.status)?.state !== "running"
          ) {
            wire?.close();
            paused.set(true);
          }
        },
      },
    });
    wire = connection;
    connection.onEvent("tasks", taskOutput.receiveWireEvent);
    subscriptionWire.set(connection);
    if (previousWire) {
      dropKept(previousWire);
    }
    if (open) {
      connection.connect();
    } else {
      void connectAfterPreview(connection, preview);
    }
  }

  /**
   * What the screen shows ahead of the host (#380): fields of a row (a task, a conversation) by
   * its id, set the moment a change is made and dropped once the host's own copy says the same,
   * or when the change failed (`optimistic`).
   */
  interface AheadField {
    value: unknown;
    turn: number;
    confirmed: WeakSet<Signal<unknown>>;
    timer?: ReturnType<typeof setTimeout>;
  }
  const ahead = signal(new Map<string, Map<string, AheadField>>());
  let aheadTurn = 0;

  // A list and a detail section can echo the edit in either order. Once one
  // has echoed a field, let its later updates through even during the hold.
  function confirmAhead(source: Signal<unknown>, value: unknown): void {
    const rows = untracked(ahead);
    if (rows.size === 0) {
      return;
    }
    for (const row of Array.isArray(value) ? value : [value]) {
      if (!hasRowId(row)) {
        continue;
      }
      const fields = rows.get(row.id);
      if (!fields) {
        continue;
      }
      for (const [name, field] of fields) {
        if (Object.is(row[name], field.value)) {
          field.confirmed.add(source);
        }
      }
    }
  }

  function withAhead(source: Signal<unknown>): unknown {
    const value = source();
    const rows = ahead();
    if (rows.size === 0 || value === null || typeof value !== "object") {
      return value;
    }
    const patch = (item: unknown): unknown => {
      if (!hasRowId(item)) {
        return item;
      }
      const fields = rows.get(item.id);
      if (!fields) {
        return item;
      }
      let result: Record<string, unknown> | null = null;
      for (const [name, field] of fields) {
        if (field.confirmed.has(source)) {
          continue;
        }
        result ??= { ...item };
        result[name] = field.value;
      }
      return result ?? item;
    };
    if (!Array.isArray(value)) {
      return patch(value);
    }
    const items: unknown[] = value;
    let result: unknown[] | null = null;
    for (const [index, item] of items.entries()) {
      const updated = patch(item);
      if (item === updated) {
        continue;
      }
      result ??= [...items];
      result[index] = updated;
    }
    return result ?? value;
  }

  function section<T extends KnownStateTarget, S extends StateSectionNameOf<T>>(
    target: T,
    key: S,
  ): StateSectionPayloadOf<T, S> | undefined;
  function section<T>(target: string, key: string): T | undefined;
  function section(target: string, key: string): unknown {
    return withAhead(sectionSignal(target, key));
  }

  function clearAhead(): void {
    const rows = untracked(ahead);
    if (rows.size === 0) {
      return;
    }
    for (const fields of rows.values()) {
      for (const entry of fields.values()) {
        if (entry.timer !== undefined) {
          clearTimeout(entry.timer);
        }
      }
    }
    ahead.set(new Map());
  }
  cleanup(clearAhead);
  function dropAhead(
    id: string,
    fieldNames: readonly string[],
    turn: number,
  ): void {
    const rows = untracked(ahead);
    const fields = rows.get(id);
    if (!fields) {
      return;
    }
    const remaining = new Map(fields);
    for (const field of fieldNames) {
      const entry = fields.get(field);
      if (entry?.turn !== turn) {
        continue;
      }
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
      }
      remaining.delete(field);
    }
    if (remaining.size === fields.size) {
      return;
    }
    const next = new Map(rows);
    if (remaining.size > 0) {
      next.set(id, remaining);
    } else {
      next.delete(id);
    }
    ahead.set(next);
  }

  /**
   * Shows `fields` on the row `id` everywhere at once, then does `work`: on success the row keeps
   * them until the host's copy has them (it usually sends it before it answers), on failure they
   * go and the error is the caller's to say where the change was made. Rows only: what the change
   * started on the host (a run, a notice) comes from the host as before.
   */
  async function optimistic<T>(
    id: string,
    fields: Record<string, unknown>,
    work: () => Promise<T>,
  ): Promise<T> {
    const turn = ++aheadTurn;
    const fieldNames = Object.keys(fields);
    const rowFields = new Map(untracked(ahead).get(id));
    for (const field of fieldNames) {
      const previous = rowFields.get(field);
      if (previous?.timer !== undefined) {
        clearTimeout(previous.timer);
      }
      rowFields.set(field, {
        turn,
        value: fields[field],
        confirmed: new WeakSet(),
      });
    }
    // The fields that decide which list a row is in, rather than what it says: the list it
    // leaves and the one it joins make way for it before it moves.
    if ("archived" in fields || "status" in fields || "snoozeUntil" in fields) {
      reflow();
    }
    ahead.update((rows) => new Map(rows).set(id, rowFields));
    try {
      const result = await work();
      // The host's copy is in by now, or is a moment away.
      const activeFields = untracked(ahead).get(id);
      if (activeFields !== undefined) {
        for (const field of fieldNames) {
          const entry = activeFields.get(field);
          if (entry === undefined || entry.turn !== turn) {
            continue;
          }
          entry.timer = setTimeout(
            dropAhead,
            optimisticHold,
            id,
            [field],
            turn,
          );
        }
      }
      return result;
    } catch (problem) {
      dropAhead(id, fieldNames, turn);
      throw problem;
    }
  }

  function list<
    T extends KnownStateTarget,
    S extends ArrayStateSectionNameOf<T>,
  >(target: T, key: S): StateListItemOf<T, S>[];
  function list<Given = never, Target extends string = string>(
    target: Target &
      ([Given] extends [never] ? DefaultListStateTarget : string),
    ...rest: [Given] extends [never] ? [] : [key?: string]
  ): ([Given] extends [never]
    ? Target extends DefaultListStateTarget
      ? StateListItemOf<Target, "list" & ArrayStateSectionNameOf<Target>>
      : never
    : Given)[];
  function list(target: string, key = "list"): unknown[] {
    return section<unknown[]>(target, key) ?? [];
  }

  /**
   * Call `target.action`. The names decide the answer's type, from the catalog
   * (`@yuki/client-contracts`), so a call need not say it; one that does say it keeps what it
   * said, for a plugin's target or a host whose answer the catalog does not write down yet.
   */
  function call<
    Given = never,
    Target extends string = string,
    Action extends string = string,
  >(
    target: Target,
    action: Action,
    args?: OperationArgsOf<Target, Action>,
    options?: WireCallOptions,
  ): Promise<CallResult<Given, Target, Action>>;
  async function call(
    target: string,
    chosenAction: string,
    args?: unknown,
    settings?: WireCallOptions,
  ): Promise<unknown> {
    if (!wire) {
      throw new Error(uiText("connectHostFirst"));
    }
    const result = await wire.call(target, chosenAction, args, settings);
    return result;
  }

  const agentsList = computed(() => list("agents"));
  const agentsById = computed(
    () => new Map(agentsList().map((agent) => [agent.id, agent])),
  );
  const deletedAgentsList = computed(() => section("agents", "deleted") ?? []);
  const deletedAgentsById = computed(
    () => new Map(deletedAgentsList().map((agent) => [agent.id, agent])),
  );
  const peopleList = computed(() =>
    agentsList().filter((agent) => !agent.systemRole),
  );
  const captainAgent = computed(() =>
    agentsList().find((agent) => agent.systemRole === "captain"),
  );
  const projectsList = computed(() => list("projects"));
  const projectsById = computed(
    () => new Map(projectsList().map((project) => [project.id, project])),
  );
  const deletedProjectsList = computed(
    () => section("projects", "deleted") ?? [],
  );
  const deletedProjectsById = computed(
    () =>
      new Map(deletedProjectsList().map((project) => [project.id, project])),
  );
  const machinesList = computed(() => list("machines"));
  /** This computer, as the machines list names it by id. */
  const primaryMachineId = computed(
    () => machinesList().find((one) => one.kind === "primary")?.id,
  );
  const primaryId = (): string | undefined => primaryMachineId();

  const archiveCounts = (): { chat: number; group: number } | undefined =>
    section("conversations", "archiveCounts");
  const conversationsList = computed((): ConversationSummary[] => {
    const live = section("conversations", "list") ?? cachePreviewList() ?? [];
    const archived = list("archivedConversations");
    if (archived.length === 0) {
      return live;
    }
    // Restoring publishes to two targets. Prefer the live copy while the second frame is in flight.
    const ids = new Set(live.map((item) => item.id));
    return [...live, ...archived.filter((item) => !ids.has(item.id))];
  });
  const conversationsById = computed(
    () => new Map(conversationsList().map((item) => [item.id, item])),
  );
  const conversations = (): ConversationSummary[] => conversationsList();
  const tasksList = computed((): BoardTaskView[] => {
    const raw = list("tasks");
    const rows = ahead();
    if (rows.size === 0) {
      return raw;
    }
    return raw.filter(
      (task) =>
        !(
          Boolean(task.archivedAt) &&
          Boolean(rows.get(task.id)?.get("archivedAt")?.value)
        ),
    );
  });
  const tasksById = computed(
    () => new Map(tasksList().map((task) => [task.id, task])),
  );
  const archivedTasksById = computed(
    () =>
      new Map(
        list<BoardTaskView>("tasks", "archived").map((task) => [task.id, task]),
      ),
  );
  const pendingList = computed(() =>
    list("inbox").filter((item) => item.status === "pending"),
  );

  /**
   * The names the third phase's refusals are said with, from the client's own lists, read as one
   * is worded (an agent by the agents list, a machine by the machines list; this computer as the
   * pickers call it).
   */
  const names: RefusalNames = {
    agent: (id) =>
      untracked(() => {
        const one = agentsById().get(id);
        return one
          ? { name: one.name, machineId: machineOfAgent(one, primaryId()) }
          : undefined;
      }),
    machine: (id) =>
      untracked(() => {
        if (id === primaryId()) {
          return uiText("sshHostThisComputer");
        }
        return (
          machinesList().find((one) => one.id === id)?.name ??
          list("sshHosts").find((one) => one.machineId === id)?.name
        );
      }),
    project: (id) => untracked(() => projectsById().get(id)?.name),
    conversation: (id) => untracked(() => conversationsById().get(id)?.name),
  };

  async function action<T>(work: () => Promise<T>): Promise<T | undefined> {
    error.set("");
    errorDetail.set("");
    errorMachine.set("");
    try {
      return await work();
    } catch (problem) {
      logProblem(problem);
      error.set(problemText(problem, names));
      errorDetail.set(problemHasDetail(problem) ? problemDetail(problem) : "");
      // A machine not connected is refused by its id: the banner offers the way to connect it.
      const refusal = machineRefusal(problem);
      errorMachine.set(
        refusal?.code === "machine_offline" ? (refusal.machineId ?? "") : "",
      );
      return undefined;
    }
  }

  function resetUpgradeCheck(): void {
    checkGeneration++;
    upgradeChecking.set(false);
    upgradeCheck.set(undefined);
  }

  // HTTP can report the result on either side of hello. Wait for both, even
  // if the user has already dismissed the result. Never replay upgrade.start.
  function recheckUpgrade(): void {
    resetUpgradeCheck();
    const connection = untracked(state);
    const status = untracked(upgrades.status);
    // A failed rollback may prevent any future hello. Show its recovery
    // instructions as soon as the supervisor reports the failure.
    if (isUpgradeFailure(status) || connection.status === "incompatible") {
      mac.checked();
    }
    recheckPending =
      connection.status !== "open" || status?.state === "running";
    if (wire && !recheckPending && connection.ops.includes("upgrade.check")) {
      void action(checkUpgrade);
    }
  }

  async function checkUpgrade(): Promise<void> {
    if (
      untracked(upgradeChecking) ||
      untracked(upgrades.status)?.state === "running"
    ) {
      return;
    }
    const generation = checkGeneration;
    upgradeChecking.set(true);
    try {
      const result = await call<UpgradeCheckView>(
        "upgrade",
        "check",
        {},
        upgradeTimeout,
      );
      if (generation === checkGeneration) {
        upgradeCheck.set(result);
        mac.checked(result);
      }
    } catch (problem) {
      if (generation === checkGeneration) {
        mac.checked();
        throw problem;
      }
    } finally {
      if (generation === checkGeneration) {
        upgradeChecking.set(false);
      }
    }
  }

  /**
   * Captain's conversation as a list row would show it. It is not a row of `conversations.list`
   * (the sidebar keeps Captain apart), so it comes with Captain's identity.
   */
  const captainConversation = (): ConversationSummary | undefined =>
    section<CaptainIdentitySection>("captain", "identity")?.conversation ??
    undefined;
  const api = {
    address,
    state,
    status: () => statusSignal(),
    stateError: (): string | undefined => stateErrorSignal(),
    ops: () => opsSignal(),
    missing: (target: string) => missingSignal(target)(),
    hasTarget: (target: string) => presenceSignal(target)(),
    hasLiveTarget: (target: string): boolean => liveTargetSignal(target)(),
    hasTargetOp: (target: string): boolean => opTargets().has(target),
    disconnected,
    error,
    errorDetail,
    errorMachine,
    failures,
    pairingIssue,
    paused,
    lastOnline,
    hasConnected,
    everConnected,
    start,
    subscriptionWire,
    section,
    list,
    call,
    onEvent: (target: string, listener: (event: WireEvent) => void) =>
      subscriptionWire()?.onEvent(target, listener) ?? ((): void => {}),
    taskStreaming: (
      task: Pick<
        BoardTaskView,
        "id" | "status" | "runStatus" | "runId" | "usage"
      >,
    ) => {
      if (statusSignal() !== "open" || !taskOutput.streaming(task)) {
        return false;
      }
      const liveSession = task.usage?.liveSessionId ?? "";
      return !pendingList().some((item) =>
        item.taskId !== undefined && item.taskId !== ""
          ? item.taskId === task.id
          : liveSession !== "" && item.sessionId === liveSession,
      );
    },
    receiveTaskOutput: taskOutput.receive,
    action,
    optimistic,
    mac,
    upgrade: upgrades.status,
    upgradeUnreachable: upgrades.unreachable,
    upgradeOutcome: upgrades.outcome,
    acknowledgeUpgrade: upgrades.acknowledge,
    upgradeCheck,
    upgradeChecking,
    checkUpgrade,
    recheckUpgrade,
    followUpgrade: upgrades.follow,
    watchUpgrade: upgrades.start,
    refreshUpgrade: upgrades.refresh,
    retry: () => {
      const at = untracked(address);
      if (isPaired(at) && untracked(paused)) {
        pairingIssue.set(undefined);
        wake();
      } else if (at) {
        start(at);
      }
    },
    reconnect: (): void => {
      const at = untracked(address);
      if (at && untracked(statusSignal) === "incompatible") {
        start(at, { keepWorkspace: true });
      } else if (isPaired(at)) {
        pairingIssue.set(undefined);
        wake();
      } else {
        wire?.retryNow();
      }
    },
    /** Reconnect now if the connection is down, else check the one that looks open. */
    wake,
    can: (op: string) => opsSet().has(op),
    names,
    agents: (): AgentView[] => agentsList(),
    primaryId,
    people: (): AgentView[] => peopleList(),
    captain: (): AgentView | undefined => captainAgent(),
    agent: (id: string | null | undefined) =>
      id !== undefined && id !== null && id !== ""
        ? agentsById().get(id)
        : undefined,
    deletedAgent: (id: string | null | undefined) =>
      id !== undefined && id !== null && id !== ""
        ? deletedAgentsById().get(id)
        : undefined,
    /** Display info for active or soft-deleted agents, for historical timelines, tasks, and usage. */
    agentDisplay: (
      id: string | null | undefined,
    ): AgentView | DeletedAgentView | undefined =>
      id !== undefined && id !== null && id !== ""
        ? (agentsById().get(id) ?? deletedAgentsById().get(id))
        : undefined,
    projects: (): ProjectView[] => projectsList(),
    deletedProjects: (): DeletedProjectView[] => deletedProjectsList(),
    deletedProject: (id: string | null | undefined) =>
      id !== undefined && id !== null && id !== ""
        ? deletedProjectsById().get(id)
        : undefined,
    /** Display info for active or soft-deleted projects, for historical tasks, chats, and messages. */
    projectDisplay: (
      id: string | null | undefined,
    ): ProjectView | DeletedProjectView | undefined =>
      id !== undefined && id !== null && id !== ""
        ? (projectsById().get(id) ?? deletedProjectsById().get(id))
        : undefined,
    conversations,
    archiveCounts,
    chatCache: () => cache,
    captainConversation,
    /** A conversation's row by id: a group from the list, or Captain's own. */
    conversation: (id: string | null | undefined) =>
      id !== undefined && id !== null && id !== ""
        ? (conversationsById().get(id) ??
          (captainConversation()?.id === id
            ? captainConversation()
            : undefined))
        : undefined,
    /** The tasks, less one archived ahead of the host (`optimistic`), as the host will send them. */
    tasks: (): BoardTaskView[] => tasksList(),
    /** O(1) lookup across active and archived tasks by id. */
    task: (id: string | null | undefined): BoardTaskView | undefined =>
      id !== undefined && id !== null && id !== ""
        ? (tasksById().get(id) ?? archivedTasksById().get(id))
        : undefined,
    pending: (): InteractionView[] => pendingList(),
  };
  return api;
}

export const Host = context<ReturnType<typeof createHost> | undefined>(
  undefined,
);
export function useHost() {
  const host = Host();
  if (!host) {
    throw new Error("The host context is missing.");
  }
  return host;
}

/**
 * How many recently left dynamic targets stay followed per connection so switching back between
 * tasks and conversations renders immediately without another subscribe RTT.
 */
const keptLimits = {
  conversations: 12,
  tasks: 12,
} as const;
type KeptKind = keyof typeof keptLimits;
type KeptPools = Record<KeptKind, Map<string, () => void>>;
/** Per connection, the dynamic targets left lately: the release of each, oldest first per kind. */
const keptReleases = new WeakMap<Wire, KeptPools>();
const conversationTarget = /^conversations\.[^.]+$/u;
const taskTarget = /^tasks\.[^.]+$/u;

function keptKindOf(name: string | undefined): KeptKind | undefined {
  if (name === undefined || name === "") {
    return undefined;
  }
  if (conversationTarget.test(name)) {
    return "conversations";
  }
  if (taskTarget.test(name)) {
    return "tasks";
  }
  return undefined;
}

function keptPoolOf(wire: Wire, kind: KeptKind): Map<string, () => void> {
  let pools = keptReleases.get(wire);
  if (!pools) {
    pools = {
      conversations: new Map(),
      tasks: new Map(),
    };
    keptReleases.set(wire, pools);
  }
  return pools[kind];
}

function dropKept(wire: Wire): void {
  const pools = keptReleases.get(wire);
  if (!pools) {
    return;
  }
  keptReleases.delete(wire);
  batch(() => {
    for (const pool of Object.values(pools)) {
      for (const drop of pool.values()) {
        drop();
      }
      pool.clear();
    }
  });
}

/**
 * Lets go of a target. Recently visited conversations (`conversations.<id>`) and task details
 * (`tasks.<id>`) stay followed in per-kind bounded LRU pools so returning to them renders
 * immediately without another subscribe RTT, and older entries unsubscribe cleanly once over limit.
 */
function release(
  wire: Wire | undefined,
  name: string | undefined,
  unsubscribe: () => void,
): void {
  const kind = keptKindOf(name);
  if (!wire || name === undefined || name === "" || !kind) {
    unsubscribe();
    return;
  }
  setLru(
    keptPoolOf(wire, kind),
    name,
    unsubscribe,
    keptLimits[kind],
    (drop) => {
      drop();
    },
  );
}

/** Follows `name` again, taking back a kept hold on it (`release`) once the new one is in place. */
function resubscribe(wire: Wire, name: string): () => void {
  const unsubscribe = wire.subscribe(name);
  const kind = keptKindOf(name);
  if (!kind) {
    return unsubscribe;
  }
  const pool = keptReleases.get(wire)?.[kind];
  const held = pool?.get(name);
  if (held && pool) {
    pool.delete(name);
    held();
  }
  return unsubscribe;
}

export function follow(target: () => string | undefined) {
  const host = useHost();
  let currentName: string | undefined;
  let currentWire: Wire | undefined;
  let unsubscribe: (() => void) | undefined;
  cleanup(() => {
    const drop = unsubscribe;
    const dropWire = currentWire;
    const dropName = currentName;
    unsubscribe = undefined;
    currentWire = undefined;
    currentName = undefined;
    if (!drop) {
      return;
    }
    if (dropWire && dropWire === untracked(host.subscriptionWire)) {
      release(dropWire, dropName, drop);
    } else {
      drop();
    }
  });
  effect(() => {
    const name = target();
    const wire = host.subscriptionWire();
    // A selector can read the whole host snapshot. Patches for the same target
    // must keep its subscription and its in-flight data intact.
    if (name === currentName && wire === currentWire) {
      return;
    }
    if (unsubscribe) {
      if (currentWire === wire) {
        release(currentWire, currentName, unsubscribe);
      } else {
        unsubscribe();
      }
    }
    currentName = name;
    currentWire = wire;
    unsubscribe =
      name !== undefined && name !== "" && wire
        ? resubscribe(wire, name)
        : undefined;
  });
  return (): void => {
    if (!unsubscribe || !currentWire) {
      return;
    }
    const wire = currentWire;
    const name = currentName;
    if (name !== undefined && name !== "") {
      const kind = keptKindOf(name);
      const pool = kind ? keptReleases.get(wire)?.[kind] : undefined;
      const held = pool?.get(name);
      if (held && pool) {
        pool.delete(name);
        held();
      }
    }
    unsubscribe();
    unsubscribe =
      name !== undefined && name !== "" ? wire.subscribe(name) : undefined;
  };
}

/** Share an in-flight resync, then remember its success until this connection drops. */
type SessionOpens = Map<string, Promise<unknown> | true>;
const openedSessions = new WeakMap<object, SessionOpens>();

/**
 * Follow a session's view (`sessions.<id>`). A session the host has not opened since it started
 * (a member not woken since a restart) is not a target yet and answers `target:missing`, so it is
 * opened first with `sessions.resync`, which is cheap for one already open, as the web app does.
 */
export function followSession(session: () => string | undefined): void {
  const host = useHost();
  const ready = signal<string | undefined>();
  async function openSession(): Promise<void> {
    const id = session();
    const wire = host.subscriptionWire();
    if (id === undefined || id === "" || host.status() !== "open") {
      ready.set(undefined);
      return;
    }
    const connection = wire ?? host;
    const opened: SessionOpens = openedSessions.get(connection) ?? new Map();
    let opening = opened.get(id);
    if (opening === true) {
      ready.set(id);
      return;
    }
    ready.set(undefined);
    if (!opening) {
      openedSessions.set(connection, opened);
      opening = host.call("sessions", "resync", { session: id });
      opened.set(id, opening);
    }
    try {
      await opening;
      opened.set(id, true);
    } catch {
      // Still try the subscription, but let the next visit retry resync.
      if (opened.get(id) === opening) {
        opened.delete(id);
      }
    }
    if (
      openedSessions.get(connection) === opened &&
      untracked(session) === id &&
      untracked(host.subscriptionWire) === wire &&
      untracked(host.state).status === "open"
    ) {
      ready.set(id);
    }
  }
  effect(() => {
    void openSession();
  });
  follow(() => {
    const id = ready();
    return id !== undefined && id !== "" ? `sessions.${id}` : undefined;
  });
}

export { clock, relativeTime } from "./time-format";
