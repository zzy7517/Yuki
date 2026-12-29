/*
 * Wave 4 Track 7: Cross-Path Integration Test Suite (`docs/blood-server-migration.md`
 * "交叉联调"):
 *
 * Exercises the REAL production `startHost()` + compiled Blood `yuki-server broker` +
 * Blood Native ACP (`mock-acp-agent.mjs`) + real local Relay (`startRelayServer`) +
 * real temp SQLite & temp Git repos (zero fake no-ops, legacy TS `Sessions.open`
 * hard-disabled on every Host boot, NEVER touches live `~/.yuki`).
 *
 * Covers:
 * 1. Standalone Devbox Host via real Relay (T11, desktop/Mac Host offline) driving
 *    Tasks (T04) in real Git worktrees (T05), Schedules (T12), Blood ACP sessions
 *    (T02/T03) with interactive tool approval & MCP catalog (T09), validated HTML
 *    artifacts (T13), client disconnect & standalone Host restart while Blood Broker
 *    + Agent remain alive, followed by reconnect verification of:
 *    - T10 single-delivery & Relay `clientMutationId` deduplication (0 duplicates),
 *    - T08 memory indexing strictly committed results (0 rolled-back entries,
 *      `remote_seq` untouched across rollback),
 *    - T07 Blood `machine.resources` active ACP process-tree attribution,
 *    - T05 worktree pre-delete check refusing to delete a running task's worktree.
 * 2. Direct Path Without T11 Relay:
 *    - Direct local WebSocket loopback + Blood Broker + Blood ACP + task & chat tool
 *      execution + client disconnect + Host restart reattach + T07/T10 invariants,
 *    - Direct simulated-SSH loopback (`sshyard`) + SSH disconnect + offline ADR-0013
 *      schedule guard refusal (`machine_offline`) + reconnect recovery.
 */
import { clientHello } from "@yuki/client-wire-proto";
import {
  buildDeviceAuthMessage,
  E2EE_VERSION,
  E2eePayloadType,
  E2eeSession,
  exportKeyPair,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  importEd25519PublicKey,
  parsePairingOffer,
  randomTokenB64Url,
  RELAY_PROTOCOL_VERSION,
  sha256B64Url,
  signEd25519,
  verifyEd25519,
  type E2eeAuth,
  type E2eeReady,
  type E2eeHello,
  type PairingOfferV2,
} from "@yuki/relay-contract";
import { startRelayServer, type RelayServer } from "@yuki/relay/server";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { startHost, type Host } from "../src/host";
import { connect, section, until } from "./client";
import { repository, scratchDirectory, yard } from "./sshyard";

const repoRoot = resolvePath(import.meta.dirname, "../../..");
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  join(
    repoRoot,
    "native",
    "server",
    "dist",
    process.platform === "win32" ? "yuki-server.exe" : "yuki-server",
  );
const mockAcpAgentPath = join(
  repoRoot,
  "apps/host/test/fixtures/mock-acp-agent.mjs",
);
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const linuxBloodTest = it.skipIf(
  process.platform !== "linux" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);
const posixBloodTest = it.skipIf(
  process.platform === "win32" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);

type JsonRecord = Record<string, unknown>;

function forbidLegacy(): never {
  throw new Error(
    "LEGACY TS SESSIONS.OPEN INVOKED DURING BLOOD CROSS-PATH E2E RUN",
  );
}

