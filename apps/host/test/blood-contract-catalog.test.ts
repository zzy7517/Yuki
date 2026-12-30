/**
 * Three-Layer Contract Catalog Gate (`carbon-n7-design.md` §2.5 F4):
 *
 * - Layer 1 (Core Static Catalog): inspects live `yuki-server host` `hello.ops` against
 *   `OPERATION_ACTIONS` and `hello.state` against `STATE_TARGET_SECTIONS` / `sectionsOfStateTarget`.
 *   Uses an explicit temporary ratchet for the `0a373505` legacy Blood-only ops/targets so ANY
 *   new non-canonical op, target, or section fails immediately while Wave 11A/11B burns the
 *   ratchet strictly down to 0.
 * - Layer 2 (Dynamic Plugin Namespace Isolation): verifies that dynamic plugin ops cannot collide
 *   with any static core target in `OPERATION_ACTIONS`, must belong to a plugin with `"wire:ops"`
 *   capability, and must match that plugin's declared `allowedWireTargets` prefix.
 * - Layer 3 (Per-Connection Caller Scope Filtering): verifies live scope enforcement (`call`,
 *   `subscribe`, live `pairing.revoke` eviction) and `hello.ops` / `hello.state` scope-filtering
 *   invariants against a live `yuki-server host` with full vs scoped device tokens.
 *
 * Uses isolated temporary directories and loopback TCP only. NEVER touches `~/.yuki`.
 */
import {
  OPERATION_ACTIONS,
  sectionsOfStateTarget,
  type HostPluginCapability,
} from "@yuki/client-contracts";
import {
  Wire,
  WireError,
  initialWireState,
  type WireState,
} from "@yuki/client-transport";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  validateStateSection,
  type SchemaValidationError,
} from "../../../packages/client-contracts/test/runtime-schema-validator";
import {
  launchStandaloneBloodHost,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const tempBaseDir = process.env.TMPDIR ?? "/tmp";

function resolveTestSqliteLib(): string | undefined {
  const fromEnv = process.env.YUKI_SQLITE_LIB?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  return existsSync(localSqlite350) ? localSqlite350 : undefined;
}

function decodeWsPayload(data: unknown): string | undefined {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    const bufs: Buffer[] = [];
    for (const part of data) {
      if (Buffer.isBuffer(part)) {
        bufs.push(part);
      }
    }
    return Buffer.concat(bufs).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface LiveWireClient {
  readonly wire: Wire;
  state(): WireState;
  readonly greeted: Promise<void>;
  readonly closed: Promise<{ code: number; reason: string }>;
  close(): void;
}

/** Connect to a host via the real `@yuki/client-transport` `Wire` (no raw hand-rolled frames). */
function connectRealWire(
  url: string,
  headers: Record<string, string> = {},
): LiveWireClient {
  let state = initialWireState();
  const store = {
    getState: (): WireState => state,
    setState: (
      update: Partial<WireState> | ((current: WireState) => Partial<WireState>),
    ): void => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
    },
  };
  let resolveHello: (() => void) | undefined = undefined;
  let rejectHello: ((err: Error) => void) | undefined = undefined;
  const greeted = new Promise<void>((resolve, reject) => {
    resolveHello = resolve;
    rejectHello = reject;
  });
  let resolveClose:
    | ((info: { code: number; reason: string }) => void)
    | undefined = undefined;
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    resolveClose = resolve;
  });

  const wire = new Wire({
    store,
    initialRetryMs: 60_000,
    maxRetryMs: 60_000,
    observer: {
      hello: () => {
        resolveHello?.();
      },
      incompatible: () => {
        rejectHello?.(new Error("wire protocol incompatible"));
      },
      attemptFailed: () => {
        rejectHello?.(new Error("wire connection failed before hello"));
      },
    },
    open: (events) => {
      const ws = new WebSocket(url, { headers });
      ws.once("open", () => {
        events.open();
      });
      ws.on("message", (data) => {
        const text = decodeWsPayload(data);
        if (text !== undefined) {
          events.message(text);
        }
      });
      ws.once("close", (code, reason) => {
        resolveClose?.({ code, reason: reason.toString("utf8") });
        events.close();
      });
      ws.on("error", () => {
        ws.close();
      });
      return {
        send: (text: string): void => {
          ws.send(text);
        },
        close: (): void => {
          ws.close();
        },
      };
    },
  });
  wire.connect();

  return {
    wire,
    state: () => state,
    greeted,
    closed,
    close: () => {
      wire.close();
    },
  };
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
  }
}

