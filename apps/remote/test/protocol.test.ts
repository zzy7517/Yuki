/*
 * The framing of the host's connection to the remote program: a 13-byte header and a payload,
 * read as it comes, and the sentinel the relay prints first.
 */
import { expectPresent } from "../../../test/expect-present";
import {
  base64EncodedLength,
  BROWSER_ERROR_CODES,
  BROWSER_MAX_FRAME_BYTES,
  BROWSER_STREAM_ACK_WINDOW as CONTRACT_BROWSER_STREAM_ACK_WINDOW,
  REMOTE_MAX_FRAME_BYTES,
} from "@yuki/client-contracts";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  BROWSER_FRAME_MAX_BYTES,
  BROWSER_STREAM_ACK_WINDOW,
  encodeFrame,
  encodeJson,
  ErrorCode,
  FrameDecoder,
  FrameType,
  HEADER,
  MAX_FRAME,
  MAX_PREAMBLE,
  MAX_RETAINED,
  parseJson,
  PROTOCOL,
  SENTINEL,
  SentinelReader,
  type BrowserMethodName,
  type ControlAnswers,
  type AnswerOutcome,
  type DaemonNotificationName,
  type DaemonNotificationParamsOf,
  type ExtendedDaemonNotificationName,
  type ExtendedDaemonNotificationParamsOf,
  type ParamsOf,
  type ReplyOf,
} from "@yuki/remote-protocol";
import {
  FrameDecoder as LegacyFrameDecoder,
  PROTOCOL as legacyProtocol,
} from "@yuki/remote/protocol";

const frame = (type: number, id: number, ack: number, text: string): Buffer =>
  encodeFrame(type, id, ack, text);

describe("session.control", () => {
  it("binds arguments to the operation and preserves the existing wire names", () => {
    type Call = ParamsOf<"session.control">;
    const calls = [
      { sessionId: "s", op: "withdraw", args: { value: "input" } },
      { sessionId: "s", op: "stopTask", args: { value: "task" } },
      { sessionId: "s", op: "abort" },
    ] satisfies Call[];
    for (const params of calls) {
      const message = {
        jsonrpc: "2.0",
        id: 1,
        method: "session.control",
        params,
      } as const;
      const encoded = expectPresent(
        new FrameDecoder().feed(encodeJson(message, 1, 0))[0],
      );
      expect(parseJson(encoded.payload)).toEqual(message);
    }
    expectTypeOf<{
      sessionId: string;
      op: "withdraw";
      args: { input: string };
    }>().not.toExtend<Call>();
    expectTypeOf<{ sessionId: string; op: "prompt" }>().not.toExtend<Call>();
    expectTypeOf<
      ControlAnswers["answerQuestion"]
    >().toEqualTypeOf<AnswerOutcome>();
  });
});

