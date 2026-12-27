// In-memory seams for replaying apps/host/src/tasks/browser.ts under plain Node.
// REAL:  TaskBrowsers, BrowserNodeRegistry, createSshBrowserNode, attachSshBrowserNodes, createWire.
// FAKE:  the wire's clock and timers (injected through createWire options), the SSH daemon's
//        JSON-RPC answers, the workspace lookup. No socket, no database, no file, no timer.
import { createWire } from "../../../../packages/host-core/src/pipe/wire-service.ts";
import { TaskBrowsers } from "../../../../apps/host/src/tasks/browser.ts";
import {
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_MAX_FRAME_BYTES,
} from "../../../../packages/client-contracts/src/index.ts";

export type AnyRecord = Record<string, any>;

export function makeClock(start = 1_700_000_000_000): {
  now: () => number;
  set(value: number): void;
} {
  let value = start;
  return { now: () => value, set: (next) => void (value = next) };
}

export function makeRealWire(clock: { now: () => number }): {
  wire: ReturnType<typeof createWire>;
  trace: string[];
  stateFrames: AnyRecord[];
  warnings: string[];
} {
  const timers = new Map<number, () => void>();
  let timerSeq = 0;
  const warnings: string[] = [];
  const wire = createWire({
    warn: (message) => void warnings.push(message),
    now: clock.now,
    schedule: (run) => {
      const id = ++timerSeq;
      timers.set(id, run);
      return id as never;
    },
    unschedule: (timer) => void timers.delete(timer as number),
  });
  const trace: string[] = [];
  const stateFrames: AnyRecord[] = [];
  wire.attachSink((addressed) => {
    const frame = addressed.frame as AnyRecord;
    if (frame.type === "event") {
      const data = frame.data as AnyRecord;
      if (frame.name === "state") {
        const s = data.state as AnyRecord;
        trace.push(
          `event "state" -> socket ${String(addressed.socketId)}: control=${s.control}${
            s.activeAgentLabel !== undefined
              ? ` label=${s.activeAgentLabel}`
              : ""
          } title=${s.title} loading=${s.loading} updatedAt=${s.updatedAt}`,
        );
      } else if (frame.name === "closed") {
        trace.push(
          `event "closed" -> socket ${String(addressed.socketId)}: tab=${data.browserId} reason=${data.reason}`,
        );
      } else {
        trace.push(
          `event "${String(frame.name)}" -> socket ${String(addressed.socketId)}`,
        );
      }
      return;
    }
    if (frame.type === "state") {
      const body = (frame.snapshot ?? frame.patch) as AnyRecord;
      const sections = body.sections as Record<string, AnyRecord>;
      stateFrames.push({ socketId: addressed.socketId, frame });
      trace.push(
        `state ${frame.snapshot !== undefined ? "snapshot" : "patch"} -> socket ${String(addressed.socketId)}: sections=${Object.keys(sections).join(",")}${
          sections.state !== undefined
            ? ` state.title=${sections.state.title} state.loading=${sections.state.loading} state.updatedAt=${sections.state.updatedAt}`
            : ""
        }`,
      );
      return;
    }
    trace.push(
      `frame ${String(frame.type)} -> socket ${String(addressed.socketId)}`,
    );
  });
  return { wire, trace, stateFrames, warnings };
}

export function makeState(
  browserId: string,
  options: {
    control?: "idle" | "human" | "secretTaint" | "agent";
    activeAgentLabel?: string;
    viewerCount?: number;
    url?: string;
    title?: string;
    loading?: boolean;
    consoleErrorCount?: number;
    canGoBack?: boolean;
    updatedAt?: number;
  } = {},
): AnyRecord {
  const common = {
    browserId,
    url: options.url ?? "https://example.com",
    title: options.title ?? "Example",
    loading: options.loading ?? false,
    canGoBack: options.canGoBack ?? false,
    canGoForward: false,
    consoleErrorCount: options.consoleErrorCount ?? 0,
    viewport: BROWSER_DEFAULT_VIEWPORT,
    viewerCount: options.viewerCount ?? 0,
    updatedAt: options.updatedAt ?? 1000,
  };
  if (options.control === "secretTaint") {
    return { ...common, control: "secretTaint", secretTaint: true };
  }
  if (options.control === "human") {
    return { ...common, control: "human", secretTaint: false };
  }
  if (options.control === "agent") {
    return {
      ...common,
      control: "agent",
      secretTaint: false,
      ...(options.activeAgentLabel !== undefined
        ? { activeAgentLabel: options.activeAgentLabel }
        : {}),
    };
  }
  return { ...common, control: "idle", secretTaint: false };
}

export function actionResult(state: AnyRecord): AnyRecord {
  return {
    kind: "action",
    state,
    effects: {
      urlChanged: false,
      url: state.url,
      title: state.title,
      newConsoleErrors: [],
      dialogsHandled: [],
      openedTabIds: [],
    },
  };
}