/* --------------------------------------------------------------------------
 * Layer 1: Core Static Catalog (`OPERATION_ACTIONS` & `STATE_TARGET_SECTIONS`)
 * -------------------------------------------------------------------------- */

const CANONICAL_OPERATION_SET = new Set<string>(
  Object.entries(OPERATION_ACTIONS).flatMap(([target, actions]) =>
    actions.map((action) => `${target}.${action}`),
  ),
);

const CORE_OPERATION_TARGETS = new Set<string>(Object.keys(OPERATION_ACTIONS));

/**
 * Temporary ratchet for the 63 legacy Blood-only op names present at baseline `0a373505`.
 *
 * Rules:
 * - NEVER add a new entry here. Any new non-canonical op fails Layer 1 immediately.
 * - As Wave 11A-Track4 / Wave 11B removes legacy names, delete them from this set until size === 0.
 */
export const KNOWN_LEGACY_NON_CANONICAL_OPS: ReadonlySet<string> = new Set([
  "auth.status",
  "devices.list",
  "devices.register",
  "devices.revoke",
  "agents.list",
  "projects.list",
  "conversations.list",
  "conversations.delete",
  "conversations.archive",
  "conversations.unarchive",
  "chat.send",
  "chat.approve",
  "chat.cancel",
  "sessions.list",
  "sessions.delete",
  "sessions.cancel",
  "tasks.run",
  "tasks.complete",
  "tasks.gate",
  "tasks.cleanupLock",
  "tasks.cancel",
  "tasks.dependencies.add",
  "tasks.dependencies.remove",
  "swarms.stopAll",
  "schedules.list",
  "schedules.trigger",
  "memory.sync",
  "memory.search",
  "memory.status",
  "library.mcp.upsert",
  "library.mcp.list",
  "library.skills.upsert",
  "library.skills.list",
  "terminal.open",
  "terminal.write",
  "terminal.resize",
  "terminal.close",
  "plugins.activate",
  "plugins.invoke",
  "plugins.disable",
  "plugins.status",
  "settings.get",
  "settings.set",
  "settings.list",
  "settings.delete",
  "workspaces.status",
  "artifacts.publish",
  "artifacts.read",
  "attachments.put",
  "attachments.get",
  "channels.create",
  "channels.list",
  "channels.send",
  "collab.mention",
  "pairing.createInvite",
  "pairing.redeem",
  "pairing.revoke",
  "pairing.status",
  "usage.summary",
  "usage.requests",
  "machines.list",
  "machines.status",
  "runtimes.list",
]);

/** Monotonic canonical ops floor (20 at `0a373505` -> 175 in Wave 11B -> 292 in Wave 12). */
const MIN_CANONICAL_BLOOD_OPS = 20;

/** Temporary `0a373505` delta ratchet for legacy non-canonical `hello.state` targets. */
export const KNOWN_LEGACY_NON_CANONICAL_STATE_TARGETS: ReadonlySet<string> =
  new Set(["runtimes", "settings"]);

/** Temporary `0a373505` delta ratchet for legacy non-canonical sections on canonical targets. */
export const KNOWN_LEGACY_NON_CANONICAL_STATE_SECTIONS: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  agents: new Set(["defaultAgentId"]),
  usage: new Set(["summary"]),
};

/** Temporary `0a373505` delta ratchet for missing eager sections on advertised canonical targets. */
export const KNOWN_MISSING_EAGER_STATE_SECTIONS: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  agents: new Set(["deleted"]),
  projects: new Set(["singleLeader", "deleted"]),
  conversations: new Set([
    "archiveCounts",
    "archiveSettings",
    "replySuggestions",
    "settings",
    "leaderInstructions",
    "leaderProfile",
    "memory",
    "globalLeader",
    "occupied",
  ]),
  tasks: new Set(["archived", "settings"]),
  usage: new Set([
    "agents",
    "days",
    "providers",
    "models",
    "routines",
    "hourly",
    "since",
    "customPrices",
    "pricing",
  ]),
};

