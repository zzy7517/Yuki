import { Mirror } from "../src/ssh/session-mirror";
import { expectPresent } from "../../../test/expect-present";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { assert, describe, expect, it } from "vitest";
import { RemoteRefusal, type RemoteProgram } from "../src/ssh/remote";
import { ErrorCode } from "@yuki/remote-protocol";
import type { ThinRuntime } from "../src/ssh/thin-runtime";
import { RemoteRuntimes } from "../src/ssh/runtimes";

import { Ring } from "../../remote/src/daemon/records";
import { remoteError } from "../../remote/src/daemon/errors";
import type { AvailableInstallation } from "@yuki/runtimes";
import {
  ModelConfirmationError,
  ResumeCwdError,
  RuntimeFailureError,
  SessionNotFoundError,
  SessionUnavailableError,
  UnsupportedOptionError,
} from "@yuki/remote-protocol/runtime-errors";
import type { RawEvent } from "./world";

it("accepts a replay starting at the daemon's first retained seq", async () => {
  const ring = new Ring(1);
  for (const seq of [0, 1]) {
    ring.push({
      sessionId: "s",
      seq,
      agentPath: [],
      receivedAt: 100,
      kind: "frame",
      body: { type: "demo", native: {}, events: [] },
    } as RawEvent);
  }
  expect(ring.firstSeq).toBe(1);
  expect(ring.has(ring.firstSeq - 1)).toBe(true);
  const mirror = new Mirror("s", ring.firstSeq);
  const frame = ring.next(ring.firstSeq - 1);
  assert.isDefined(frame);
  expect(mirror.apply(frame)).toBe(true);
  expect(mirror.lastSeq).toBe(1);
  expect(mirror.apply(frame)).toBe(false);
  const seen: number[] = [];
  const off = mirror.kernel.rawEvents(
    (event) => {
      seen.push(event.seq);
    },
    {
      sessionId: "s",
      afterSeq: 0,
    },
  );
  try {
    expect(mirror.apply({ ...frame, seq: 2 })).toBe(true);
    await mirror.until(2);
    expect(seen).toEqual([1, 2]);
    expect(mirror.kernel.records().map((event) => event.seq)).toEqual([1, 2]);
    expect(() => mirror.apply({ ...frame, seq: 4 })).toThrow(/after seq 2/u);
    await expect(mirror.until(4)).rejects.toThrow(/after seq 2/u);
  } finally {
    off();
  }
});

it("replays shifted records accurately after Mirror.resync across a gap", () => {
  const mirror = new Mirror("s", null);
  const base = {
    sessionId: "s",
    seq: 0,
    agentPath: [],
    receivedAt: 100,
    kind: "frame",
    body: { type: "demo", native: {}, events: [] },
  } as RawEvent;
  expect(mirror.apply(base)).toBe(true);
  mirror.resync(10);
  expect(mirror.apply({ ...base, seq: 10 })).toBe(true);
  expect(mirror.apply({ ...base, seq: 11 })).toBe(true);

  const seenAfter0: number[] = [];
  const off0 = mirror.kernel.rawEvents(
    (event) => {
      seenAfter0.push(event.seq);
    },
    {
      sessionId: "s",
      afterSeq: 0,
    },
  );
  const seenAfter10: number[] = [];
  const off10 = mirror.kernel.rawEvents(
    (event) => {
      seenAfter10.push(event.seq);
    },
    {
      sessionId: "s",
      afterSeq: 10,
    },
  );
  try {
    expect(seenAfter0).toEqual([10, 11]);
    expect(seenAfter10).toEqual([11]);
  } finally {
    off0();
    off10();
  }
});

it("does not expose an incomplete replay when the remote stream stalls", async () => {
  const mirror = new Mirror("s", 5);
  await expect(mirror.until(5, 1)).rejects.toThrow(/timed out/u);
  mirror.markClosed("connection lost");
  await expect(mirror.until(5)).rejects.toThrow("connection lost");
});