describe("frames", () => {
  it("keeps the original daemon entry point on the shared wire format", () => {
    expect(legacyProtocol).toBe(PROTOCOL);
    expect(
      new LegacyFrameDecoder().feed(
        encodeFrame(FrameType.Regular, 1, 0, "hello"),
      ),
    ).toEqual([
      { type: FrameType.Regular, id: 1, ack: 0, payload: Buffer.from("hello") },
    ]);
  });

  it("are a 13-byte header and the payload: type, the sender's count, its ack, the length", () => {
    const bytes = frame(FrameType.Regular, 7, 42, "hello");
    expect(bytes.length).toBe(HEADER + 5);
    expect([...bytes.subarray(0, HEADER)]).toEqual([
      1, 0, 0, 0, 7, 0, 0, 0, 42, 0, 0, 0, 5,
    ]);
    expect(bytes.subarray(HEADER).toString()).toBe("hello");
  });

  it("are read as they come, however they are cut", () => {
    const decoder = new FrameDecoder();
    const first = frame(FrameType.Regular, 1, 0, "one");
    const second = frame(FrameType.KeepAlive, 2, 5, "");
    const third = frame(
      FrameType.Regular,
      3,
      1,
      '{"jsonrpc":"2.0","id":9,"result":{"ok":true}}',
    );
    const all = Buffer.concat([first, second, third]);
    const cut = Math.floor(first.length / 2);
    expect(decoder.feed(all.subarray(0, cut))).toEqual([]);
    const got = [
      ...decoder.feed(all.subarray(cut, first.length + second.length + 3)),
      ...decoder.feed(all.subarray(first.length + second.length + 3)),
    ];
    expect(got.map((one) => [one.type, one.id, one.ack])).toEqual([
      [FrameType.Regular, 1, 0],
      [FrameType.KeepAlive, 2, 5],
      [FrameType.Regular, 3, 1],
    ]);
    expect(got[2]?.payload.toString()).toContain('"ok":true');
    expect(parseJson(expectPresent(got[2]).payload).jsonrpc).toBe("2.0");
    expect(decoder.hasPending).toBe(false);
    expect(decoder.buffered).toBe(0);
  });

  it("are too large past the cap, on both ends", () => {
    expect(() =>
      encodeFrame(FrameType.Regular, 1, 0, "x".repeat(MAX_FRAME + 1)),
    ).toThrow(/too large/u);
    const decoder = new FrameDecoder();
    const lying = Buffer.alloc(HEADER);
    lying[0] = 1;
    lying.writeUInt32BE(MAX_FRAME + 1, 9);
    expect(() => decoder.feed(lying)).toThrow(/too large/u);
    // And what is held back for a paused reader is bounded: past what may be retained, the connection is bad.
    const held = new FrameDecoder({ maxFramesPerTurn: 1 });
    const first = frame(FrameType.Regular, 1, 0, "first");
    expect(
      held.feed(
        Buffer.concat([first, Buffer.alloc(MAX_RETAINED - first.length)]),
      ),
    ).toHaveLength(1);
    expect(held.buffered).toBe(MAX_RETAINED - first.length);
    expect(() => held.feed(Buffer.alloc(first.length + 1))).toThrow(
      /retained/u,
    );
  });

  it("are handed out a turn at a time, with a pause and a resume", () => {
    let paused = 0;
    let resumed = 0;
    const decoder = new FrameDecoder({
      maxFramesPerTurn: 2,
      pause: () => {
        paused += 1;
      },
      resume: () => {
        resumed += 1;
      },
    });
    const many = Buffer.concat([
      frame(1, 1, 0, "a"),
      frame(1, 2, 0, "b"),
      frame(1, 3, 0, "c"),
      frame(1, 4, 0, "d"),
    ]);
    const turn = decoder.feed(many);
    expect(turn.map((one) => one.id)).toEqual([1, 2]);
    expect(paused).toBe(1);
    expect(decoder.hasPending).toBe(true);
    // Nothing more comes in: what is held is flushed, and the source is let go of when drained.
    expect(decoder.flush().map((one) => one.id)).toEqual([3, 4]);
    expect(resumed).toBe(1);
    expect(decoder.hasPending).toBe(false);
  });

  it("carry one JSON-RPC message as the length says, and nothing past a null is read", () => {
    const bytes = encodeJson(
      { jsonrpc: "2.0", id: 3, method: "ping", params: {} },
      9,
      0,
    );
    const [one] = new FrameDecoder().feed(bytes);
    expect(parseJson(expectPresent(one).payload)).toEqual({
      jsonrpc: "2.0",
      id: 3,
      method: "ping",
      params: {},
    });
    expect(() => parseJson(Buffer.from('{"jsonrpc":"1.0"}'))).toThrow(
      /not JSON-RPC/u,
    );
  });

  it("rejects envelopes with invalid method, response id or refusal fields", () => {
    for (const invalid of [
      { method: 42 },
      { id: "not-a-number" },
      { id: 1, error: { message: "missing code" } },
    ]) {
      const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...invalid }));
      expect(() => parseJson(bytes)).toThrow(/not JSON-RPC/u);
    }
  });

  it("have codes of their own from -32001", () => {
    expect(ErrorCode.gap).toBeLessThan(-32_000);
    expect(Object.keys(ErrorCode)).toContain("busy");
  });
});

describe("the sentinel", () => {
  it("is found after the noise a login script prints, and what follows it is the stream", () => {
    const reader = new SentinelReader();
    const rest = frame(FrameType.Regular, 1, 0, "after");
    expect(
      reader.feed(Buffer.from("Welcome to the lab\nLast login: yesterday\n")),
    ).toMatchObject({ kind: "waiting" });
    expect(reader.feed(Buffer.concat([Buffer.from(SENTINEL), rest]))).toEqual({
      kind: "ready",
      rest,
      preamble: "Welcome to the lab\nLast login: yesterday\n",
    });
    expect(reader.done).toBe(true);
    // Past it, everything is the stream's.
    expect(reader.feed(Buffer.from("more"))).toMatchObject({
      kind: "ready",
      rest: Buffer.from("more"),
    });
  });

  it("is a refusal when the relay says so in its own words, and when nothing like it ever comes", () => {
    const reader = new SentinelReader();
    expect(
      reader.feed(
        Buffer.from("Welcome\nYUKI-REMOTE v1 REFUSED no-daemon ENOENT\n"),
      ),
    ).toEqual({
      kind: "refused",
      line: "no-daemon ENOENT",
      preamble: "Welcome\n",
    });
    expect(reader.done).toBe(true);
    // Noise without end, with or without newlines, is given up on past what may be read.
    const quiet = new SentinelReader();
    expect(quiet.feed(Buffer.alloc(MAX_PREAMBLE + 1, 65))).toMatchObject({
      kind: "refused",
    });
    const lines = new SentinelReader();
    expect(
      lines.feed(Buffer.from(`${"line\n".repeat(MAX_PREAMBLE / 5 + 1)}`)),
    ).toMatchObject({ kind: "refused" });
  });

  it("matches the client-contracts remote frame byte ceiling", () => {
    expect(MAX_FRAME).toBe(REMOTE_MAX_FRAME_BYTES);
  });
});