function requirePresent<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(text: string, label: string): JsonRecord {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object for ${label}`);
  }
  return parsed;
}

function readRecord(
  obj: JsonRecord | undefined,
  key: string,
  label: string,
): JsonRecord {
  const value = obj?.[key];
  if (!isRecord(value)) {
    throw new Error(`Expected object at ${label}`);
  }
  return value;
}

function readString(
  obj: JsonRecord | undefined,
  key: string,
  label: string,
): string {
  const value = obj?.[key];
  if (typeof value !== "string") {
    throw new TypeError(`Expected string at ${label}`);
  }
  return value;
}

function readNumber(
  obj: JsonRecord | undefined,
  key: string,
  label: string,
): number {
  const value = obj?.[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`Expected number at ${label}`);
  }
  return value;
}

function readArray(
  obj: JsonRecord | undefined,
  key: string,
  label: string,
): unknown[] {
  const value = obj?.[key];
  if (!Array.isArray(value)) {
    throw new TypeError(`Expected array at ${label}`);
  }
  return value;
}

function readAskRequestId(row: {
  readonly data: Record<string, unknown>;
}): string | undefined {
  const raw: unknown = row.data.ask;
  if (!isRecord(raw)) {
    return undefined;
  }
  return typeof raw.requestId === "string" ? raw.requestId : undefined;
}

function readTimelineAskRequestId(row: unknown): string | undefined {
  if (!isRecord(row) || !isRecord(row.data)) {
    return undefined;
  }
  return readAskRequestId({ data: row.data });
}

function parseE2eeReady(raw: unknown): E2eeReady {
  if (!isRecord(raw)) {
    throw new Error("Expected e2eeReady object");
  }
  if (raw.v !== E2EE_VERSION) {
    throw new Error("Unexpected e2eeReady version");
  }
  return {
    v: E2EE_VERSION,
    sessionIdB64: readString(raw, "sessionIdB64", "e2eeReady.sessionIdB64"),
    hostEphemeralPubB64: readString(
      raw,
      "hostEphemeralPubB64",
      "e2eeReady.hostEphemeralPubB64",
    ),
    hostNonceB64: readString(raw, "hostNonceB64", "e2eeReady.hostNonceB64"),
  };
}

function toBuffer(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) {
    return raw;
  }
  if (Array.isArray(raw)) {
    return Buffer.concat(
      raw.map((part) => (Buffer.isBuffer(part) ? part : Buffer.from([]))),
    );
  }
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(raw);
  }
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return Buffer.from(String(raw), "utf8");
}

interface RelayedCallResponse {
  readonly ok: boolean;
  readonly result?: JsonRecord;
  readonly problem?: JsonRecord;
}

interface RelayedWireClient {
  readonly ws: WebSocket;
  readonly hello: JsonRecord;
  readonly resumeCommitted: boolean;
  call(
    target: string,
    action: string,
    args?: JsonRecord,
  ): Promise<RelayedCallResponse>;
  snapshot(target: string): Promise<JsonRecord>;
  waitClose(): Promise<{ code: number; reason: string }>;
  close(): void;
}

async function dialRelayedHost(options: {
  readonly offer: Pick<
    PairingOfferV2,
    "relayHostId" | "hostX25519PubB64" | "hostEd25519PubB64" | "pairNonce"
  > & { readonly relay: { readonly url: string } };
  readonly deviceId: string;
  readonly deviceKeyPair: Awaited<ReturnType<typeof generateEd25519KeyPair>>;
  readonly credential: string;
  readonly mode: "pair" | "device";
  readonly resumeToken?: string;
  readonly trackSocket: (ws: WebSocket) => void;
}): Promise<RelayedWireClient> {
  const clientEph = await generateX25519KeyPair();
  const exportedClientEph = await exportKeyPair(clientEph);
  const e2eeHello: E2eeHello = {
    v: E2EE_VERSION,
    clientEphemeralPubB64: exportedClientEph.publicKeyB64,
    clientNonceB64: randomTokenB64Url(32),
  };
  const ws = new WebSocket(
    `${options.offer.relay.url}/v1/connect/${options.offer.relayHostId}`,
  );
  options.trackSocket(ws);

  const incoming: { data: Buffer; isBinary: boolean }[] = [];
  let waiter:
    | ((frame: { data: Buffer; isBinary: boolean }) => void)
    | undefined = undefined;
  let closedInfo: { code: number; reason: string } | undefined = undefined;
  let closeWaiter:
    | ((info: { code: number; reason: string }) => void)
    | undefined = undefined;

  ws.on("message", (raw, isBinary) => {
    const data = toBuffer(raw);
    if (waiter !== undefined) {
      const resolve = waiter;
      waiter = undefined;
      resolve({ data, isBinary });
    } else {
      incoming.push({ data, isBinary });
    }
  });
  ws.on("close", (code, reason) => {
    closedInfo = { code, reason: reason.toString("utf8") };
    closeWaiter?.(closedInfo);
  });

  const nextFrame = async (): Promise<{ data: Buffer; isBinary: boolean }> => {
    const queued = incoming.shift();
    if (queued !== undefined) {
      return queued;
    }
    if (closedInfo !== undefined) {
      throw new Error(
        `closed ${String(closedInfo.code)}: ${closedInfo.reason}`,
      );
    }
    return new Promise((resolve, reject) => {
      const onClose = (code: number, reason: Buffer): void => {
        waiter = undefined;
        reject(new Error(`closed ${String(code)}: ${reason.toString("utf8")}`));
      };
      waiter = (frame) => {
        ws.off("close", onClose);
        resolve(frame);
      };
      ws.once("close", onClose);
    });
  };

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });

  ws.send(
    JSON.stringify({
      type: "relay-auth",
      v: RELAY_PROTOCOL_VERSION,
      credential: options.credential,
      deviceId: options.deviceId,
      e2eeHello,
    }),
  );

  const helloRaw = await nextFrame();
  const relayHello = parseJsonRecord(
    helloRaw.data.toString("utf8"),
    "relayHello",
  );
  expect(relayHello.ok).toBe(true);

  const cipher = await E2eeSession.forClient({
    relayHostId: options.offer.relayHostId,
    hostX25519PubB64: options.offer.hostX25519PubB64,
    clientEphemeralPrivateKey: clientEph.privateKey,
    hello: e2eeHello,
    ready: parseE2eeReady(relayHello.e2eeReady),
  });

  const devSer = await exportKeyPair(options.deviceKeyPair);
  let authMsg: E2eeAuth | undefined = undefined;
  if (options.mode === "pair") {
    const msg = buildDeviceAuthMessage(
      cipher.transcriptHashB64,
      options.deviceId,
      "pair",
      options.offer.pairNonce,
    );
    authMsg = {
      type: "e2ee-auth",
      v: E2EE_VERSION,
      mode: "pair",
      transcriptHashB64: cipher.transcriptHashB64,
      pairNonce: options.offer.pairNonce,
      deviceId: options.deviceId,
      deviceName: "CrossPath Phone",
      devicePubKeyB64: devSer.publicKeyB64,
      signatureB64: await signEd25519(options.deviceKeyPair.privateKey, msg),
      resumeTokenHash: await sha256B64Url(
        requirePresent(options.resumeToken, "resumeToken"),
      ),
      installReqId: randomTokenB64Url(12),
    };
  } else {
    const msg = buildDeviceAuthMessage(
      cipher.transcriptHashB64,
      options.deviceId,
      "device",
    );
    authMsg = {
      type: "e2ee-auth",
      v: E2EE_VERSION,
      mode: "device",
      transcriptHashB64: cipher.transcriptHashB64,
      deviceId: options.deviceId,
      signatureB64: await signEd25519(options.deviceKeyPair.privateKey, msg),
    };
  }

  ws.send(
    await cipher.encrypt(E2eePayloadType.AuthJson, JSON.stringify(authMsg)),
    { binary: true },
  );

  const authedRaw = await nextFrame();
  const authedDec = await cipher.decrypt(authedRaw.data);
  const auth = parseJsonRecord(
    cipher.decodeText(authedDec),
    "e2ee-authenticated",
  );
  expect(auth.type).toBe("e2ee-authenticated");
  expect(auth.transcriptHashB64).toBe(cipher.transcriptHashB64);
  const hostEdPub = await importEd25519PublicKey(
    options.offer.hostEd25519PubB64,
  );
  expect(
    await verifyEd25519(
      hostEdPub,
      readString(auth, "hostSignatureB64", "auth.hostSignatureB64"),
      `yuki-host-auth-v1\n${cipher.transcriptHashB64}\n${options.deviceId}`,
    ),
  ).toBe(true);

  ws.send(await cipher.encrypt(E2eePayloadType.WireText, clientHello()), {
    binary: true,
  });

  const wireHelloRaw = await nextFrame();
  const wireHelloDec = await cipher.decrypt(wireHelloRaw.data);
  const wireHello = parseJsonRecord(
    cipher.decodeText(wireHelloDec),
    "wireHello",
  );
  expect(wireHello.type).toBe("hello");

  let reqSeq = 0;
  return {
    ws,
    hello: wireHello,
    resumeCommitted: auth.resumeCommitted === true,
    async call(target, action, args) {
      const requestId = `cp-${String(++reqSeq)}`;
      const sealed = await cipher.encrypt(
        E2eePayloadType.WireText,
        JSON.stringify({ op: "call", target, action, args, requestId }),
      );
      ws.send(sealed, { binary: true });
      for (;;) {
        const frame = await nextFrame();
        const dec = await cipher.decrypt(frame.data);
        const parsed = parseJsonRecord(cipher.decodeText(dec), "wireReply");
        if (parsed.type === "reply" && parsed.requestId === requestId) {
          return {
            ok: parsed.ok === true,
            ...(isRecord(parsed.result) ? { result: parsed.result } : {}),
            ...(isRecord(parsed.problem) ? { problem: parsed.problem } : {}),
          };
        }
      }
    },
    async snapshot(target) {
      ws.send(
        await cipher.encrypt(
          E2eePayloadType.WireText,
          JSON.stringify({ op: "subscribe", target }),
        ),
        { binary: true },
      );
      for (;;) {
        const frame = await nextFrame();
        const decoded = await cipher.decrypt(frame.data);
        const value = parseJsonRecord(cipher.decodeText(decoded), "wireState");
        if (
          value.type === "state" &&
          value.target === target &&
          isRecord(value.snapshot) &&
          isRecord(value.snapshot.sections)
        ) {
          return value.snapshot.sections;
        }
      }
    },
    async waitClose() {
      if (closedInfo !== undefined) {
        return closedInfo;
      }
      return new Promise((resolve) => {
        closeWaiter = resolve;
      });
    },
    close() {
      ws.close();
    },
  };
}

async function openPipeClient(
  port: number,
  token: string | undefined,
): Promise<ReturnType<typeof connect>> {
  const client = connect(
    `ws://127.0.0.1:${String(port)}/ws`,
    token === undefined ? {} : { authorization: `Bearer ${token}` },
  );
  await client.greeted;
  return client;
}