it("installs the retained cursor before the resume reply arrives", async () => {
  const remote = new RemoteRuntimes("host", { warn: () => undefined });
  const cursors: number[] = [];
  let emit: ((params: Record<string, unknown>) => void) | undefined;
  const program = {
    hello: { runtimes: [] },
    on: (name: string, fn: typeof emit) => {
      if (name === "session.record") {
        emit = fn;
      }
      return () => undefined;
    },
    onEnd: () => () => undefined,
    adopt: () => undefined,
    forget: () => undefined,
    request: async (method: string, { afterSeq }: { afterSeq: number }) => {
      expect(method).toBe("session.attach");
      cursors.push(afterSeq);
      if (afterSeq === -1) {
        throw new RemoteRefusal(ErrorCode.gap, "truncated", {
          earliestSeq: 17,
        });
      }
      emit?.({
        sessionId: "s",
        record: {
          sessionId: "s",
          seq: 17,
          agentPath: [],
          receivedAt: 100,
          kind: "frame",
          body: { type: "demo", native: {}, events: [] },
        },
      });
      return {
        sessionId: "s",
        hostId: "host",
        runtimeId: "demo",
        capabilities: {},
        members: {},
        fromSeq: afterSeq,
        toSeq: 17,
        replayed: 1,
        dead: false,
        reason: null,
        bridges: [],
      };
    },
  };
  remote.joinedBy(program as unknown as RemoteProgram);
  const taken = await remote.resume("s");
  expect(cursors).toEqual([-1, 16]);
  expect(taken.session.records().map((record) => record.seq)).toEqual([17]);
});

const INSTALLATION: AvailableInstallation = {
  kind: "available",
  via: "executable",
  command: process.execPath,
  version: "0.0.0-test",
};