describe("embedded browser remote protocol", () => {
  it("keeps PROTOCOL at 1 and aligns every browser ErrorCode with client-contracts", () => {
    expect(PROTOCOL).toBe(1);
    const codes = Object.values(ErrorCode);
    expect(new Set(codes).size).toBe(codes.length);
    for (const name of BROWSER_ERROR_CODES) {
      expect(Object.hasOwn(ErrorCode, name)).toBe(true);
    }
    for (const code of [
      ErrorCode.unknown_browser,
      ErrorCode.browser_unavailable,
      ErrorCode.browser_policy_denied,
      ErrorCode.browser_control_conflict,
      ErrorCode.browser_limit_reached,
      ErrorCode.browser_timeout,
    ]) {
      expect(code).toBeLessThan(-32_009);
    }
    // Existing protocol codes stay intact.
    expect(ErrorCode.gap).toBe(-32_001);
    expect(ErrorCode.unknown_session).toBe(-32_002);
    expect(ErrorCode.bridge_disconnected).toBe(-32_009);
  });

  it("matches client-contracts browser frame budget and keeps max frames far below MAX_FRAME", () => {
    expect(BROWSER_FRAME_MAX_BYTES).toBe(BROWSER_MAX_FRAME_BYTES);
    expect(BROWSER_STREAM_ACK_WINDOW).toBe(CONTRACT_BROWSER_STREAM_ACK_WINDOW);
    expect(BROWSER_STREAM_ACK_WINDOW).toBe(1);

    // Even a maximum-sized JPEG frame plus JSON-RPC notification envelope stays far below 4 MiB.
    const maxJpegBase64 = "A".repeat(
      base64EncodedLength(BROWSER_FRAME_MAX_BYTES),
    );
    const frameNotification: DaemonNotificationParamsOf<"browser.frame"> = {
      browserId: "br-remote-1",
      viewerId: "viewer-1",
      seq: 7,
      jpegBase64: maxJpegBase64,
      width: 1280,
      height: 800,
      cursor: "default",
      timestamp: 1_700_000_000_000,
    };
    const encoded = encodeJson(
      {
        jsonrpc: "2.0",
        method: "browser.frame",
        // Directly assignable to Record<string, unknown> without object spread.
        params: frameNotification,
      },
      11,
      3,
    );
    expect(encoded.length).toBeLessThan(MAX_FRAME / 8);
    const [decoded] = new FrameDecoder().feed(encoded);
    expect(decoded).toBeDefined();
    if (decoded === undefined) {
      return;
    }
    expect(parseJson(decoded.payload)).toMatchObject({
      jsonrpc: "2.0",
      method: "browser.frame",
      params: { browserId: "br-remote-1", viewerId: "viewer-1", seq: 7 },
    });
  });

  it("declares all 7 browser RPC methods and 3 daemon push notifications assignable to Record<string, unknown>", () => {
    const browserMethods: Record<BrowserMethodName, true> = {
      "browser.probe": true,
      "browser.open": true,
      "browser.close": true,
      "browser.command": true,
      "browser.streamAttach": true,
      "browser.streamDetach": true,
      "browser.streamAck": true,
    };
    const daemonNotifications: Record<DaemonNotificationName, true> = {
      "browser.frame": true,
      "browser.state": true,
      "browser.selectPopup": true,
      "browser.download": true,
      "browser.closed": true,
    };
    const extendedNotifications: Record<ExtendedDaemonNotificationName, true> =
      {
        "browser.opened": true,
        ...daemonNotifications,
      };
    expect(Object.keys(browserMethods).toSorted()).toEqual([
      "browser.close",
      "browser.command",
      "browser.open",
      "browser.probe",
      "browser.streamAck",
      "browser.streamAttach",
      "browser.streamDetach",
    ]);
    expect(Object.keys(daemonNotifications).toSorted()).toEqual([
      "browser.closed",
      "browser.download",
      "browser.frame",
      "browser.selectPopup",
      "browser.state",
    ]);
    expect(Object.keys(extendedNotifications).toSorted()).toEqual([
      "browser.closed",
      "browser.download",
      "browser.frame",
      "browser.opened",
      "browser.selectPopup",
      "browser.state",
    ]);
    const openedNotif: ExtendedDaemonNotificationParamsOf<"browser.opened"> = {
      browserId: "br-popup-1",
      scope: "scope-1",
      mode: "managed",
      profile: { kind: "named", name: "default" },
      startedAt: 100,
      state: {
        browserId: "br-popup-1",
        url: "https://example.com/popup",
        title: "Popup",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        control: "idle",
        secretTaint: false,
        consoleErrorCount: 0,
        viewport: { width: 1280, height: 800, dpr: 1 },
        viewerCount: 0,
        updatedAt: 100,
      },
    };
    const openedRecord: Record<string, unknown> = openedNotif;
    expect(openedRecord.browserId).toBe("br-popup-1");

    const probeParams: ParamsOf<"browser.probe"> = { checkAttachPort: 9222 };
    const openParams: ParamsOf<"browser.open"> = {
      scope: "scope-1",
      workspaceRoot: "/workspace/project",
      url: "https://example.com",
      mode: "managed",
      profile: { kind: "named", name: "default" },
      viewport: { width: 1280, height: 800, dpr: 1 },
    };
    const closeParams: ParamsOf<"browser.close"> = {
      browserId: "br-1",
      reason: "user_closed",
    };
    const cmdParams: ParamsOf<"browser.command"> = {
      browserId: "br-1",
      actor: "agent",
      command: { kind: "snapshot", interactive: true, delta: true },
    };
    const attachParams: ParamsOf<"browser.streamAttach"> = {
      browserId: "br-1",
      viewerId: "v-1",
      viewport: { width: 1280, height: 800, dpr: 1 },
    };
    const detachParams: ParamsOf<"browser.streamDetach"> = {
      browserId: "br-1",
      viewerId: "v-1",
    };
    const ackParams: ParamsOf<"browser.streamAck"> = {
      browserId: "br-1",
      viewerId: "v-1",
      seq: 1,
    };
    const attachReply: ReplyOf<"browser.streamAttach"> = {
      state: {
        browserId: "br-1",
        url: "https://example.com",
        title: "Example",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        control: "agent",
        secretTaint: false,
        consoleErrorCount: 0,
        viewport: { width: 1280, height: 800, dpr: 1 },
        viewerCount: 1,
        updatedAt: 100,
      },
      lastSeq: 0,
      maxFrameBytes: BROWSER_FRAME_MAX_BYTES,
      ackWindow: BROWSER_STREAM_ACK_WINDOW,
    };
    const stateNotif: DaemonNotificationParamsOf<"browser.state"> = {
      browserId: "br-1",
      state: attachReply.state,
    };
    const closedNotif: DaemonNotificationParamsOf<"browser.closed"> = {
      browserId: "br-1",
      reason: "idle_timeout",
    };

    // Every param and notification payload must be directly assignable to Record<string, unknown>
    // so `RemoteProgram.request` -> `#ask` compiles once Wave 2 extends `Methods`.
    const wirePayloads: readonly Record<string, unknown>[] = [
      probeParams,
      openParams,
      closeParams,
      cmdParams,
      attachParams,
      detachParams,
      ackParams,
      stateNotif,
      closedNotif,
    ];
    expect(wirePayloads).toHaveLength(9);
    expect(attachReply.ackWindow).toBe(1);
    expect(stateNotif.state.control).toBe("agent");
    expect(closedNotif.reason).toBe("idle_timeout");
  });

  it("exposes keepIgnoredFiles and ignored-files keep reason on worktree.remove", () => {
    const params: ParamsOf<"worktree.remove"> = {
      path: "/tmp/worktrees/task-1",
      projectPath: "/tmp/project",
      keepIgnoredFiles: true,
    };
    const reply: ReplyOf<"worktree.remove"> = {
      result: "kept",
      why: "ignored-files",
    };
    expect(params.keepIgnoredFiles).toBe(true);
    expect(reply).toEqual({ result: "kept", why: "ignored-files" });
  });
});