/**
 * Temporary `0a373505` schema-drift ratchet for canonical state section payloads emitted on an
 * empty DB (e.g. `machines.list[0]` missing `MachineView` fields at `0a373505`).
 * Shrink strictly to empty as Wave 11B aligns every encoder to `@yuki/client-contracts`.
 */
const KNOWN_EMPTY_DB_SECTION_SCHEMA_DRIFT_PATHS: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  "machines.list": new Set([
    "machines.list[0].version",
    "machines.list[0].platform",
    "machines.list[0].install",
    "machines.list[0].protocol",
    "machines.list[0].updateError",
    "machines.list[0].tailnetNode",
    "machines.list[0].build",
  ]),
};

/* --------------------------------------------------------------------------
 * Layer 2: Dynamic Plugin Namespace Isolation (`carbon-n7-design.md` §2.5 F4)
 * -------------------------------------------------------------------------- */

export interface PluginWireManifest {
  readonly pluginId: string;
  readonly capabilities: readonly HostPluginCapability[];
  readonly allowedWireTargets: readonly string[];
}

export interface PublishedPluginOp {
  readonly pluginId: string;
  readonly op: string;
}

export const BUILTIN_PLUGIN_WIRE_MANIFESTS: readonly PluginWireManifest[] = [
  {
    pluginId: "yuki.generative-ui",
    capabilities: ["wire:ops", "workspace:read", "mcp:tools"],
    allowedWireTargets: ["generativeUi"],
  },
  {
    pluginId: "yuki.code-review",
    capabilities: [
      "wire:ops",
      "ui:actions",
      "workspace:read",
      "review:session",
      "storage:own",
    ],
    allowedWireTargets: ["codeReview"],
  },
  {
    pluginId: "yuki.market-watch",
    capabilities: ["wire:ops"],
    allowedWireTargets: ["marketWatch"],
  },
];

export const DECLARED_PLUGIN_WIRE_OPS: readonly PublishedPluginOp[] = [
  { pluginId: "yuki.generative-ui", op: "generativeUi.resolveDiff" },
  { pluginId: "yuki.code-review", op: "codeReview.get" },
  { pluginId: "yuki.code-review", op: "codeReview.run" },
  { pluginId: "yuki.code-review", op: "codeReview.setFindingStatus" },
  { pluginId: "yuki.market-watch", op: "marketWatch.watch" },
  { pluginId: "yuki.market-watch", op: "marketWatch.symbols" },
  { pluginId: "yuki.market-watch", op: "marketWatch.quotes" },
  { pluginId: "yuki.market-watch", op: "marketWatch.candles" },
];

function splitOpName(op: string): { target: string; action: string } | null {
  const idx = op.lastIndexOf(".");
  if (idx <= 0 || idx === op.length - 1) {
    return null;
  }
  return { target: op.slice(0, idx), action: op.slice(idx + 1) };
}

/**
 * Enforces F4 Layer 2 invariants on a set of dynamically published plugin wire ops:
 * 1. Owning plugin must exist and declare `"wire:ops"`.
 * 2. Op target MUST NOT collide with any core target in `OPERATION_ACTIONS`.
 * 3. Op target MUST match one of the plugin's declared `allowedWireTargets`.
 * 4. Op names MUST be unique (no two plugins may claim the same op).
 */