async function followTarget(
  client: ReturnType<typeof connect>,
  target: string,
): Promise<void> {
  client.wire.subscribe(target);
  await until(
    () => (client.state().targets[target]?.version ?? 0) > 0,
    `${target} to be followed`,
  );
}

function assertValidMachineSnapshot(machine: JsonRecord): void {
  expect(
    readNumber(machine, "sampledAt", "machine.sampledAt"),
  ).toBeGreaterThanOrEqual(0);
  const cpu = readRecord(machine, "cpu", "machine.cpu");
  const memory = readRecord(machine, "memory", "machine.memory");
  expect(
    readNumber(cpu, "logicalCores", "machine.cpu.logicalCores"),
  ).toBeGreaterThanOrEqual(1);
  if (cpu.percent !== null && cpu.percent !== undefined) {
    expect(
      readNumber(cpu, "percent", "machine.cpu.percent"),
    ).toBeGreaterThanOrEqual(0);
  }
  const usedBytes = readNumber(memory, "usedBytes", "machine.memory.usedBytes");
  const availableBytes = readNumber(
    memory,
    "availableBytes",
    "machine.memory.availableBytes",
  );
  const totalBytes = readNumber(
    memory,
    "totalBytes",
    "machine.memory.totalBytes",
  );
  expect(totalBytes).toBeGreaterThan(0);
  expect(usedBytes + availableBytes).toBe(totalBytes);
}