function startStubMcpServer(label: string) {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      calls.push(body);
      const parsed = JSON.parse(body) as { id?: number | string };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id ?? null,
          result: { from: label },
        }),
      );
    });
  });
  return new Promise<{
    url: string;
    calls: string[];
    close: () => Promise<void>;
  }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}/mcp`,
        calls,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => {
              done();
            });
          }),
      });
    });
  });
}

describe("RemoteRuntimes.open", () => {
  function setupMockRemote(
    runtimeId: string,
    alreadyData: unknown,
    bridges: readonly { bridgeId: string; name: string }[] = [
      { bridgeId: "b-yuki", name: "yuki" },
    ],
    startFailures: RemoteRefusal[] = [],
  ) {
    const remote = new RemoteRuntimes("ssh-machine", {
      warn: () => undefined,
    });
    const handlers = new Map<
      string,
      Set<(params: Record<string, unknown>) => void>
    >();
    const requests: { method: string; params: Record<string, unknown> }[] = [];
    const notifications: { method: string; params: Record<string, unknown> }[] =
      [];
    const emit = (method: string, params: Record<string, unknown>) => {
      for (const fn of handlers.get(method) ?? []) {
        fn(params);
      }
    };
    const program = {
      hello: { runtimes: [runtimeId] },
      on: (name: string, fn: (params: Record<string, unknown>) => void) => {
        const set = handlers.get(name) ?? new Set();
        set.add(fn);
        handlers.set(name, set);
        return () => set.delete(fn);
      },
      onEnd: () => () => undefined,
      adopt: () => undefined,
      forget: () => undefined,
      held: () => false,
      notify: (method: string, params: Record<string, unknown>) => {
        notifications.push({ method, params });
      },
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "session.start") {
          const failure = startFailures.shift();
          if (failure) {
            throw failure;
          }
          throw new RemoteRefusal(
            ErrorCode.already_exists,
            `a session for ${String(params.hostId)} is already open`,
            alreadyData,
          );
        }
        if (method === "session.attach") {
          const sessionId = String(params.sessionId);
          emit("session.record", {
            sessionId,
            record: {
              sessionId,
              seq: 0,
              agentPath: [],
              receivedAt: 100,
              kind: "frame",
              body: { type: "demo", native: {}, events: [] },
            },
          });
          return {
            sessionId,
            hostId: "host-leader-1",
            runtimeId,
            capabilities: {},
            placement: "shared",
            members: {
              steer: false,
              withdraw: false,
              stopTask: false,
              compact: false,
              answerQuestion: false,
              resources: false,
              contextBreakdown: false,
              nativeSessionFile: false,
              lastModelRequest: false,
            },
            fromSeq: -1,
            toSeq: 0,
            replayed: 1,
            dead: false,
            reason: null,
            bridges,
          };
        }
        throw new Error(`unexpected method ${method}`);
      },
    };
    remote.joinedBy(program as unknown as RemoteProgram);
    const runtime = remote.get(runtimeId) as ThinRuntime;
    assert.isDefined(runtime);
    return { remote, runtime, requests, notifications, emit };
  }

  const cause = {
    method: "native/open",
    native: { private: "not for the host" },
  };
  const resumeCwd = {
    sessionId: "s",
    requestedCwd: "/new",
    reason: "other_cwd",
  } as const;
  it.each([
    [
      new UnsupportedOptionError("placement", "unsupported"),
      { kind: "unsupported_option", option: "placement" },
    ],
    [
      new ResumeCwdError("moved", { ...resumeCwd, savedCwd: "/old" }),
      { kind: "unsupported_option", option: "cwd", resumeCwd },
    ],
    [
      new SessionNotFoundError("s", "missing", cause),
      { kind: "session_not_found", sessionId: "s" },
    ],
    [
      new SessionUnavailableError("s", "busy", { ...cause, reason: "in_use" }),
      { kind: "session_unavailable", sessionId: "s", reason: "in_use" },
    ],
    [
      new RuntimeFailureError("auth", "expired", { status: 401, cause }),
      { kind: "runtime_failure", failure: "auth", status: 401 },
    ],
    [
      new RuntimeFailureError("provider", "unavailable"),
      { kind: "runtime_failure", failure: "provider" },
    ],
    [
      new ModelConfirmationError("mismatch", {
        requested: "m",
        reported: null,
      }),
      { kind: "model_confirmation", requested: "m", reported: null },
    ],
  ] as const)(
    "restores %s from its v1 error fields",
    async (original, expected) => {
      const { code, message, data } = remoteError(original);
      const wire: unknown = JSON.parse(JSON.stringify(data));
      expect(code).toBe(ErrorCode.runtime_error);
      expect(wire).toStrictEqual(expected);
      const { remote, runtime } = setupMockRemote(
        "codex",
        {},
        [],
        [new RemoteRefusal(code, message, wire)],
      );
      const opened = remote.open(
        runtime,
        INSTALLATION,
        { cwd: "/new" },
        "host",
      );
      await expect(opened).rejects.toBeInstanceOf(original.constructor);
      const { kind: _kind, ...fields } = expected;
      await expect(opened).rejects.toMatchObject({
        message: original.message,
        ...("resumeCwd" in fields ? fields.resumeCwd : fields),
      });
    },
  );

  it.each([
    [undefined, "Error"],
    [{ kind: "error", name: "TypeError" }, "TypeError"],
    [{ kind: "future_kind", name: "NewError" }, "NewError"],
    [{ kind: "error", name: { toString: null } }, "Error"],
    [
      {
        kind: "unsupported_option",
        option: "cwd",
        resumeCwd: { ...resumeCwd, reason: "unknown" },
      },
      "Error",
    ],
    [{ kind: "unsupported_option", option: "cwd", resumeCwd: null }, "Error"],
    [{ kind: "session_not_found" }, "Error"],
    [{ kind: "session_unavailable", reason: "archived" }, "Error"],
    [{ kind: "runtime_failure", failure: 401 }, "Error"],
    [{ kind: "runtime_failure", failure: "constructor" }, "Error"],
    [{ kind: "model_confirmation", requested: "m", reported: 1 }, "Error"],
  ] as const)(
    "keeps the message for unknown or malformed data %j",
    async (data, name) => {
      const { remote, runtime } = setupMockRemote(
        "codex",
        {},
        [],
        [new RemoteRefusal(ErrorCode.runtime_error, "runtime refused", data)],
      );
      await expect(
        remote.open(runtime, INSTALLATION, { cwd: "/new" }, "host"),
      ).rejects.toMatchObject({
        message: "runtime refused",
        name,
      });
    },
  );

  it("accepts model confirmations from peers that omitted reported", async () => {
    const failure = new RemoteRefusal(ErrorCode.runtime_error, "mismatch", {
      kind: "model_confirmation",
      requested: "m",
    });
    const { remote, runtime } = setupMockRemote("codex", {}, [], [failure]);
    await expect(
      remote.open(runtime, INSTALLATION, { cwd: "/new" }, "host"),
    ).rejects.toMatchObject({ name: "ModelConfirmationError", reported: null });
  });

  it("only retries a rejected Antigravity Leader preload once with a new bridge", async () => {
    const options = {
      cwd: "/project",
      env: { YUKI_LEADER: "1" },
      mcpServers: [
        { name: "yuki", type: "http" as const, url: "http://127.0.0.1:1" },
      ],
    };
    const preload = new RemoteRefusal(
      ErrorCode.leader_mcp_preload,
      "preload failed",
    );
    const { remote, runtime, requests } = setupMockRemote(
      "antigravity",
      {},
      [],
      [preload, preload],
    );
    await expect(
      remote.open(runtime, INSTALLATION, options, "leader"),
    ).rejects.toThrow("preload failed");
    expect(requests.map((r) => r.method)).toEqual([
      "session.start",
      "session.start",
    ]);
    expect(requests[0]?.params.mcp).not.toEqual(requests[1]?.params.mcp);
    const recovered = setupMockRemote(
      "antigravity",
      {
        sessionId: "s-leader",
        restricted: true,
        runtimeId: "antigravity",
        cwd: options.cwd,
      },
      undefined,
      [preload],
    );
    const session = await recovered.remote.open(
      recovered.runtime,
      INSTALLATION,
      options,
      "host-leader-1",
    );
    expect(session.id).toBe("s-leader");
    expect(recovered.requests.map((r) => r.method)).toEqual([
      "session.start",
      "session.start",
      "session.attach",
    ]);

    const disconnected = setupMockRemote(
      "antigravity",
      {},
      [],
      [new RemoteRefusal(ErrorCode.bridge_disconnected, "bridge gone", {})],
    );
    await expect(
      disconnected.remote.open(
        disconnected.runtime,
        INSTALLATION,
        options,
        "leader",
      ),
    ).rejects.toThrow("bridge gone");
    expect(disconnected.requests).toHaveLength(1);

    const worker = setupMockRemote("antigravity", {}, [], [preload]);
    await expect(
      worker.remote.open(
        worker.runtime,
        INSTALLATION,
        { cwd: options.cwd, mcpServers: options.mcpServers },
        "worker",
      ),
    ).rejects.toThrow("preload failed");
    expect(worker.requests).toHaveLength(1);
  });

  it("resumes a verified restricted Leader process and filters MCP bridges strictly through filterLeaderMcpServers", async () => {
    const yukiServer = await startStubMcpServer("yuki");
    const browserServer = await startStubMcpServer("yuki-browser");
    try {
      const cwd = "/home/user/.yuki-remote/agents/leader-1";
      const { remote, runtime, requests, notifications, emit } =
        setupMockRemote(
          "antigravity",
          {
            sessionId: "s-leader",
            restricted: true,
            runtimeId: "antigravity",
            cwd,
          },
          [
            { bridgeId: "b-yuki", name: "yuki" },
            { bridgeId: "b-browser", name: "yuki-browser" },
          ],
        );

      const session = await remote.open(
        runtime,
        INSTALLATION,
        {
          cwd,
          env: { YUKI_LEADER: "1" },
          mcpServers: [
            {
              name: "yuki",
              type: "http",
              url: yukiServer.url,
              headers: { authorization: "Bearer leader-token" },
            },
            {
              name: "yuki-browser",
              type: "http",
              url: browserServer.url,
              headers: { authorization: "Bearer browser-token" },
            },
          ],
        },
        "host-leader-1",
      );

      expect(session.id).toBe("s-leader");
      expect(requests.map((r) => r.method)).toEqual([
        "session.start",
        "session.attach",
      ]);
      expect(requests[1]?.params).toEqual({
        sessionId: "s-leader",
        afterSeq: -1,
        claimBridges: true,
      });
      expect(notifications).toContainEqual({
        method: "mcp.claim",
        params: { sessionId: "s-leader" },
      });

      // Traffic on the `yuki` bridge reaches the host's `yuki` MCP server.
      emit("mcp.write", {
        bridgeId: "b-yuki",
        data: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      // Traffic on a non-Leader bridge (`yuki-browser`) must NEVER reach `browserServer`.
      emit("mcp.write", {
        bridgeId: "b-browser",
        data: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });

      expect(yukiServer.calls).toHaveLength(1);
      expect(browserServer.calls).toHaveLength(0);
      const yukiReply = notifications.find(
        (n) => n.method === "mcp.write" && n.params.bridgeId === "b-yuki",
      );
      expect(yukiReply).toBeDefined();
      const yukiData = expectPresent(yukiReply).params.data;
      expect(JSON.parse(String(yukiData))).toMatchObject({
        id: 1,
        result: { from: "yuki" },
      });
      const browserReply = notifications.find(
        (n) => n.method === "mcp.write" && n.params.bridgeId === "b-browser",
      );
      expect(browserReply).toBeDefined();
      const browserData = expectPresent(browserReply).params.data;
      expect(JSON.parse(String(browserData))).toMatchObject({
        id: 2,
        error: { code: ErrorCode.unknown_bridge },
      });
    } finally {
      await Promise.all([yukiServer.close(), browserServer.close()]);
    }
  });

  it("refuses to reuse an unrestricted SSH process as Leader", async () => {
    const cwd = "/home/user/.yuki-remote/agents/leader-1";
    const { remote, runtime, requests } = setupMockRemote("antigravity", {
      sessionId: "s-unrestricted",
      restricted: false,
      runtimeId: "antigravity",
      cwd,
    });
    await expect(
      remote.open(
        runtime,
        INSTALLATION,
        { cwd, env: { YUKI_LEADER: "1" } },
        "host-leader-1",
      ),
    ).rejects.toThrow(
      "Cannot verify Leader permissions on an existing SSH process. Close that session and retry.",
    );
    expect(requests.map((r) => r.method)).toEqual(["session.start"]);
  });

  it("refuses to reuse an existing process when an older daemon omits restricted", async () => {
    const cwd = "/home/user/.yuki-remote/agents/leader-1";
    const { remote, runtime, requests } = setupMockRemote("antigravity", {
      sessionId: "s-legacy",
    });
    await expect(
      remote.open(
        runtime,
        INSTALLATION,
        { cwd, env: { YUKI_LEADER: "1" } },
        "host-leader-1",
      ),
    ).rejects.toThrow(
      "Cannot verify Leader permissions on an existing SSH process. Close that session and retry.",
    );
    expect(requests.map((r) => r.method)).toEqual(["session.start"]);
  });

  it("refuses Leader reuse when runtimeId or cwd does not match", async () => {
    const cwd = "/home/user/.yuki-remote/agents/leader-1";
    const wrongRuntime = setupMockRemote("antigravity", {
      sessionId: "s-wrong-rt",
      restricted: true,
      runtimeId: "claude",
      cwd,
    });
    await expect(
      wrongRuntime.remote.open(
        wrongRuntime.runtime,
        INSTALLATION,
        { cwd, env: { YUKI_LEADER: "1" } },
        "host-leader-1",
      ),
    ).rejects.toThrow(
      "Cannot verify Leader permissions on an existing SSH process. Close that session and retry.",
    );
    expect(wrongRuntime.requests.map((r) => r.method)).toEqual([
      "session.start",
    ]);

    const wrongCwd = setupMockRemote("antigravity", {
      sessionId: "s-wrong-cwd",
      restricted: true,
      runtimeId: "antigravity",
      cwd: "/home/user/repo",
    });
    await expect(
      wrongCwd.remote.open(
        wrongCwd.runtime,
        INSTALLATION,
        { cwd, env: { YUKI_LEADER: "1" } },
        "host-leader-1",
      ),
    ).rejects.toThrow(
      "Cannot verify Leader permissions on an existing SSH process. Close that session and retry.",
    );
    expect(wrongCwd.requests.map((r) => r.method)).toEqual(["session.start"]);
  });

  it("refuses an ordinary launch from silently reusing a restricted Leader process", async () => {
    const cwd = "/home/user/.yuki-remote/agents/leader-1";
    const { remote, runtime, requests } = setupMockRemote("claude", {
      sessionId: "s-restricted",
      restricted: true,
      runtimeId: "claude",
      cwd,
    });
    await expect(
      remote.open(runtime, INSTALLATION, { cwd }, "host-ordinary-1"),
    ).rejects.toThrow(
      "Existing SSH process is restricted to Leader permissions. Close that session and retry.",
    );
    expect(requests.map((r) => r.method)).toEqual(["session.start"]);
  });

  it("resets a stale closed mirror when resuming a verified live Leader process", async () => {
    const cwd = "/home/user/.yuki-remote/agents/leader-1";
    const { remote, runtime } = setupMockRemote("antigravity", {
      sessionId: "s-stale",
      restricted: true,
      runtimeId: "antigravity",
      cwd,
    });
    const stale = remote.hold("s-stale");
    stale.markClosed("previous connection dropped");

    const session = await remote.open(
      runtime,
      INSTALLATION,
      { cwd, env: { YUKI_LEADER: "1" } },
      "host-leader-1",
    );
    expect(session.id).toBe("s-stale");
    expect(session.records().map((r) => r.seq)).toEqual([0]);
  });
});