export function validateDynamicPluginOps(
  manifests: readonly PluginWireManifest[],
  publishedOps: readonly PublishedPluginOp[],
): string[] {
  const violations: string[] = [];
  const manifestMap = new Map<string, PluginWireManifest>();
  for (const manifest of manifests) {
    manifestMap.set(manifest.pluginId, manifest);
    for (const target of manifest.allowedWireTargets) {
      if (CORE_OPERATION_TARGETS.has(target)) {
        violations.push(
          `plugin "${manifest.pluginId}" declares forbidden core target "${target}"`,
        );
      }
    }
  }

  const owners = new Map<string, string>();
  for (const item of publishedOps) {
    const manifest = manifestMap.get(item.pluginId);
    if (manifest === undefined) {
      violations.push(
        `op "${item.op}" references undeclared plugin "${item.pluginId}"`,
      );
      continue;
    }
    if (!manifest.capabilities.includes("wire:ops")) {
      violations.push(
        `plugin "${item.pluginId}" lacks "wire:ops" capability required to publish "${item.op}"`,
      );
    }
    const parts = splitOpName(item.op);
    if (parts === null) {
      violations.push(
        `plugin "${item.pluginId}" published malformed op name "${item.op}"`,
      );
      continue;
    }
    if (CORE_OPERATION_TARGETS.has(parts.target)) {
      violations.push(
        `plugin "${item.pluginId}" cannot hijack core target "${parts.target}" via "${item.op}"`,
      );
    }
    const rootTarget = parts.target.split(".")[0] ?? parts.target;
    if (CORE_OPERATION_TARGETS.has(rootTarget)) {
      violations.push(
        `plugin "${item.pluginId}" cannot register under core root namespace "${rootTarget}" via "${item.op}"`,
      );
    }
    if (!manifest.allowedWireTargets.includes(parts.target)) {
      violations.push(
        `plugin "${item.pluginId}" published "${item.op}" outside allowedWireTargets [${manifest.allowedWireTargets.join(", ")}]`,
      );
    }
    const existingOwner = owners.get(item.op);
    if (existingOwner !== undefined) {
      violations.push(
        `duplicate plugin op "${item.op}" claimed by both "${existingOwner}" and "${item.pluginId}"`,
      );
    } else {
      owners.set(item.op, item.pluginId);
    }
  }
  return violations;
}

/* --------------------------------------------------------------------------
 * Layer 3: Per-Connection Caller Scope Filtering (`carbon-n7-design.md` §2.5 F4)
 * -------------------------------------------------------------------------- */

const READ_ACTIONS = new Set([
  "status",
  "list",
  "get",
  "read",
  "history",
  "search",
  "devices",
  "resources",
  "files",
  "versions",
  "readText",
  "readChunk",
  "resolve",
]);

function isAdminOnlyOp(target: string, action: string): boolean {
  return (
    target === "plugins" ||
    (target === "pairing" &&
      (action === "createInvite" || action === "revoke")) ||
    (target === "devices" && (action === "register" || action === "revoke")) ||
    (target === "relay" &&
      (action === "createPairingCode" || action === "revokeDevice"))
  );
}

/** Reference scope matcher mirroring `caller_permits_op` / F1 CallerContext. */
export function callerPermitsOp(
  scopes: readonly string[] | null,
  opName: string,
): boolean {
  if (scopes === null) {
    return true;
  }
  const parts = splitOpName(opName);
  if (parts === null) {
    return false;
  }
  const { target, action } = parts;
  const adminOnly = isAdminOnlyOp(target, action);
  const readAction = READ_ACTIONS.has(action);
  for (const sc of scopes) {
    if (sc === "*" || sc === "admin") {
      return true;
    }
    if (
      sc === opName ||
      sc === target ||
      sc === `${target}.*` ||
      sc === `${target}:${action}`
    ) {
      return true;
    }
    if (sc === "read" && readAction && !adminOnly) {
      return true;
    }
    if (sc === "client" && !adminOnly) {
      return true;
    }
  }
  return false;
}

export function callerPermitsStateTarget(
  scopes: readonly string[] | null,
  target: string,
): boolean {
  if (scopes === null) {
    return true;
  }
  const root = target.split(".")[0] ?? "";
  if (root === "") {
    return false;
  }
  const opTarget = root === "terminals" ? "terminal" : root;
  return (
    callerPermitsOp(scopes, `${opTarget}.read`) ||
    callerPermitsOp(scopes, `${opTarget}.list`) ||
    callerPermitsOp(scopes, `${opTarget}.status`)
  );
}

export function filterOpsForCaller(
  ops: readonly string[],
  scopes: readonly string[] | null,
): string[] {
  return ops.filter((op) => callerPermitsOp(scopes, op));
}

export function filterStateTargetsForCaller(
  targets: readonly string[],
  scopes: readonly string[] | null,
): string[] {
  return targets.filter((target) => callerPermitsStateTarget(scopes, target));
}

export interface ScopedHelloAudit {
  readonly leakedOps: string[];
  readonly droppedAuthorizedOps: string[];
  readonly leakedStateTargets: string[];
  readonly droppedAuthorizedTargets: string[];
}