describe("Wave 4 Track 7: Blood Cross-Path Integration E2E (T02–T13)", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const fn of cleanups.splice(0).toReversed()) {
      await fn();
    }
  }, 60_000);

  linuxBloodTest(
    "Scenario 1: Standalone Devbox Host via Relay (desktop offline) drives Blood ACP Task + Worktree Guard + Resources + Memory + Artifacts + Schedules across Host restart",
    async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dir = scratchDirectory("yuki-cross-path-s1-");
      const isolatedHome = join(dir, "home");
      const dataDir = join(dir, "devbox-data");
      const worktreesDir = join(dir, "worktrees");
      const repoDir = join(dir, "git-repo");
      const brokerRoot = join(dir, "brokers");
      const relayDbPath = join(dir, "relay.sqlite");
      mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      vi.stubEnv("HOME", isolatedHome);
      repository(repoDir);

      const sockets: WebSocket[] = [];
      const activeHosts: Host[] = [];

      // 1. Start real local Relay (NO desktop/Mac Host exists anywhere in this scenario).
      const relay: RelayServer = await startRelayServer({
        port: 0,
        dbPath: relayDbPath,
        inviteCooldownMs: 0,
      });

      cleanups.push(async () => {
        for (const ws of sockets.splice(0)) {
          ws.terminate();
        }
        for (const host of activeHosts.splice(0).toReversed()) {
          await host.localDaemon?.stopBroker(true).catch(() => undefined);
          await host.stop().catch(() => undefined);
        }
        await relay.stop().catch(() => undefined);
        rmSync(dir, { recursive: true, force: true });
      });

      const bootDevbox = async (): Promise<Host> => {
        const host = await startHost({
          devbox: true,
          dataDir,
          worktreesDir,
          port: 0,
          timer: false,
          taskRuns: true,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            acpCommand: process.execPath,
            acpArgs: [mockAcpAgentPath, "--unique-session"],
            root: brokerRoot,
            fingerprint: "fp-cross-path-s1",
            idleMs: 60_000,
            unattendedMs: 60_000,
            remote: { helloMs: 5000, requestMs: 10_000 },
          },
        });
        activeHosts.push(host);
        vi.spyOn(host.product.sessions, "open").mockImplementation(
          forbidLegacy,
        );
        return host;
      };

      const devbox1 = await bootDevbox();
      const bridge1 = requirePresent(devbox1.relay, "devbox1.relay");
      bridge1.configure(relay.wsUrl);
      await until(
        () => bridge1.status().status === "connected",
        "devbox1 relay connected",
        10_000,
      );
      expect(relay.hosts()).toBe(1);

      // Pair simulated Phone directly to standalone Devbox via Relay (desktop/Mac Host offline).
      const pairing = await bridge1.createPairingCode({ mode: "relay-only" });
      const offer = requirePresent(
        parsePairingOffer(pairing.uri),
        "parsed pairing offer",
      );
      expect(offer.mode).toBe("relay-only");
      expect(offer.directOrigins).toEqual([]);

      const phoneId = randomTokenB64Url(12);
      const phoneKeyPair = await generateEd25519KeyPair();
      const resumeToken = randomTokenB64Url(32);

      const phone1 = await dialRelayedHost({
        offer,
        deviceId: phoneId,
        deviceKeyPair: phoneKeyPair,
        credential: offer.relay.inviteToken,
        mode: "pair",
        resumeToken,
        trackSocket: (ws) => {
          sockets.push(ws);
        },
      });
      expect(phone1.resumeCommitted).toBe(true);
      expect(relay.activeSplices()).toBe(1);

      const primaryMachineId = String(
        requirePresent(
          devbox1.store.value(
            "SELECT id FROM machine WHERE kind = 'primary' LIMIT 1",
          ),
          "primary machine id",
        ),
      );

      // 2. Provision real Git project, Blood ACP agent, T09 MCP catalog, and T12 Schedule over Relay.
      const addedProj = await phone1.call("projects", "add", {
        path: repoDir,
        name: "CrossPathRepo",
      });
      expect(addedProj.ok).toBe(true);
      const project = readRecord(addedProj.result, "project", "project");
      const projectId = readString(project, "id", "project.id");
      const projectDirs = readArray(
        project,
        "directories",
        "project.directories",
      );
      const firstDir = projectDirs[0];
      const directoryId = readString(
        isRecord(firstDir) ? firstDir : undefined,
        "id",
        "project.directories[0].id",
      );

      const createdAgent = await phone1.call("agents", "create", {
        name: "DevboxBloodAcp",
        runtime: "acp",
      });
      expect(createdAgent.ok).toBe(true);
      const agent = readRecord(createdAgent.result, "agent", "agent");
      const agentId = readString(agent, "id", "agent.id");
      const agentName = readString(agent, "name", "agent.name");

      // Register a T09 MCP server entry via Relay and verify persistence across restart.
      const addedMcp = await phone1.call("mcp", "add", {
        name: "cross-path-tools",
        transport: "stdio",
        command: process.execPath,
        args: ["-v"],
        agents: [],
      });
      expect(addedMcp.ok).toBe(true);

      // Initiate T12 Schedule over Relay & verify it never pollutes the task board.
      const createdSchedule = await phone1.call("schedules", "create", {
        name: "Devbox Nightly Check",
        prompt: "delayed-turn:20:50:20:schedule-ok",
        projectId,
        agentId,
        cron: "0 9 * * *",
        timezone: "UTC",
      });
      expect(createdSchedule.ok).toBe(true);
      const schedule = readRecord(
        createdSchedule.result,
        "schedule",
        "schedule",
      );
      const scheduleId = readString(schedule, "id", "schedule.id");
      expect(schedule.status).toBe("active");
      expect(devbox1.store.value("SELECT COUNT(*) FROM task")).toBe(0);

      // 3. Initiate T04 Task in real Git worktree (T05) with Blood ACP tool approval (T09).
      const taskCreateArgs: JsonRecord = {
        projectId,
        clientMutationId: "cross-path-task-mut-1",
        tasks: [
          {
            title: "CrossPath Worktree Task",
            description: "create-file:worktree-alpha.txt",
            assignee: agentId,
          },
        ],
      };
      const madeTask = await phone1.call("tasks", "create", taskCreateArgs);
      expect(madeTask.ok).toBe(true);
      const madeTasks = readArray(madeTask.result, "tasks", "tasks");
      const taskObj = isRecord(madeTasks[0]) ? madeTasks[0] : undefined;
      const taskId = readString(taskObj, "id", "task.id");
      const taskExecConvId = readString(
        taskObj,
        "executionConversationId",
        "task.executionConversationId",
      );

      // Wait until the Task creates its real Git worktree AND pauses at interactive tool approval.
      let taskWorktreePath = "";
      let taskReplyId = "";
      let taskReqId = "";
      await until(
        () => {
          const detail = devbox1.product.tasks.board.detail(taskId);
          const wt = detail?.workspaces?.[0]?.path;
          if (typeof wt !== "string" || wt === "" || !existsSync(wt)) {
            return false;
          }
          taskWorktreePath = wt;
          const rows = devbox1.product.engine.timeline.window(
            taskExecConvId,
            20,
          ).messages;
          const waiting = rows.find(
            (m) =>
              m.status === "waiting_for_input" &&
              readAskRequestId(m) !== undefined,
          );
          if (waiting === undefined) {
            return false;
          }
          taskReplyId = waiting.id;
          taskReqId = readAskRequestId(waiting) ?? "";
          return taskReqId !== "";
        },
        "task worktree created and paused at Blood ACP tool approval",
        20_000,
      );
      expect(taskWorktreePath).toContain(worktreesDir);
      expect(existsSync(taskWorktreePath)).toBe(true);

      const taskRunId = String(
        requirePresent(
          devbox1.store.value(
            "SELECT id FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
            taskId,
          ),
          "task_run id",
        ),
      );
      const taskSessionId = String(
        requirePresent(
          devbox1.store.value(
            "SELECT session_id FROM task_run WHERE id = ?",
            taskRunId,
          ),
          "task session id",
        ),
      );
      const taskNativeId = String(
        requirePresent(
          devbox1.store.value(
            "SELECT native_id FROM session WHERE id = ?",
            taskSessionId,
          ),
          "task native_id",
        ),
      );

      // 4. While the Task is actively running in its worktree:
      //    (a) T07 Blood `machine.resources` over Relay attributes the live ACP process tree.
      const resWhileRunning = await phone1.call("machines", "resources", {
        machineId: primaryMachineId,
      });
      expect(resWhileRunning.ok).toBe(true);
      const taskRes = requirePresent(resWhileRunning.result, "resources");
      expect(taskRes.platform).toBe("linux");
      expect(taskRes.sessionsSupported).toBe(true);
      assertValidMachineSnapshot(
        readRecord(taskRes, "machine", "taskRes.machine"),
      );
      const taskSessions = readArray(taskRes, "sessions", "taskRes.sessions");
      const taskSessionSample = taskSessions.find(
        (entry) => isRecord(entry) && entry.sessionId === taskNativeId,
      );
      expect(isRecord(taskSessionSample)).toBe(true);
      expect(taskSessionSample).toMatchObject({
        sessionId: taskNativeId,
        runtimeId: "acp",
        agentId,
        agentName,
        taskId,
        cwd: taskWorktreePath,
        running: true,
        memoryKind: "rss-sum",
        quality: "estimated-tree",
      });
      if (isRecord(taskSessionSample)) {
        expect(
          readNumber(taskSessionSample, "processCount", "processCount"),
        ).toBeGreaterThan(0);
        expect(
          readNumber(taskSessionSample, "memoryBytes", "memoryBytes"),
        ).toBeGreaterThan(0);
      }

      //    (b) T05 Worktree pre-delete check refuses deleting the running task's worktree!
      const taskWorkspaceKey = `task:${taskId}:${directoryId}`;
      const setClean = await phone1.call("workspaces", "setSettings", {
        finished: true,
      });
      expect(setClean.ok).toBe(true);

      const manualRemove = await phone1.call("workspaces", "remove", {
        keys: [taskWorkspaceKey],
        discardChanges: true,
        discardIgnoredFiles: true,
      });
      expect(manualRemove.ok).toBe(true);
      expect(manualRemove.result?.rows).toEqual([
        expect.objectContaining({
          key: taskWorkspaceKey,
          outcome: "kept",
          cause: "run-going",
        }),
      ]);

      const autoCleanup = await phone1.call("workspaces", "runNow");
      expect(autoCleanup.ok).toBe(true);
      expect(autoCleanup.result?.rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            key: taskWorkspaceKey,
            outcome: "kept",
            cause: "run-going",
          }),
        ]),
      );
      expect(existsSync(taskWorktreePath)).toBe(true);

      // 5. Approve T09 tool call over Relay -> Task completes in its worktree.
      const approveTaskTool = await phone1.call("conversations", "answerAsk", {
        conversationId: taskExecConvId,
        messageId: taskReplyId,
        requestId: taskReqId,
        answer: {
          kind: "answered",
          answers: { decision: { selected: ["allow_once"] } },
        },
      });
      expect(approveTaskTool.ok).toBe(true);
      expect(approveTaskTool.result?.answered).toBe(true);

      await until(
        () =>
          devbox1.store.value(
            "SELECT status FROM task_run WHERE id = ?",
            taskRunId,
          ) === "completed",
        "task run completed after tool approval",
        20_000,
      );
      expect(existsSync(join(taskWorktreePath, "worktree-alpha.txt"))).toBe(
        true,
      );
      expect(
        readFileSync(join(taskWorktreePath, "worktree-alpha.txt"), "utf8"),
      ).toContain("approved:worktree-alpha.txt");
      expect(
        Number(
          devbox1.store.value(
            "SELECT remote_seq FROM session WHERE id = ?",
            taskSessionId,
          ) ?? -1,
        ),
      ).toBeGreaterThan(0);

      // 6. T13 Publish a validated HTML artifact over Relay (+ reject unsafe Blood path).
      const badArtifact = await phone1.call("artifacts", "create", {
        title: "Unsafe Path",
        kind: "html",
        filename: "con.html",
        content: "<h1>blocked</h1>",
        projectId,
        taskId,
      });
      expect(badArtifact.ok).toBe(false);
      expect(badArtifact.problem?.code).toBe("bad_path");

      const reportHtml =
        "<!doctype html><html><body><h1>Devbox Report v1</h1><p>Task completed.</p></body></html>";
      const createdArtifact = await phone1.call("artifacts", "create", {
        title: "Devbox CrossPath Report",
        kind: "html",
        filename: "report.html",
        content: reportHtml,
        summary: "Initial validated HTML report",
        projectId,
        taskId,
        conversationId: taskExecConvId,
      });
      expect(createdArtifact.ok).toBe(true);
      const artifact = readRecord(
        createdArtifact.result,
        "artifact",
        "artifact",
      );
      const artifactId = readString(artifact, "id", "artifact.id");
      expect(artifact.currentVersion).toBe(1);

      // 7. Start a Blood ACP project chat turn over Relay paused at tool approval, enable
      //    T08 memory log, then disconnect Phone & restart standalone Devbox Host while
      //    Blood Broker + Agent stay alive!
      const createdChat = await phone1.call("conversations", "create", {
        projectId,
        name: "DevboxRestartChat",
        agentIds: [agentId],
      });
      expect(createdChat.ok).toBe(true);
      const chat = readRecord(
        createdChat.result,
        "conversation",
        "conversation",
      );
      const chatId = readString(chat, "id", "conversation.id");

      const sentChat = await phone1.call("conversations", "send", {
        conversationId: chatId,
        text: "usage-tool:relay-beta.txt:150:40",
      });
      expect(sentChat.ok).toBe(true);
      const sentReplies = readArray(sentChat.result, "replies", "replies");
      const firstReply = isRecord(sentReplies[0]) ? sentReplies[0] : undefined;
      const chatReplyId = readString(firstReply, "id", "chatReplyId");

      let chatAskReqId = "";
      await until(
        () => {
          const rows = devbox1.product.engine.timeline.window(
            chatId,
            20,
          ).messages;
          const waiting = rows.find(
            (m) =>
              m.id === chatReplyId &&
              m.status === "waiting_for_input" &&
              readAskRequestId(m) !== undefined,
          );
          if (waiting === undefined) {
            return false;
          }
          chatAskReqId = readAskRequestId(waiting) ?? "";
          return chatAskReqId !== "";
        },
        "chat paused at Blood ACP tool approval before Host restart",
        15_000,
      );

      const chatSessionId = String(
        requirePresent(
          devbox1.store.value(
            "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
            chatId,
            agentId,
          ),
          "chat session id",
        ),
      );
      const chatNativeId = String(
        requirePresent(
          devbox1.store.value(
            "SELECT native_id FROM session WHERE id = ?",
            chatSessionId,
          ),
          "chat native id",
        ),
      );
      const brokerPidBefore = requirePresent(
        devbox1.localDaemon?.program?.hello.pid,
        "broker pid before restart",
      );
      const connGenBefore = devbox1.product.sessions.blood.connGen;

      // Enable T08 SQLite memory log index via Relay before Host restart.
      const memCfg = await phone1.call("conversations", "setMemory", {
        logIndexEnabled: true,
      });
      expect(memCfg.ok).toBe(true);
      await until(
        () => devbox1.product.memoryLog.active,
        "memory-log plugin enabled",
      );

      // Disconnect Phone + stop standalone Devbox Host (Blood Broker + ACP Agent remain alive!).
      phone1.close();
      await devbox1.stop();
      activeHosts.pop();
      await until(
        () => relay.activeSplices() === 0,
        "relay splices drained on Host stop",
      );

      // 8. Restart standalone Devbox Host (NO fresh pairing offer, NO desktop Host).
      const devbox2 = await bootDevbox();
      expect(devbox2.localDaemon?.program?.hello.pid).toBe(brokerPidBefore);
      expect(devbox2.product.sessions.blood.connGen).toBeGreaterThan(
        connGenBefore,
      );
      const bridge2 = requirePresent(devbox2.relay, "devbox2.relay");
      await until(
        () => bridge2.status().status === "connected",
        "devbox2 automatically reconnected to Relay",
        10_000,
      );
      await until(
        () => devbox2.product.memoryLog.active,
        "memory-log plugin active after restart",
      );

      // Reconnect Phone with committed resumeToken (`mode: "device"`).
      const phone2 = await dialRelayedHost({
        offer,
        deviceId: phoneId,
        deviceKeyPair: phoneKeyPair,
        credential: resumeToken,
        mode: "device",
        trackSocket: (ws) => {
          sockets.push(ws);
        },
      });
      expect(relay.activeSplices()).toBe(1);

      // Original approval card must be restored intact on the restarted Devbox Host.
      await until(
        () => {
          const rows = devbox2.product.engine.timeline.window(
            chatId,
            20,
          ).messages;
          return rows.some(
            (m) =>
              m.id === chatReplyId &&
              m.status === "waiting_for_input" &&
              readAskRequestId(m) === chatAskReqId,
          );
        },
        "chat approval restored on restarted Devbox Host",
        15_000,
      );

      // T07 Post-restart Blood `machine.resources` still attributes the live ACP process tree!
      const resAfterRestart = await phone2.call("machines", "resources", {
        machineId: primaryMachineId,
      });
      expect(resAfterRestart.ok).toBe(true);
      const postRestartSessions = readArray(
        resAfterRestart.result,
        "sessions",
        "resAfterRestart.sessions",
      );
      const postRestartSample = postRestartSessions.find(
        (entry) => isRecord(entry) && entry.sessionId === chatNativeId,
      );
      expect(postRestartSample).toMatchObject({
        sessionId: chatNativeId,
        agentId,
        conversationId: chatId,
        running: true,
        memoryKind: "rss-sum",
        quality: "estimated-tree",
      });
      if (isRecord(postRestartSample)) {
        expect(
          readNumber(postRestartSample, "processCount", "processCount"),
        ).toBeGreaterThan(0);
        expect(
          readNumber(postRestartSample, "memoryBytes", "memoryBytes"),
        ).toBeGreaterThan(0);
      }

      // Inject a transient SQLite rollback on the FIRST `usage` insert of the final commit batch,
      // proving T08 never sees rolled-back rows and Blood retries the frozen batch cleanly!
      let usageInsertAttempts = 0;
      let observedRemoteSeqOnRollback: number | null = null;
      const remoteSeqBeforeApproval = Number(
        devbox2.store.value(
          "SELECT COALESCE(remote_seq, -1) FROM session WHERE id = ?",
          chatSessionId,
        ),
      );
      devbox2.store.db.function("cross_fail_first_usage", () => {
        usageInsertAttempts += 1;
        if (usageInsertAttempts === 1) {
          observedRemoteSeqOnRollback = Number(
            devbox2.store.value(
              "SELECT COALESCE(remote_seq, -1) FROM session WHERE id = ?",
              chatSessionId,
            ),
          );
          return 1;
        }
        return 0;
      });
      devbox2.store.db.exec(`
        CREATE TEMP TRIGGER cross_fail_usage BEFORE INSERT ON usage
        WHEN cross_fail_first_usage()
        BEGIN
          SELECT RAISE(ABORT, 'simulated commit rollback before ack');
        END;
      `);

      const answerRestored = await phone2.call("conversations", "answerAsk", {
        conversationId: chatId,
        messageId: chatReplyId,
        requestId: chatAskReqId,
        answer: {
          kind: "answered",
          answers: { decision: { selected: ["allow_once"] } },
        },
      });
      expect(answerRestored.ok).toBe(true);
      expect(answerRestored.result?.answered).toBe(true);

      await until(
        () =>
          devbox2.product.engine.timeline
            .window(chatId, 20)
            .messages.some((m) => m.id === chatReplyId && m.status === "done"),
        "restored chat reply completed after commit retry",
        15_000,
      );
      expect(usageInsertAttempts).toBe(2);
      expect(observedRemoteSeqOnRollback).toBe(remoteSeqBeforeApproval);
      expect(existsSync(join(repoDir, "relay-beta.txt"))).toBe(true);

      // 9. T10 Verify exactly-once delivery & Relay `clientMutationId` deduplication (0 duplicates).
      const chatSnap = await phone2.snapshot(`conversations.${chatId}`);
      const timeline = readRecord(chatSnap, "timeline", "chatSnap.timeline");
      const chatMessages = readArray(timeline, "messages", "timeline.messages");
      const agentReplies = chatMessages.filter(
        (m) => isRecord(m) && m.author === "agent",
      );
      expect(agentReplies).toHaveLength(1);
      const soleReply = isRecord(agentReplies[0]) ? agentReplies[0] : undefined;
      expect(readString(soleReply, "id", "soleReply.id")).toBe(chatReplyId);
      expect(readString(soleReply, "text", "soleReply.text")).toContain(
        "created:relay-beta.txt",
      );
      expect(
        devbox2.store.value(
          "SELECT COUNT(*) FROM message WHERE conversation_id = ? AND author = 'agent'",
          chatId,
        ),
      ).toBe(1);
      expect(
        devbox2.store.value(
          "SELECT COUNT(*) FROM usage WHERE session_id = ?",
          chatSessionId,
        ),
      ).toBe(1);
      expect(
        Number(
          devbox2.store.value(
            "SELECT SUM(input) FROM usage WHERE session_id = ?",
            chatSessionId,
          ) ?? 0,
        ),
      ).toBe(150);

      // Replaying the same `clientMutationId` after Host restart returns the exact same task (0 duplicates).
      const dedupedTask = await phone2.call("tasks", "create", taskCreateArgs);
      expect(dedupedTask.ok).toBe(true);
      const dedupedList = readArray(dedupedTask.result, "tasks", "dedup tasks");
      const dedupedFirst = isRecord(dedupedList[0])
        ? dedupedList[0]
        : undefined;
      expect(readString(dedupedFirst, "id", "deduped task id")).toBe(taskId);
      expect(devbox2.store.value("SELECT COUNT(*) FROM task")).toBe(1);

      // 10. T08 Verify memory indexes ONLY committed results (0 rolled-back entries, `remote_seq` untouched).
      const remoteSeqCommitted = Number(
        devbox2.store.value(
          "SELECT remote_seq FROM session WHERE id = ?",
          chatSessionId,
        ) ?? -1,
      );
      expect(remoteSeqCommitted).toBeGreaterThan(remoteSeqBeforeApproval);

      const rolledBackSentinel = "ROLLED_BACK_UNCOMMITTED_SENTINEL_T08";
      expect(() => {
        devbox2.store.transaction(() => {
          devbox2.store.run(
            "INSERT INTO session_entry (session_id, seq, entry_id, message, created_at) VALUES (?, ?, ?, ?, ?)",
            chatSessionId,
            999_999,
            "rolled-back-entry-1",
            JSON.stringify({
              role: "toolResult",
              toolName: "write_file",
              content: [{ type: "text", text: rolledBackSentinel }],
            }),
            Date.now(),
          );
          devbox2.store.run(
            "UPDATE session SET remote_seq = 999999 WHERE id = ?",
            chatSessionId,
          );
          throw new Error("simulated-rollback-before-commit");
        });
      }).toThrow("simulated-rollback-before-commit");

      expect(
        Number(
          devbox2.store.value(
            "SELECT remote_seq FROM session WHERE id = ?",
            chatSessionId,
          ),
        ),
      ).toBe(remoteSeqCommitted);

      devbox2.product.memoryLog.syncStrict();
      expect(devbox2.product.memoryLog.syncStrict().syncedEvents).toBe(0);

      // Verify T08 searchMemory over the paired Relay wire op returns committed results only.
      const wireMemCommitted = await phone2.call(
        "conversations",
        "searchMemory",
        {
          conversationId: chatId,
          query: "relay-beta.txt",
        },
      );
      expect(wireMemCommitted.ok).toBe(true);
      expect(
        readArray(wireMemCommitted.result, "hits", "committed hits").length,
      ).toBeGreaterThan(0);

      const wireMemRolledBack = await phone2.call(
        "conversations",
        "searchMemory",
        {
          conversationId: chatId,
          query: rolledBackSentinel,
        },
      );
      expect(wireMemRolledBack.ok).toBe(true);
      expect(
        readArray(wireMemRolledBack.result, "hits", "rolledBack hits"),
      ).toHaveLength(0);

      // 11. T13 Artifact immutability & task projection across Host restart via Relay.
      const taskSnapAfterRestart = await phone2.snapshot(`tasks.${taskId}`);
      expect(JSON.stringify(taskSnapAfterRestart.task)).toContain(artifactId);

      const readV1 = await phone2.call("artifacts", "readText", {
        artifactId,
        version: 1,
      });
      expect(readV1.ok).toBe(true);
      expect(readV1.result?.text).toBe(reportHtml);

      const reportHtmlV2 =
        "<!doctype html><html><body><h1>Devbox Report v2</h1><p>After restart.</p></body></html>";
      const updatedArtifact = await phone2.call("artifacts", "create", {
        artifactId,
        expectedVersion: 1,
        content: reportHtmlV2,
        summary: "Post-restart v2",
      });
      expect(updatedArtifact.ok).toBe(true);
      const updatedArtObj = readRecord(
        updatedArtifact.result,
        "artifact",
        "updatedArtifact.artifact",
      );
      expect(updatedArtObj.currentVersion).toBe(2);

      // Immutable v1 remains readable alongside v2.
      const rereadV1 = await phone2.call("artifacts", "readText", {
        artifactId,
        version: 1,
      });
      expect(rereadV1.result?.text).toBe(reportHtml);

      // 12. T09 MCP catalog & T12 Schedule persist across Host restart with 0 spurious tasks.
      const mcpSnap = await phone2.snapshot("mcp");
      expect(JSON.stringify(mcpSnap.list)).toContain("cross-path-tools");
      const schedSnap = await phone2.snapshot("schedules");
      expect(JSON.stringify(schedSnap.list)).toContain(scheduleId);
      expect(JSON.stringify(schedSnap.list)).toContain("Devbox Nightly Check");
    },
    60_000,
  );

  posixBloodTest(
    "Scenario 2: Direct Path without T11 Relay (Direct Local Blood ACP + Disconnect/Reattach + Direct Simulated-SSH ADR-0013 Offline Schedule Guard Refusal)",
    async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dir = scratchDirectory("yuki-cross-path-s2-");
      const isolatedHome = join(dir, "home");
      const dataDir = join(dir, "direct-data");
      const worktreesDir = join(dir, "worktrees");
      const repoDir = join(dir, "direct-repo");
      const brokerRoot = join(dir, "brokers");
      mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      vi.stubEnv("HOME", isolatedHome);
      repository(repoDir);

      const activeHosts: Host[] = [];
      cleanups.push(async () => {
        for (const host of activeHosts.splice(0).toReversed()) {
          await host.localDaemon?.stopBroker(true).catch(() => undefined);
          await host.stop().catch(() => undefined);
        }
        rmSync(dir, { recursive: true, force: true });
      });

      const bootDirectHost = async () => {
        const host = await startHost({
          dataDir,
          worktreesDir,
          port: 0,
          timer: false,
          taskRuns: true,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            acpCommand: process.execPath,
            acpArgs: [mockAcpAgentPath, "--unique-session"],
            root: brokerRoot,
            fingerprint: "fp-cross-path-s2",
            idleMs: 60_000,
            unattendedMs: 60_000,
            remote: { helloMs: 5000, requestMs: 10_000 },
          },
        });
        activeHosts.push(host);
        vi.spyOn(host.product.sessions, "open").mockImplementation(
          forbidLegacy,
        );
        const client = await openPipeClient(host.port, host.token);
        cleanups.push(() => {
          client.close();
        });
        return { host, client };
      };

      const { host: host1, client: client1 } = await bootDirectHost();
      // Confirm NO Relay (T11) is configured or connected on the direct path.
      expect(host1.relay?.status().status).toBe("disabled");

      const addedProj = await client1.call<JsonRecord>("projects", "add", {
        path: repoDir,
        name: "DirectBloodRepo",
      });
      const projectId = readString(
        readRecord(addedProj, "project", "direct project"),
        "id",
        "direct project.id",
      );
      const createdAgent = await client1.call<JsonRecord>("agents", "create", {
        name: "DirectBloodAcp",
        runtime: "acp",
      });
      const agentId = readString(
        readRecord(createdAgent, "agent", "direct agent"),
        "id",
        "direct agent.id",
      );

      // Run a real Blood ACP Task in a real Git worktree on the direct path.
      const madeTask = await client1.call<JsonRecord>("tasks", "create", {
        projectId,
        tasks: [
          {
            title: "Direct Blood Task",
            description: "delayed-turn:40:275:55:direct-task-completed",
            assignee: agentId,
          },
        ],
      });
      const directTasks = readArray(madeTask, "tasks", "direct tasks");
      const directTaskId = readString(
        isRecord(directTasks[0]) ? directTasks[0] : undefined,
        "id",
        "directTask.id",
      );
      await until(
        () =>
          host1.store.value(
            `SELECT 1 FROM usage u JOIN task_run tr ON tr.id = u.task_run_id
             JOIN session s ON s.id = tr.session_id
             WHERE tr.task_id = ? AND s.remote_seq > 0`,
            directTaskId,
          ) === 1,
        "direct Blood ACP task completed with usage committed",
        20_000,
      );
      expect(
        Number(
          host1.store.value(
            `SELECT SUM(u.input) FROM usage u JOIN task_run tr ON tr.id = u.task_run_id
             WHERE tr.task_id = ?`,
            directTaskId,
          ) ?? 0,
        ),
      ).toBe(275);

      // Start a Blood ACP chat turn paused at tool approval -> disconnect + restart Host -> reattach!
      const createdChat = await client1.call<JsonRecord>(
        "conversations",
        "create",
        {
          projectId,
          name: "DirectDisconnectChat",
          agentIds: [agentId],
        },
      );
      const directChatId = readString(
        readRecord(createdChat, "conversation", "directChat"),
        "id",
        "directChat.id",
      );
      await followTarget(client1, `conversations.${directChatId}`);
      const sent = await client1.call<JsonRecord>("conversations", "send", {
        conversationId: directChatId,
        text: "usage-tool:direct-reattach-ok.txt:180:45",
      });
      const sentReplies = readArray(sent, "replies", "direct replies");
      const replyId = readString(
        isRecord(sentReplies[0]) ? sentReplies[0] : undefined,
        "id",
        "direct reply id",
      );

      const timelineMessagesOf = (
        client: ReturnType<typeof connect>,
      ): unknown[] => {
        const tl = section<JsonRecord>(
          client,
          `conversations.${directChatId}`,
          "timeline",
        );
        return Array.isArray(tl?.messages) ? tl.messages : [];
      };

      await until(
        () =>
          timelineMessagesOf(client1).some(
            (m) =>
              isRecord(m) &&
              m.id === replyId &&
              m.status === "waiting_for_input" &&
              readTimelineAskRequestId(m) !== undefined,
          ),
        "direct chat approval card appeared",
        15_000,
      );
      const askRow = timelineMessagesOf(client1).find(
        (m) => isRecord(m) && m.id === replyId,
      );
      const askReqId = requirePresent(
        readTimelineAskRequestId(askRow),
        "direct ask requestId",
      );
      const brokerPid = requirePresent(
        host1.localDaemon?.program?.hello.pid,
        "direct broker pid",
      );
      const connGen1 = host1.product.sessions.blood.connGen;

      // Simulate direct client disconnect + Host restart while Blood Broker + Agent remain alive.
      client1.close();
      await host1.stop();
      activeHosts.pop();

      const { host: host2, client: client2 } = await bootDirectHost();
      expect(host2.relay?.status().status).toBe("disabled");
      expect(host2.localDaemon?.program?.hello.pid).toBe(brokerPid);
      expect(host2.product.sessions.blood.connGen).toBeGreaterThan(connGen1);

      await followTarget(client2, `conversations.${directChatId}`);
      await until(
        () =>
          timelineMessagesOf(client2).some(
            (m) =>
              isRecord(m) &&
              m.id === replyId &&
              m.status === "waiting_for_input" &&
              readTimelineAskRequestId(m) === askReqId,
          ),
        "direct approval card restored after Host restart",
        15_000,
      );

      if (process.platform === "linux") {
        const directPrimaryId = String(
          requirePresent(
            host2.store.value(
              "SELECT id FROM machine WHERE kind = 'primary' LIMIT 1",
            ),
            "direct primary machine id",
          ),
        );
        const directRes = await client2.call<JsonRecord>(
          "machines",
          "resources",
          { machineId: directPrimaryId },
        );
        expect(directRes.sessionsSupported).toBe(true);
        assertValidMachineSnapshot(
          readRecord(directRes, "machine", "directRes.machine"),
        );
        const directSessions = readArray(
          directRes,
          "sessions",
          "directRes.sessions",
        );
        expect(
          directSessions.some(
            (s) =>
              isRecord(s) &&
              s.agentId === agentId &&
              s.conversationId === directChatId,
          ),
        ).toBe(true);
      }

      const ans = await client2.call<{ answered: boolean }>(
        "conversations",
        "answerAsk",
        {
          conversationId: directChatId,
          messageId: replyId,
          requestId: askReqId,
          answer: {
            kind: "answered",
            answers: { decision: { selected: ["allow_once"] } },
          },
        },
      );
      expect(ans.answered).toBe(true);

      await until(
        () =>
          timelineMessagesOf(client2).some(
            (m) => isRecord(m) && m.id === replyId && m.status === "done",
          ),
        "direct reply finished after reconnect",
        15_000,
      );
      expect(existsSync(join(repoDir, "direct-reattach-ok.txt"))).toBe(true);
      expect(
        host2.store.value(
          "SELECT COUNT(*) FROM message WHERE conversation_id = ? AND author = 'agent'",
          directChatId,
        ),
      ).toBe(1);

      // Cleanly shut down Part A host + restore spies before booting Part B SSH yard.
      client2.close();
      await host2.localDaemon?.stopBroker(true).catch(() => undefined);
      await host2.stop();
      activeHosts.pop();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();

      // Part B: Direct simulated-SSH path (no T11 Relay) + disconnect + ADR-0013 offline schedule guard refusal!
      const lab = await yard({ runs: false });
      cleanups.push(async () => {
        await lab.close();
      });
      expect(lab.world.host.relay?.status().status).toBe("disabled");

      const { host: sshTarget } = await lab.lab();
      await lab.connect(sshTarget.id);
      await lab.standing(sshTarget.id, "connected");

      const remoteProjectDir = join(lab.home, "remote-sched-repo");
      mkdirSync(remoteProjectDir, { recursive: true });
      const { project: remoteProject } = await lab.addProject(
        sshTarget.machineId,
        remoteProjectDir,
        "RemoteSchedRepo",
      );
      const remoteAgentRes = await lab.world.call<JsonRecord>(
        "agents",
        "create",
        {
          name: "RemoteWorker",
          runtime: "claude",
          machineId: sshTarget.machineId,
        },
      );
      const remoteAgentId = readString(
        readRecord(remoteAgentRes, "agent", "remoteAgent"),
        "id",
        "remoteAgent.id",
      );

      const remoteSchedRes = await lab.world.call<JsonRecord>(
        "schedules",
        "create",
        {
          name: "Remote SSH Nightly Guard",
          prompt: "Audit remote workspace",
          projectId: remoteProject.id,
          agentId: remoteAgentId,
          cron: "0 9 * * *",
          timezone: "UTC",
        },
      );
      const remoteSchedule = readRecord(
        remoteSchedRes,
        "schedule",
        "remoteSchedule",
      );
      const remoteScheduleId = readString(
        remoteSchedule,
        "id",
        "remoteSchedule.id",
      );
      expect(remoteSchedule.machineId).toBe(sshTarget.machineId);
      expect(remoteSchedule.status).toBe("active");
      await until(
        () =>
          lab.world.host.product.schedules.getView(remoteScheduleId)
            ?.remoteSyncedAt !== null,
        "remote schedule synced to SSH daemon",
        10_000,
      );

      // Disconnect direct SSH link (NO Relay fallback).
      await lab.disconnect(sshTarget.id);
      await lab.standing(sshTarget.id, "disconnected");

      // ADR-0013: offline pause, delete, runNow, and project delete MUST be refused (`machine_offline`).
      await expect(
        lab.world.call("schedules", "pause", { id: remoteScheduleId }),
      ).rejects.toMatchObject({ problem: { code: "machine_offline" } });
      await expect(
        lab.world.call("schedules", "delete", { id: remoteScheduleId }),
      ).rejects.toMatchObject({ problem: { code: "machine_offline" } });
      await expect(
        lab.world.call("schedules", "runNow", { id: remoteScheduleId }),
      ).rejects.toMatchObject({ problem: { code: "machine_offline" } });
      await expect(
        lab.world.call("projects", "delete", { projectId: remoteProject.id }),
      ).rejects.toMatchObject({ problem: { code: "machine_offline" } });

      // Local schedule state remained completely intact while offline.
      expect(
        lab.world.host.product.schedules.getView(remoteScheduleId)?.status,
      ).toBe("active");

      // Reconnect SSH -> online verification now authorizes pause and delete!
      await lab.connect(sshTarget.id);
      await lab.standing(sshTarget.id, "connected");

      const pausedOnline = await lab.world.call<JsonRecord>(
        "schedules",
        "pause",
        { id: remoteScheduleId },
      );
      expect(
        readRecord(pausedOnline, "schedule", "pausedOnline.schedule").status,
      ).toBe("paused");

      const deletedOnline = await lab.world.call<{ deleted: boolean }>(
        "schedules",
        "delete",
        { id: remoteScheduleId },
      );
      expect(deletedOnline.deleted).toBe(true);
    },
    60_000,
  );
});