export function makeHarness(
  options: {
    machineId?: string;
    limits?: AnyRecord;
    where?: (
      owner: unknown,
      directoryId: string | undefined,
    ) => Promise<AnyRecord>;
  } = {},
): {
  browsers: InstanceType<typeof TaskBrowsers>;
  clock: ReturnType<typeof makeClock>;
  wire: ReturnType<typeof createWire>;
  trace: string[];
  stateFrames: AnyRecord[];
  warnings: string[];
} {
  const clock = makeClock();
  const { wire, trace, stateFrames, warnings } = makeRealWire(clock);
  const machineId = options.machineId ?? "mach-a";
  const browsers = new TaskBrowsers({
    wire,
    workspace: {
      where:
        options.where ??
        (async (owner: unknown): Promise<AnyRecord> => ({
          scope: `scope:${typeof owner === "string" ? owner : String((owner as AnyRecord).conversationId)}`,
          path: "/nonexistent/workspace",
          machineId,
          local: false,
        })),
    },
    primary: { id: "primary-1", name: "Primary" },
    // Never created: this replay never opens a tab on the host node.
    dataDir: "/tla-ts-replay/never-created-data-dir",
    warn: (message) => void warnings.push(message),
    now: clock.now,
    timer: false,
    platform: "linux",
    arch: "x64",
    ...(options.limits !== undefined ? { limits: options.limits } : {}),
    createLocalEngine: () => {
      throw new Error(
        "the host Chromium engine must not be created by this replay",
      );
    },
  } as never);
  return { browsers, clock, wire, trace, stateFrames, warnings };
}

/** The far side of the SSH JSON-RPC: what a daemon answers, and which tabs it holds. */
export function makeFakeDaemon(options: {
  machineId: string;
  label?: string;
  aliases?: string[];
  /** Override per RPC method; receives (params, requestNumber). Return a promise to hold the reply. */
  handlers?: Record<string, (params: AnyRecord, requestNumber: number) => any>;
  maxTabs?: number;
}): {
  rpc: AnyRecord;
  /** Every RPC the host sent, in order, as "<method>[<detail>]". */
  requests: string[];
  daemonTabs: Map<string, { openedByRequest: number; closed: boolean }>;
  notify(method: string, params: AnyRecord): void;
  setOnline(value: boolean): void;
} {
  const requests: string[] = [];
  const daemonTabs = new Map<
    string,
    { openedByRequest: number; closed: boolean }
  >();
  const online = { value: true };
  let handler:
    | ((method: string, params: Record<string, unknown>) => void)
    | undefined;
  const capabilities = {
    managed: true,
    attach: true,
    headless: true,
    persistentProfiles: true,
    maxTabs: options.maxTabs ?? 16,
    maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
  };
  const defaults: Record<string, (params: AnyRecord, n: number) => any> = {
    "browser.probe": () => ({
      available: true,
      defaultMode: "managed",
      supportedModes: ["managed"],
      capabilities,
      activeTabs: daemonTabs.size,
      diagnostics: [],
    }),
    "browser.open": (params, n) => {
      const browserId = `tab-${String(n)}`;
      daemonTabs.set(browserId, { openedByRequest: n, closed: false });
      return {
        browserId,
        mode: params.mode ?? "managed",
        profile: { kind: "named", name: "default" },
        startedAt: 100 + n,
        state: makeState(browserId, { url: params.url }),
      };
    },
    "browser.close": (params) => {
      const held = daemonTabs.get(params.browserId);
      if (held !== undefined) {
        held.closed = true;
      }
      daemonTabs.delete(params.browserId);
      return { closed: true };
    },
    "browser.streamAttach": (params) => ({
      state: makeState(params.browserId, { viewerCount: 1 }),
      lastSeq: 0,
      maxFrameBytes: BROWSER_MAX_FRAME_BYTES,
      ackWindow: 1,
    }),
    "browser.streamDetach": () => ({ detached: true }),
    "browser.streamAck": () => ({ ok: true }),
  };
  const rpc = {
    machineId: options.machineId,
    label: options.label ?? options.machineId,
    ...(options.aliases !== undefined ? { aliases: options.aliases } : {}),
    platform: "linux",
    arch: "x64",
    isOnline: () => online.value,
    async request(method: string, params: AnyRecord): Promise<unknown> {
      const n = requests.length + 1;
      const detail =
        method === "browser.open"
          ? ""
          : method === "browser.close"
            ? `(${String(params.browserId)})`
            : method === "browser.command"
              ? `(${String(params.command.kind)}${params.command.kind === "control" ? `:${String(params.command.action.kind)}` : ""})`
              : "";
      requests.push(`${method}${detail}#${String(n)}`);
      const run = options.handlers?.[method] ?? defaults[method];
      if (run === undefined) {
        throw new Error(`fake daemon: no handler for ${method}`);
      }
      return run(params, n);
    },
    onNotification(
      next: (method: string, params: Record<string, unknown>) => void,
    ): () => void {
      handler = next;
      return () => {
        handler = undefined;
      };
    },
  };
  return {
    rpc,
    requests,
    daemonTabs,
    notify: (method, params) => handler?.(method, params),
    setOnline: (value) => void (online.value = value),
  };
}

/** Let every pending microtask (and nothing else) run. */
export function flush(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

export async function tabsOf(
  browsers: InstanceType<typeof TaskBrowsers>,
  owner: string,
): Promise<
  Array<{
    browserId: string;
    control: string;
    label: string | undefined;
    open: boolean;
  }>
> {
  const { browsers: list } = await browsers.list(owner, undefined);
  return list.map((b) => ({
    browserId: b.browserId,
    control: b.control,
    label: b.activeAgentLabel,
    open: b.open,
  }));
}

export function showTabs(
  tabs: ReturnType<typeof tabsOf> extends Promise<infer T> ? T : never,
): string {
  return `[${tabs.map((t) => `${t.browserId}:${t.control}${t.label !== undefined ? `(${t.label})` : ""}`).join(", ")}]`;
}

export async function outcome(promise: Promise<unknown>): Promise<string> {
  try {
    const value = await promise;
    return `resolved ${JSON.stringify(value)}`;
  } catch (error) {
    const e = error as AnyRecord;
    const code = e?.problem?.code ?? e?.code;
    return `rejected ${code !== undefined ? `${String(code)}: ` : ""}${error instanceof Error ? error.message : String(error)}`;
  }
}