export function auditScopedHello(
  fullOps: readonly string[],
  scopedOps: readonly string[],
  fullStateTargets: readonly string[],
  scopedStateTargets: readonly string[],
  scopes: readonly string[],
): ScopedHelloAudit {
  const expectedOps = new Set(filterOpsForCaller(fullOps, scopes));
  const actualOps = new Set(scopedOps);
  const leakedOps = scopedOps.filter((op) => !expectedOps.has(op));
  const droppedAuthorizedOps = [...expectedOps].filter(
    (op) => !actualOps.has(op),
  );

  const expectedTargets = new Set(
    filterStateTargetsForCaller(fullStateTargets, scopes),
  );
  const actualTargets = new Set(scopedStateTargets);
  const leakedStateTargets = scopedStateTargets.filter(
    (t) => !expectedTargets.has(t),
  );
  const droppedAuthorizedTargets = [...expectedTargets].filter(
    (t) => !actualTargets.has(t),
  );

  return {
    leakedOps,
    droppedAuthorizedOps,
    leakedStateTargets,
    droppedAuthorizedTargets,
  };
}

/* --------------------------------------------------------------------------
 * Test Fixtures & Cleanup
 * -------------------------------------------------------------------------- */

const tempDirs: string[] = [];
const hosts: StandaloneBloodHostHandle[] = [];
const clients: LiveWireClient[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tempBaseDir, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (clients.length > 0) {
    clients.pop()?.close();
  }
  while (hosts.length > 0) {
    const handle = hosts.pop();
    if (handle !== undefined) {
      await handle.stop().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/* --------------------------------------------------------------------------
 * Suite
 * -------------------------------------------------------------------------- */

describe("F4 Layer 2: Dynamic plugin namespace isolation", () => {
  it("validates all built-in plugin wire manifests and rejects core collisions, wrong prefixes, duplicates, and missing capabilities", () => {
    expect(
      validateDynamicPluginOps(
        BUILTIN_PLUGIN_WIRE_MANIFESTS,
        DECLARED_PLUGIN_WIRE_OPS,
      ),
    ).toEqual([]);

    // Core namespace collision must be rejected
    const coreCollision = validateDynamicPluginOps(
      BUILTIN_PLUGIN_WIRE_MANIFESTS,
      [{ pluginId: "yuki.market-watch", op: "tasks.create" }],
    );
    expect(coreCollision.some((v) => v.includes('core target "tasks"'))).toBe(
      true,
    );

    const coreManifestCollision = validateDynamicPluginOps(
      [
        {
          pluginId: "evil.plugin",
          capabilities: ["wire:ops"],
          allowedWireTargets: ["relay"],
        },
      ],
      [{ pluginId: "evil.plugin", op: "relay.revokeDevice" }],
    );
    expect(
      coreManifestCollision.some((v) => v.includes('core target "relay"')),
    ).toBe(true);

    // Prefix mismatch must be rejected
    const wrongPrefix = validateDynamicPluginOps(
      BUILTIN_PLUGIN_WIRE_MANIFESTS,
      [{ pluginId: "yuki.market-watch", op: "codeReview.run" }],
    );
    expect(wrongPrefix).toHaveLength(1);
    expect(wrongPrefix[0]).toContain("outside allowedWireTargets");

    // Duplicate ownership must be rejected
    const duplicate = validateDynamicPluginOps(
      [
        ...BUILTIN_PLUGIN_WIRE_MANIFESTS,
        {
          pluginId: "yuki.other-watch",
          capabilities: ["wire:ops"],
          allowedWireTargets: ["marketWatch"],
        },
      ],
      [
        { pluginId: "yuki.market-watch", op: "marketWatch.quotes" },
        { pluginId: "yuki.other-watch", op: "marketWatch.quotes" },
      ],
    );
    expect(duplicate).toHaveLength(1);
    expect(duplicate[0]).toContain('duplicate plugin op "marketWatch.quotes"');

    // Missing `"wire:ops"` capability must be rejected
    const missingCap = validateDynamicPluginOps(
      [
        {
          pluginId: "yuki.readonly-plugin",
          capabilities: ["history:read"],
          allowedWireTargets: ["customRead"],
        },
      ],
      [{ pluginId: "yuki.readonly-plugin", op: "customRead.list" }],
    );
    expect(missingCap).toHaveLength(1);
    expect(missingCap[0]).toContain('lacks "wire:ops" capability');
  });
});

describe("F4 Layer 3: Caller scope filtering contract helper", () => {
  it("detects leaked unauthorized ops, leaked state targets, and dropped authorized ops", () => {
    const fullOps = [
      "agents.create",
      "artifacts.list",
      "artifacts.read",
      "relay.revokeDevice",
      "plugins.setEnabled",
    ];
    const fullTargets = ["agents", "artifacts", "plugins", "relay"];
    const scopes = ["read", "artifacts.read"];

    const cleanOps = filterOpsForCaller(fullOps, scopes);
    const cleanTargets = filterStateTargetsForCaller(fullTargets, scopes);
    expect(cleanOps).toEqual(["artifacts.list", "artifacts.read"]);
    expect(cleanTargets).toEqual(["agents", "artifacts", "relay"]);

    expect(
      auditScopedHello(fullOps, cleanOps, fullTargets, cleanTargets, scopes),
    ).toEqual({
      leakedOps: [],
      droppedAuthorizedOps: [],
      leakedStateTargets: [],
      droppedAuthorizedTargets: [],
    });

    // Unfiltered hello leaking admin ops and plugins target is caught immediately
    const leaked = auditScopedHello(
      fullOps,
      fullOps,
      fullTargets,
      fullTargets,
      scopes,
    );
    expect(leaked.leakedOps).toEqual([
      "agents.create",
      "relay.revokeDevice",
      "plugins.setEnabled",
    ]);
    expect(leaked.leakedStateTargets).toEqual(["plugins"]);
    expect(leaked.droppedAuthorizedOps).toEqual([]);
  });
});

const hasBloodBin =
  process.platform !== "win32" &&
  (requireBloodBin || existsSync(bloodServerBin));

describe.skipIf(!hasBloodBin)(
  "F4 Live Blood Host Three-Layer Contract Catalog Gate",
  () => {
    it("publishes committed changes to live subscribers and refreshes after unsubscribe", async () => {
      const host = await launchStandaloneBloodHost({
        dataDir: makeTempDir("yuki-state-"),
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
      });
      hosts.push(host);
      const writer = connectRealWire(host.wsUrl);
      const reader = connectRealWire(host.wsUrl);
      clients.push(writer, reader);
      await Promise.all([writer.greeted, reader.greeted]);
      const agents = () => reader.state().targets.agents;
      const leave = reader.wire.subscribe("agents");
      await waitUntil(() => agents()?.version === 1, "first snapshot");
      await writer.wire.call("agents", "create", {
        id: "a",
        name: "First",
        runtime: "codex",
      });
      await waitUntil(
        () => agents()?.version === 2,
        "agent creation patch",
        2000,
      );
      expect(agents()?.sections.list).toContainEqual(
        expect.objectContaining({ name: "First" }),
      );
      expect(writer.state().targets.agents?.version).toBe(0);
      leave();
      await reader.wire.call("agents", "update", {
        agentId: "a",
        name: "Second",
      });
      const release = reader.wire.subscribe("agents");
      await waitUntil(
        () => agents()?.version === 1,
        "fresh snapshot after resubscription",
      );
      expect(agents()?.sections.list).toContainEqual(
        expect.objectContaining({ name: "Second" }),
      );
      release();
    });

    it("Layer 1 & 2: enforces static op catalog, state target/section catalog, and zero undeclared plugin ops on live yuki-server host", async () => {
      const dataDir = makeTempDir("yuki-blood-catalog-l1-");
      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
      });
      hosts.push(host);

      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const wireState = client.state();
      expect(wireState.status).toBe("open");

      // 1. No duplicate ops, all well-formed `target.action`
      const uniqueOps = new Set(wireState.ops);
      expect(uniqueOps.size).toBe(wireState.ops.length);
      for (const op of wireState.ops) {
        expect(splitOpName(op), `malformed op name "${op}"`).not.toBeNull();
      }

      // 2. Partition into canonical vs non-canonical ops; ANY new non-canonical op fails immediately!
      const canonicalOps: string[] = [];
      const nonCanonicalOps: string[] = [];
      for (const op of wireState.ops) {
        if (CANONICAL_OPERATION_SET.has(op)) {
          canonicalOps.push(op);
        } else {
          nonCanonicalOps.push(op);
        }
      }

      const unexpectedNonCanonical = nonCanonicalOps.filter(
        (op) => !KNOWN_LEGACY_NON_CANONICAL_OPS.has(op),
      );
      expect(
        unexpectedNonCanonical,
        "new non-canonical op added to yuki-server host (not in OPERATION_ACTIONS)",
      ).toEqual([]);
      expect(nonCanonicalOps.length).toBeLessThanOrEqual(
        KNOWN_LEGACY_NON_CANONICAL_OPS.size,
      );
      expect(canonicalOps.length).toBeGreaterThanOrEqual(
        MIN_CANONICAL_BLOOD_OPS,
      );

      // 3. Layer 2: with no `wire:ops` plugins enabled, zero dynamic plugin ops may appear in hello.ops
      const pluginOpNames = new Set(DECLARED_PLUGIN_WIRE_OPS.map((p) => p.op));
      const leakedPluginOps = wireState.ops.filter((op) =>
        pluginOpNames.has(op),
      );
      expect(leakedPluginOps).toEqual([]);

      // 4. Validate `hello.state` target names and section keys against `STATE_TARGET_SECTIONS`
      const advertisedTargets = Object.keys(wireState.targets);
      expect(advertisedTargets.length).toBeGreaterThan(0);

      for (const target of advertisedTargets) {
        const declaredSections = sectionsOfStateTarget(target);
        if (declaredSections === undefined) {
          expect(
            KNOWN_LEGACY_NON_CANONICAL_STATE_TARGETS.has(target),
            `unexpected non-canonical state target "${target}" in hello.state`,
          ).toBe(true);
          continue;
        }

        const targetState = wireState.targets[target];
        expect(targetState).toBeDefined();
        const sectionsObj = targetState?.sections ?? {};
        const actualKeys = Object.keys(sectionsObj);
        const declaredSet = new Set<string>(declaredSections);
        const allowedLegacyExtras =
          KNOWN_LEGACY_NON_CANONICAL_STATE_SECTIONS[target] ??
          new Set<string>();
        const allowedMissing =
          KNOWN_MISSING_EAGER_STATE_SECTIONS[target] ?? new Set<string>();

        const unexpectedSections = actualKeys.filter(
          (key) => !declaredSet.has(key) && !allowedLegacyExtras.has(key),
        );
        expect(
          unexpectedSections,
          `unexpected non-canonical sections on hello.state.${target}`,
        ).toEqual([]);

        const unexpectedMissing = declaredSections.filter(
          (key) => !Object.hasOwn(sectionsObj, key) && !allowedMissing.has(key),
        );
        expect(
          unexpectedMissing,
          `missing canonical sections on hello.state.${target}`,
        ).toEqual([]);

        // 5. Run TypeChecker runtime-schema-validator on every canonical section present!
        for (const key of actualKeys) {
          if (!declaredSet.has(key)) {
            continue;
          }
          const errors: SchemaValidationError[] = validateStateSection(
            target,
            key,
            sectionsObj[key],
          );
          const knownDrift =
            KNOWN_EMPTY_DB_SECTION_SCHEMA_DRIFT_PATHS[`${target}.${key}`] ??
            new Set<string>();
          const unexpectedErrors = errors.filter(
            (err) => !knownDrift.has(err.path),
          );
          expect(
            unexpectedErrors,
            `unexpected schema drift on hello.state.${target}.${key}`,
          ).toEqual([]);
        }
      }
    });

    it("Layer 3: enforces caller scope isolation on call, subscribe, live revocation, and scoped hello audit", async () => {
      const dataDir = makeTempDir("yuki-blood-catalog-l3-");
      const masterToken = "master-secret-token-for-layer3-gate-0123456789";
      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        authToken: masterToken,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
      });
      hosts.push(host);

      const master = connectRealWire(host.wsUrl, {
        authorization: `Bearer ${masterToken}`,
      });
      clients.push(master);
      await master.greeted;

      const fullOps = master.state().ops;
      const fullStateTargets = Object.keys(master.state().targets);
      expect(fullOps.length).toBeGreaterThanOrEqual(MIN_CANONICAL_BLOOD_OPS);

      expect(master.wire.can("pairing.createInvite")).toBe(true);
      const scopes = ["read", "artifacts.read"];
      const inviteRes = await master.wire.call("pairing", "createInvite", {
        label: "Layer3 Scoped Reader",
        ttlMs: 60_000,
        maxUses: 1,
        scopes,
      });
      expect(isRecord(inviteRes)).toBe(true);
      const inviteToken = isRecord(inviteRes) ? inviteRes.inviteToken : "";
      expect(typeof inviteToken).toBe("string");

      const redeemRes = await master.wire.call("pairing", "redeem", {
        inviteToken,
        deviceId: "dev-layer3-scoped",
        deviceName: "Scoped Reader",
        pubKey: "ed25519:layer3-reader",
      });
      expect(isRecord(redeemRes)).toBe(true);
      const scopedToken = isRecord(redeemRes) ? redeemRes.deviceToken : "";
      expect(typeof scopedToken).toBe("string");

      const scoped = connectRealWire(host.wsUrl, {
        authorization: `Bearer ${String(scopedToken)}`,
      });
      clients.push(scoped);
      await scoped.greeted;

      // 1. Live `call` enforcement: allowed read op succeeds; disallowed write & admin ops fail closed!
      const allowedList = await scoped.wire.call("artifacts", "list", {});
      expect(isRecord(allowedList)).toBe(true);

      for (const forbidden of [
        { target: "agents", action: "create", args: { name: "Blocked" } },
        {
          target: "settings",
          action: "set",
          args: { key: "k", value: "v" },
        },
        {
          target: "pairing",
          action: "createInvite",
          args: { label: "Escalate", scopes: ["*"] },
        },
      ]) {
        let caught: unknown = undefined;
        try {
          await scoped.wire.call(
            forbidden.target,
            forbidden.action,
            forbidden.args,
          );
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(WireError);
        if (caught instanceof WireError) {
          expect(caught.code).toBe("server");
          expect(caught.problem?.code).toBe("insufficient_scope");
        }
      }

      // 2. Live `subscribe` enforcement: unauthorized target triggers `insufficient_scope` error frame
      const unsub = scoped.wire.subscribe("plugins");
      await waitUntil(
        () => scoped.state().error?.includes("insufficient_scope") === true,
        "insufficient_scope error on unauthorized subscribe",
      );
      unsub();

      // 3. Audit scoped `hello.ops` and `hello.state` against Layer 3 invariants:
      //    - NEVER drops any authorized op or target.
      //    - NEVER exposes any op/target outside the host's full catalog.
      const scopedOps = scoped.state().ops;
      const response = await fetch(`${host.baseUrl}/api/v1/ops`, {
        headers: { Authorization: `Bearer ${String(scopedToken)}` },
      });
      expect(response.status).toBe(200);
      const catalog: unknown = await response.json();
      if (!isRecord(catalog) || !Array.isArray(catalog.ops)) {
        throw new Error("Missing HTTP capability catalog");
      }
      expect(
        catalog.ops.map((op: unknown) => (isRecord(op) ? op.name : null)),
      ).toEqual(scopedOps);
      const scopedTargets = Object.keys(scoped.state().targets);
      const audit = auditScopedHello(
        fullOps,
        scopedOps,
        fullStateTargets,
        scopedTargets,
        scopes,
      );
      expect(audit.leakedOps).toEqual([]);
      expect(audit.leakedStateTargets).toEqual([]);
      expect(audit.droppedAuthorizedOps).toEqual([]);
      expect(audit.droppedAuthorizedTargets).toEqual([]);
      const fullOpSet = new Set(fullOps);
      expect(scopedOps.filter((op) => !fullOpSet.has(op))).toEqual([]);

      // 4. Live revocation evicts the scoped WS connection immediately (`1001 device_revoked`)
      await master.wire.call("pairing", "revoke", {
        deviceId: "dev-layer3-scoped",
      });
      const closeInfo = await scoped.closed;
      expect(closeInfo).toEqual({ code: 1001, reason: "device_revoked" });
    });
  },
);
