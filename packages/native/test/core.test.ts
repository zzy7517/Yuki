import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { expect, it } from "vitest";
import {
  artifactLayout,
  artifactPartPath,
  classifyComparisonDecision,
  classifyLocalBranchAncestry,
  eventPayloads,
  cell,
  filterIgnoredFiles,
  gitCleanupCounts,
  isValidBranchRef,
  parseRemoteRefs,
  pathOrder,
  ptyStep,
  gitStatus,
  rankAtRiskPaths,
  resolveDefaultRemoteCandidate,
  searchLines,
  selectAutomaticComparisonTarget,
  aggregateUsageBatch,
  quoteUsage,
  rasterFrame,
  gitWorking,
  limitDiff,
  trimIncompleteUtf8Length,
  unifiedDiff,
  readLines,
  scanMcpFrame,
  diffLineIds,
  splitSshArguments,
  parseSshConfigDirective,
  parseSshIncludeDirective,
  parseSshConfigBlocks,
  parseSshGOutputRaw,
  sshAttemptFailure,
  sshConnectionDrop,
  sshIsRetryableFailureKind,
  sshReadyPoll,
  sshStatusFlags,
  taskQueuedDecision,
  taskPendingDecision,
  taskRecoveryDecision,
  taskAwayDecision,
  taskSettlementDecision,
  workspaceCleanupVerdict,
  workspaceManualVerdict,
  taskGraphEdgeState,
  taskGraphDerive,
  taskGraphGate,
  taskGraphGatePacked,
  taskGraphPropagate,
  taskGraphCheckMutation,
  type WorkspaceVerdictRawInput,
} from "../src/runtime.mjs";

declare const WebAssembly: {
  readonly Module: new (bytes: Uint8Array) => object;
  readonly Instance: new (
    mod: object,
  ) => {
    readonly exports: {
      readonly blood_alloc?: (size: number, align: number) => number;
      readonly blood_free?: (ptr: number, size: number) => void;
      readonly yuki_task_queued?: (...args: number[]) => number;
      readonly yuki_task_pending?: (...args: number[]) => number;
      readonly yuki_task_away?: (...args: number[]) => number;
      readonly yuki_task_settlement?: (...args: number[]) => number;
      readonly yuki_workspace_verdict?: (...args: number[]) => number;
      readonly yuki_compare_state?: (...args: number[]) => number;
      readonly yuki_compare_range?: (...args: number[]) => number;
      readonly yuki_worktree_rule?: (...args: number[]) => number;
      readonly yuki_local_branch_ancestry?: (...args: number[]) => number;
      readonly yuki_ignored_filter?: (...args: number[]) => number;
      readonly yuki_rank_at_risk?: (...args: number[]) => number;
      readonly yuki_cleanup_counts?: (...args: number[]) => number;
      readonly yuki_ssh_is_retryable_kind?: (...args: number[]) => number;
      readonly yuki_ssh_attempt_failure?: (...args: number[]) => number;
      readonly yuki_ssh_connection_drop?: (...args: number[]) => number;
      readonly yuki_ssh_ready_poll?: (...args: number[]) => number;
      readonly yuki_ssh_status_flags?: (...args: number[]) => number;
      readonly yuki_ssh_parse_directive?: (...args: number[]) => number;
      readonly yuki_ssh_parse_g?: (...args: number[]) => number;
      readonly yuki_workspace_manual_verdict?: (...args: number[]) => number;
      readonly yuki_task_graph_edge_state?: (...args: number[]) => number;
    };
  };
};

it("keeps line delivery and usage counters valid across nested memory growth", () => {
  const totals = new Float64Array(23);
  const tokens = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 };
  const row = {
    ...tokens,
    total: 1,
    reasoning: null,
    source: "live",
    status: "ok",
    parent: null,
    cacheReported: false,
  };
  const price = { ...quoteUsage(tokens, tokens), providerCost: 0 };
  aggregateUsageBatch(totals, [row], [price]);
  const lines = Array.from({ length: 129 }, (_, i) => String(i));
  const seen: string[] = [];
  readLines(Buffer.from(lines.join("\n")), new Uint32Array(4), 10, (line) => {
    if (seen.length === 0) {
      gitStatus(`?? ${"雪".repeat(150_000)}\0`);
      aggregateUsageBatch(totals, [{ ...row, status: "error" }], [price]);
    }
    seen.push(line.toString());
  });
  expect(seen).toEqual(lines);
  expect(totals[0]).toBe(2);
  expect(totals[1]).toBe(1);
  expect(totals[18]).toBe(2);
});

it("keeps PNG ranges valid when the checksum callback grows Wasm memory", () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGP8z8DAwMAAAAYIAQHLR3Z1AAAAAElFTkSuQmCC",
    "base64",
  );
  const tags: string[] = [];
  const frame = rasterFrame(png, "image/png", (chunk) => {
    tags.push(chunk.toString("ascii", 0, 4));
    gitStatus(`?? ${"雪".repeat(500_000)}\0`);
    return crc32(chunk);
  });
  expect(tags).toEqual(["IHDR", "IDAT", "IEND"]);
  expect(frame?.scanlines?.data).toEqual(png.subarray(41, 56));
});

it("preserves a search cursor across nested Wasm allocations", () => {
  const columns: number[] = [];
  searchLines(["x ".repeat(260)], "x", true, (_, column) => {
    if (column === 0) {
      // A nested scan can grow shared memory while results are being visited.
      const path = "雪".repeat(400_000);
      expect(gitStatus(`?? ${path}\0`).entries[0]?.path).toBe(path);
    }
    columns.push(column);
    return "skip";
  });
  expect(columns).toEqual(Array.from({ length: 260 }, (_, i) => 2 * i));
});

it.each(["core", "frame", "transport"])(
  "ships %s built from the current Blood sources",
  (name) => {
    const root = resolve(import.meta.dirname, "../../../native", name);
    const hash = createHash("sha256");
    for (const file of readdirSync(root)
      .filter((n) => n.endsWith(".blood"))
      .toSorted()) {
      hash
        .update(file)
        .update("\0")
        .update(readFileSync(join(root, file)))
        .update("\0");
    }
    const generated = readFileSync(
      join(import.meta.dirname, `../src/${name}.gen.mjs`),
      "utf8",
    );
    expect(generated).toContain(hash.digest("hex"));
  },
);

it("orders non-BMP UTF-16 paths with the same prefix and case ties as JavaScript", () => {
  const names = [
    "A/",
    "a.b/",
    "a/",
    "a",
    "A",
    "İ",
    "i",
    "Σ",
    "猫",
    "🌳",
    "\uE000",
  ];
  expect([...pathOrder(names)].map((i) => names[i])).toEqual(names.toSorted());
  expect([...pathOrder(names, true)].map((i) => names[i])).toEqual(
    names.toSorted((a, b) => {
      const x = a.toLowerCase(),
        y = b.toLowerCase();
      if (x === y) {
        if (a === b) {
          return 0;
        }
        return a < b ? -1 : 1;
      }
      return x < y ? -1 : 1;
    }),
  );
});

it("isolates PTY lifecycles and ignores writes after hangup", () => {
  const a = new Uint32Array([0, 0, 80, 24]);
  const b = new Uint32Array(a);
  expect(cell(1.5, 1, 500)).toBe(0);
  expect(cell(Number.NaN, 1, 500)).toBe(0);
  expect(ptyStep(a, 2)).toBe(0);
  expect(ptyStep(a, 0)).toBe(-1);
  expect(ptyStep(b, 0)).toBe(0);
  expect(ptyStep(a, 3, 0, 15)).toBe(143);
  expect(ptyStep(a, 3, 0, 0)).toBe(-1);
});

it("keeps UTF-8 JSON-RPC data across SSE fields and ignores heartbeats", () => {
  expect(
    eventPayloads(
      ': ping\r\n\r\nevent: message\ndata: {\ndata:   "id":"雪"}\n\ndata:\n\ndata: [1,2]',
    ),
  ).toEqual(['{\n"id":"雪"}', "[1,2]"]);
});

it("skips the rest of an accepted row across batches and stops at the callback", () => {
  const hits: number[][] = [];
  searchLines(["x".repeat(600), "xx", "xx"], "x", true, (row, column) => {
    hits.push([row, column]);
    if (row === 1) {
      return "stop";
    }
    return column === 128 ? "accept" : "skip";
  });
  expect(hits).toEqual([
    ...Array.from({ length: 129 }, (_, i) => [0, i]),
    [1, 0],
  ]);
});

it("keeps the CR at the batch boundary and stops on the first excess byte", () => {
  const state = new Uint32Array(4);
  const delivered: number[][] = [];
  const consume = (bytes: Buffer, status: number, size: number): void => {
    delivered.push([bytes.length, status, size]);
  };
  readLines(Buffer.from(`${"x\n".repeat(127)}abc\r`), state, 3, consume);
  readLines(Buffer.from(`\n${"x\n".repeat(126)}abcd\nx\n`), state, 3, consume);
  expect(delivered).toHaveLength(256);
  expect(delivered.slice(127, 129)).toEqual([
    [4, 0, 3],
    [0, 1, 3],
  ]);
  expect(delivered.at(-1)).toEqual([4, -1, 4]);
  expect(
    eventPayloads("data:\uFEFF\u3000\n\ndata: \u00A0雪\u2029\n\n".repeat(260)),
  ).toEqual(Array.from({ length: 260 }, () => "雪"));
});

it("distinguishes probe and display limits and a missing rename source", () => {
  const entries = gitStatus(
    `${" M t\0".repeat(256)}R  new\0old\0?? u\0?? v\0`,
  ).entries;
  const tracked = new Map([["new", { plus: 3, minus: 8 }]]);
  expect(gitWorking(entries, tracked, 1, 256)).toEqual(["u"]);
  const measured = new Map([["u", { plus: 4, minus: 0 }]]);
  const partial = gitWorking(entries, tracked, 1, 258, measured);
  expect(partial.changes.at(-2)).toMatchObject({ plus: 3, minus: 0 });
  expect(partial).toMatchObject({ truncated: true, complete: false });
  expect(gitWorking(entries, tracked, 1, 259, measured)).toMatchObject({
    truncated: false,
    complete: false,
  });
  measured.set("v", { plus: -1, minus: -1 });
  expect(gitWorking(entries, tracked, 1, 259, measured)).toMatchObject({
    truncated: false,
    complete: true,
  });
});

it("clips existing line objects at the first oversized hunk and leaves the input intact", () => {
  const diff = unifiedDiff(
    "p",
    "@@ -1 +1 @@\n@@ -2 +2 @@\n-a\n+b\n@@ -3 +3 @@\n-c\n@@ -4 +4 @@\n+d\n",
    true,
    2000,
    2500,
  );
  const large = diff?.hunks[2];
  if (!diff || !large) {
    throw new Error("Missing hunk");
  }
  expect(limitDiff(diff)).toBe(diff);
  large.heading = "\0".repeat(310_000);
  const clipped = limitDiff(diff);
  expect(clipped).toMatchObject({ plus: 1, minus: 1, truncated: true });
  expect(clipped.hunks).toEqual([diff.hunks[1]]);
  expect(diff.hunks).toHaveLength(4);
});

it("matches exact usage tags and ignores nonfinite quotes", () => {
  const totals = new Float64Array(23);
  const counts = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 };
  const price = quoteUsage(counts, undefined, Number.POSITIVE_INFINITY);
  expect(price.priceKnown).toBe(false);
  const sources = ["live", "live", "legacy", "delta", "live-extra", "legacy\0"];
  const rows = sources.map((source) => ({
    input: counts.input,
    output: counts.output,
    cacheRead: counts.cacheRead,
    cacheWrite: counts.cacheWrite,
    total: 1,
    reasoning: null,
    source,
    status: source === "live" ? "error" : "error-extra",
    parent: source === "delta" ? "p" : "",
    cacheReported: false,
  }));
  const evaluated = sources.map(() => ({
    cost: price.cost,
    cacheSavings: price.cacheSavings,
    priceKnown: price.priceKnown,
    providerCost: 0,
  }));
  aggregateUsageBatch(totals, rows, evaluated);
  expect(totals[1]).toBe(2);
  expect(totals[18]).toBe(4);
  expect(totals[19]).toBe(1);
});

it("resumes GIF data blocks across a window and requires a nonempty first block", () => {
  const gif = Buffer.from(
    "R0lGODdhAgABAIEAAP8AAAAAAAAAAAAAACwAAAAAAgABAAAIBQABAAgIADs=",
    "base64",
  );
  const body = Buffer.concat([
    gif.subarray(0, 36),
    Buffer.alloc(8192, 1),
    gif.subarray(36),
  ]);
  expect(rasterFrame(body, "image/gif", crc32)).toEqual({
    width: 2,
    height: 1,
  });
  const empty = Buffer.concat([gif.subarray(0, 36), Buffer.of(0, 59)]);
  expect(rasterFrame(empty, "image/gif", crc32)).toBeUndefined();
});

it("keeps MCP frame batches valid across nested Wasm memory growth and rejects corrupted body remaining", () => {
  const frames = Array.from(
    { length: 140 },
    (_, i) => `{"id":${String(i)}}\r\n`,
  );
  const chunk = Buffer.from(frames.join(""), "utf8");
  const su = new Uint32Array(8);
  const sf = new Float64Array(6);
  const parts: Buffer[] = [];
  const decoded: string[] = [];
  let grew = false;
  scanMcpFrame(chunk, su, sf, (event) => {
    if (event.kind === "payload-slice") {
      parts.push(chunk.subarray(event.start, event.end));
      return;
    }
    if (event.kind === "frame-complete") {
      if (!grew) {
        grew = true;
        gitStatus(`?? ${"雪".repeat(150_000)}\0`);
      }
      const data =
        parts.length === 1 ? parts[0] : Buffer.concat(parts, event.byteLength);
      parts.length = 0;
      decoded.push(data?.toString("utf8", 0, event.byteLength) ?? "");
    }
  });
  expect(decoded).toHaveLength(140);
  expect(decoded[0]).toBe('{"id":0}');
  expect(decoded[139]).toBe('{"id":139}');
  expect(su[1]).toBe(0);

  for (const remaining of [
    Number.NaN,
    Number.NEGATIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    -5,
    0.5,
  ]) {
    const badU32 = new Uint32Array([0, 3, 0, 0, 0, 0, 0, 0]);
    const badF64 = new Float64Array([0, 0, 0, 0, 5, remaining]);
    expect(() => {
      scanMcpFrame(Buffer.from("hello"), badU32, badF64, () => {});
    }).toThrow(RangeError);
  }
});

it("validates diffLineIds bounds and produces identical ops in scratch and heap paths", () => {
  const prev = new Uint32Array([1, 2, 3, 4]);
  const curr = new Uint32Array([3, 4, 1, 2]);
  const out = new Uint32Array(8);
  const count = diffLineIds(prev, curr, out, 250_000);
  expect([...out.subarray(0, count)]).toEqual([0, 2, 5, 7]);
  expect(() => diffLineIds(prev, curr, new Uint32Array(2), 250_000)).toThrow(
    RangeError,
  );
  expect(() => diffLineIds(prev, curr, out, -1)).toThrow(RangeError);
  expect(() => diffLineIds(prev, curr, out, 2 ** 32)).toThrow(RangeError);
});

it("parses large multi-batch remote ref sets and resolves workspace comparison & worktree-base rules in Blood", () => {
  const lines = [
    "refs/remotes/origin/HEAD\t0001\trefs/remotes/origin/main",
    "refs/remotes/origin/main\t0001\t",
    "refs/remotes/upstream/HEAD\t0002\trefs/remotes/upstream/develop",
    "refs/remotes/upstream/develop\t0002\t",
  ];
  for (let i = 0; i < 600; i++) {
    lines.push(`refs/remotes/origin/feat/中文-${String(i)}\t${String(i)}\t`);
  }
  const parsed = parseRemoteRefs(`${lines.join("\n")}\n`);
  expect(parsed.refs.size).toBe(602);
  expect(parsed.defaults.get("upstream/HEAD")).toBe("upstream/develop");
  expect(
    selectAutomaticComparisonTarget(parsed, { remoteName: "upstream" }),
  ).toBe("upstream/develop");
  expect(
    resolveDefaultRemoteCandidate(
      ["origin", "upstream"],
      parsed.refs,
      parsed.defaults,
    ),
  ).toMatchObject({ remote: "origin", remoteBranch: "main" });
});

it("keeps artifact UTF-8 tail and path scratch views valid across Wasm memory growth", () => {
  const cut = Buffer.from("a中", "utf8").subarray(0, 3);
  expect(trimIncompleteUtf8Length(cut)).toBe(1);
  expect(artifactPartPath("src/app.tsx")).toBe(true);
  // Trigger shared Wasm memory growth, then verify scratch views refresh cleanly.
  gitStatus(`?? ${"雪".repeat(400_000)}\0`);
  expect(trimIncompleteUtf8Length(cut)).toBe(1);
  expect(artifactPartPath("src/app.tsx")).toBe(true);
  expect(artifactPartPath("dir/CON.txt")).toBe(false);
  expect(artifactLayout("index.html", ["caf\u00E9.js", "cafe\u0301.js"])).toBe(
    "conflicting_paths",
  );
  expect(artifactLayout("app", ["app/main.js"])).toBe("file_as_folder");
});

it("splits SSH arguments across scratch, >2048 overflow, memory growth, unicode, and rejects unknown modes", () => {
  expect(
    splitSshArguments(
      String.raw`"C:\Users\a\*" "x\"y" # tail`,
      "quoted-include",
    ),
  ).toEqual([String.raw`C:\Users\a\*`, 'x"y']);
  expect(
    splitSshArguments(String.raw`"C:\Users\a\*" "x\"y" # tail`, "open-ssh"),
  ).toEqual(["C:Usersa*", 'x"y']);
  // Non-ASCII whitespace (NBSP, ideographic space) and astral emoji after escape inside quotes.
  expect(splitSshArguments('a\u00A0"\\🚀"\u3000b', "open-ssh")).toEqual([
    "a",
    "🚀",
    "b",
  ]);
  // Exercise >2048-unit `withText` path AND confirm scratch views stay valid after Wasm memory growth.
  const many = Array.from({ length: 600 }, (_, i) => `host-${i}`);
  expect(splitSshArguments(many.join(" "), "open-ssh")).toEqual(many);
  gitStatus(`?? ${"雪".repeat(400_000)}\0`);
  expect(splitSshArguments("after growth", "open-ssh")).toEqual([
    "after",
    "growth",
  ]);
  // Fail closed on unknown mode even for empty input.
  expect(() => {
    Reflect.apply(splitSshArguments, undefined, ["", "unknown"]);
  }).toThrow(RangeError);

  // Exercise SSH config, ssh -G, and connection policy exports across Wasm memory growth.
  expect(parseSshConfigDirective("HostName = 10.0.0.1")).toEqual({
    key: "hostname",
    rawValue: "10.0.0.1",
  });
  expect(parseSshConfigDirective("HostName foo\nbar")).toBeNull();
  expect(
    parseSshIncludeDirective(String.raw`Include "C:\Users\a\*" extra`),
  ).toEqual([String.raw`C:\Users\a\*`, "extra"]);
  expect(
    parseSshConfigBlocks("Host a b\n  Port 2222\n  HostName 10.0.0.1\n"),
  ).toEqual([{ aliases: ["a", "b"], port: 2222, hostname: "10.0.0.1" }]);
  expect(
    parseSshGOutputRaw(
      "hostname 10.0.0.1\nport 2200\nstricthostkeychecking yes\n",
    ),
  ).toMatchObject({
    hostname: "10.0.0.1",
    port: 2200,
    strictHostKeyChecking: "yes",
  });
  expect(
    sshAttemptFailure({
      attempts: 0,
      delayIndex: 0,
      retryable: true,
      kind: "auth",
      ladder: [1000],
    }),
  ).toEqual({ action: "stop", nextStatus: "auth-failed", attempts: 1 });
  expect(
    sshConnectionDrop({
      eventGeneration: 1,
      currentGeneration: 2,
      want: true,
      delayIndex: 0,
      ladder: [1000],
    }),
  ).toEqual({ action: "ignore" });
  expect(
    sshReadyPoll({
      eventGeneration: 1,
      currentGeneration: 1,
      checkOk: false,
      declined: false,
      masterEnded: false,
      clockLeftMs: 500,
      clockSinceMs: 1000,
      clockRunning: true,
      nowMs: 1100,
      pollMs: 250,
    }),
  ).toEqual({ action: "sleep", sleepMs: 250 });
  expect(sshStatusFlags("deploying").promotesToDeploying).toBe(true);
  expect(sshIsRetryableFailureKind("host-key")).toBe(false);
});

it("evaluates Blood task lifecycle & workspace cleanup verdicts and fails closed on unknown codes", () => {
  expect(
    taskQueuedDecision({
      isExecutorLane: true,
      derivesStatus: false,
      waitsForDeps: true,
      depGate: "resolved",
      laneBusy: false,
      reviewGuarded: false,
      cleanupTaking: false,
      machineKnown: true,
      isRemoteMachine: true,
      machineStanding: "down",
    }),
  ).toEqual({ kind: "wait", reason: "machine_offline" });

  expect(
    taskPendingDecision({
      hasOpenRunInLane: false,
      taskExists: true,
      taskArchived: false,
      isReviewerLane: false,
      derivesStatus: false,
      taskStatus: "blocked",
      waitingForQuestion: false,
      blockedByDependency: false,
      depGate: "broken",
      hasContinuationSession: false,
    }),
  ).toEqual({ action: "hold", reason: "broken_dep_without_session" });

  expect(
    taskRecoveryDecision({
      runStatus: "running",
      role: "executor",
      isExecutorLane: true,
      survivesRestart: true,
      isRemoteMachine: false,
      localDaemonOnline: false,
      localDaemonStanding: "down",
      hasSessionId: true,
      hasNativeSession: true,
      reported: false,
      asked: false,
    }),
  ).toEqual({ action: "fail_restart", checkContinuation: true });

  expect(
    taskAwayDecision({
      runStatus: "running",
      survivesRestart: true,
      isRemoteMachine: true,
      standing: "online",
      role: "executor",
      isExecutorLane: true,
      hasSessionId: true,
      reported: false,
      asked: false,
    }),
  ).toEqual({ action: "resume" });

  const baseVerdict: WorkspaceVerdictRawInput = {
    isLeftover: false,
    machineOnline: true,
    factsState: "present",
    hasTask: true,
    taskStatus: "in_review",
    archived: false,
    hasChildren: false,
    running: false,
    finishedOn: false,
    mergedDays: 3,
    idleDays: null,
    keepIgnoredFiles: true,
    aheadZero: true,
    clean: true,
    ignoredAtRisk: false,
    quietDays: 1,
  };

  expect(workspaceCleanupVerdict(baseVerdict)).toEqual({
    action: "keep",
    cause: "waiting",
    rule: "merged",
    waiting: { elapsedDays: 1, afterDays: 3 },
  });

  // Non-finite, fractional, negative non-null, and out-of-i32 day counts never coerce into false remove.
  for (const quietDays of [
    Number.NaN,
    Number.NEGATIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ]) {
    expect(
      workspaceCleanupVerdict({ ...baseVerdict, mergedDays: 0, quietDays }),
    ).toEqual({
      action: "keep",
      cause: "waiting",
      rule: "merged",
      waiting: { elapsedDays: quietDays, afterDays: 0 },
    });
    expect(
      workspaceCleanupVerdict({
        ...baseVerdict,
        mergedDays: null,
        idleDays: 0,
        quietDays,
      }),
    ).toEqual({
      action: "keep",
      cause: "waiting",
      rule: "idle",
      waiting: { elapsedDays: quietDays, afterDays: 0 },
    });
  }
  for (const mergedDays of [
    Number.NaN,
    Number.NEGATIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ]) {
    expect(
      workspaceCleanupVerdict({ ...baseVerdict, mergedDays, quietDays: 0 }),
    ).toEqual({
      action: "keep",
      cause: "waiting",
      rule: "merged",
      waiting: { elapsedDays: 0, afterDays: mergedDays },
    });
  }
  expect(
    workspaceCleanupVerdict({ ...baseVerdict, mergedDays: 3.5, quietDays: 3 }),
  ).toEqual({
    action: "keep",
    cause: "waiting",
    rule: "merged",
    waiting: { elapsedDays: 3, afterDays: 3.5 },
  });
  expect(
    workspaceCleanupVerdict({ ...baseVerdict, mergedDays: 3.5, quietDays: 4 }),
  ).toEqual({ action: "remove", rule: "merged" });
  expect(
    workspaceCleanupVerdict({ ...baseVerdict, mergedDays: -1, quietDays: -2 }),
  ).toEqual({
    action: "keep",
    cause: "waiting",
    rule: "merged",
    waiting: { elapsedDays: -2, afterDays: -1 },
  });
  expect(
    workspaceCleanupVerdict({ ...baseVerdict, mergedDays: -1, quietDays: 0 }),
  ).toEqual({ action: "remove", rule: "merged" });
  expect(
    workspaceCleanupVerdict({
      ...baseVerdict,
      mergedDays: 2_147_483_648,
      quietDays: 7,
    }),
  ).toEqual({
    action: "keep",
    cause: "waiting",
    rule: "merged",
    waiting: { elapsedDays: 7, afterDays: 2_147_483_648 },
  });
  expect(
    workspaceCleanupVerdict({
      ...baseVerdict,
      mergedDays: 3,
      quietDays: -2_147_483_649,
    }),
  ).toEqual({
    action: "keep",
    cause: "waiting",
    rule: "merged",
    waiting: { elapsedDays: -2_147_483_649, afterDays: 3 },
  });
  expect(
    workspaceCleanupVerdict({
      ...baseVerdict,
      mergedDays: 3,
      quietDays: 2_147_483_648,
    }),
  ).toEqual({ action: "remove", rule: "merged" });

  // Unknown input enums fail closed with RangeError.
  expect(() => {
    Reflect.apply(taskQueuedDecision, undefined, [
      {
        isExecutorLane: true,
        derivesStatus: false,
        waitsForDeps: false,
        depGate: "bogus",
        laneBusy: false,
        reviewGuarded: false,
        cleanupTaking: false,
        machineKnown: true,
        isRemoteMachine: false,
        machineStanding: "online",
      },
    ]);
  }).toThrow(RangeError);
  expect(() => {
    Reflect.apply(taskAwayDecision, undefined, [
      {
        runStatus: "running",
        survivesRestart: true,
        isRemoteMachine: true,
        standing: "bogus",
        role: "executor",
        isExecutorLane: true,
        hasSessionId: true,
        reported: false,
        asked: false,
      },
    ]);
  }).toThrow(RangeError);
  expect(() => {
    Reflect.apply(workspaceCleanupVerdict, undefined, [
      { ...baseVerdict, factsState: "bogus" },
    ]);
  }).toThrow(RangeError);

  // Raw Wasm exports fail closed on unknown enum codes (standing >= 3 -> wait=1; facts_state >= 4 -> unreadable=6).
  const coreSource = readFileSync(
    join(import.meta.dirname, "../src/core.gen.mjs"),
    "utf8",
  );
  const payloadMatch = /export const core =\s*"([^"]+)";/u.exec(coreSource);
  expect(payloadMatch?.[1]).toBeDefined();
  const wasmBytes = inflateRawSync(
    Buffer.from(payloadMatch?.[1] ?? "", "base64"),
  );
  const rawExports = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes))
    .exports;
  expect(typeof rawExports.yuki_task_away).toBe("function");
  expect(typeof rawExports.yuki_workspace_verdict).toBe("function");
  if (typeof rawExports.yuki_task_away === "function") {
    expect(rawExports.yuki_task_away(2, 1, 1, 3, 0, 1, 1, 0, 0)).toBe(1);
    expect(rawExports.yuki_task_away(2, 1, 1, 99, 0, 1, 1, 0, 0)).toBe(1);
  }
  if (typeof rawExports.yuki_workspace_verdict === "function") {
    expect(
      rawExports.yuki_workspace_verdict(
        0,
        1,
        4,
        1,
        5,
        0,
        0,
        0,
        1,
        0,
        0,
        0,
        0,
        1,
        1,
        1,
        0,
        10,
      ),
    ).toBe(6);
    expect(
      rawExports.yuki_workspace_verdict(
        0,
        1,
        99,
        1,
        5,
        0,
        0,
        0,
        1,
        0,
        0,
        0,
        0,
        1,
        1,
        1,
        0,
        10,
      ),
    ).toBe(6);
    // Unknown task_status (>= 8) fails closed to unreadable (6), never falls through to idle remove.
    expect(
      rawExports.yuki_workspace_verdict(
        0,
        1,
        1,
        1,
        8,
        0,
        0,
        0,
        0,
        0,
        0,
        1,
        1,
        1,
        1,
        1,
        0,
        30,
      ),
    ).toBe(6);
  }
  // P4 workspace Blood exports fail closed on invalid enum/mode/OOB inputs and handle large batches cleanly.
  expect(() => {
    Reflect.apply(classifyComparisonDecision, undefined, [
      {
        freshness: "bogus",
        branch: "topic",
        target: "origin/main",
        base: "111",
        head: "222",
        oid: "333",
      },
    ]);
  }).toThrow(RangeError);
  expect(() => filterIgnoredFiles(".env\0", -1)).toThrow(RangeError);
  expect(() => rankAtRiskPaths([".env"], -1)).toThrow(RangeError);
  expect(rankAtRiskPaths(["b", "a"], 2 ** 32)).toEqual(["a", "b"]);
  expect(rankAtRiskPaths(["b", ".env"], Number.MAX_SAFE_INTEGER)).toEqual([
    ".env",
    "b",
  ]);
  expect(isValidBranchRef("feature/中文-🌳")).toBe(true);
  expect(isValidBranchRef("bad:refspec")).toBe(false);
  expect(
    classifyLocalBranchAncestry({
      localOid: "aaa",
      remoteOid: "bbb",
      localIsAncestorOfRemote: true,
      remoteIsAncestorOfLocal: false,
    }),
  ).toBe("fast_forwarded");
  expect(gitCleanupCounts("?? a\nMM b\n!! c\n")).toEqual({
    staged: 1,
    unstaged: 1,
    untracked: 1,
  });

  if (typeof rawExports.yuki_compare_state === "function") {
    expect(rawExports.yuki_compare_state(16, 0, 16, 0, 3)).toBe(-1);
  }
  if (typeof rawExports.yuki_compare_range === "function") {
    expect(rawExports.yuki_compare_range(16, 0, 16, 0, 9, 0, 16, 4)).toBe(-1);
    expect(rawExports.yuki_compare_range(16, 0, 16, 0, 0, 0, 16, 2)).toBe(-1);
  }
  if (typeof rawExports.yuki_worktree_rule === "function") {
    expect(rawExports.yuki_worktree_rule(16, 0, 16, 0, 5, 0, 16, 0)).toBe(-1);
    expect(rawExports.yuki_worktree_rule(16, 0, 16, 0, 9, 0, 16, 0)).toBe(-1);
  }
  if (typeof rawExports.yuki_local_branch_ancestry === "function") {
    expect(rawExports.yuki_local_branch_ancestry(2, 0, 0)).toBe(-1);
    expect(rawExports.yuki_local_branch_ancestry(0, 9, 0)).toBe(-1);
  }
  if (typeof rawExports.yuki_ignored_filter === "function") {
    expect(
      rawExports.yuki_ignored_filter(16, 0, 16, 0, 9, 0, 16, 2, 32, 0),
    ).toBe(-1);
    expect(
      rawExports.yuki_ignored_filter(16, 0, 16, 0, 0, 4, 16, 1, 32, 8),
    ).toBe(-1);
  }
  if (typeof rawExports.yuki_rank_at_risk === "function") {
    expect(rawExports.yuki_rank_at_risk(16, 0, 16, 0, 2, 2, 32, 1)).toBe(-1);
  }
  if (typeof rawExports.yuki_cleanup_counts === "function") {
    expect(rawExports.yuki_cleanup_counts(16, 0, 16, 2)).toBe(-1);
  }

  // Raw Wasm SSH exports fail closed on unknown enums, u32 overflow, NaN/Infinity, and tiny output buffers.
  expect(typeof rawExports.yuki_ssh_is_retryable_kind).toBe("function");
  expect(typeof rawExports.yuki_ssh_attempt_failure).toBe("function");
  expect(typeof rawExports.yuki_ssh_connection_drop).toBe("function");
  expect(typeof rawExports.yuki_ssh_ready_poll).toBe("function");
  expect(typeof rawExports.yuki_ssh_status_flags).toBe("function");
  expect(typeof rawExports.yuki_ssh_parse_directive).toBe("function");
  expect(typeof rawExports.yuki_ssh_parse_g).toBe("function");
  if (typeof rawExports.yuki_ssh_is_retryable_kind === "function") {
    expect(rawExports.yuki_ssh_is_retryable_kind(0)).toBe(0);
    expect(rawExports.yuki_ssh_is_retryable_kind(1)).toBe(0);
    expect(rawExports.yuki_ssh_is_retryable_kind(7)).toBe(0);
    expect(rawExports.yuki_ssh_is_retryable_kind(99)).toBe(0);
  }
  if (typeof rawExports.yuki_ssh_attempt_failure === "function") {
    // Unknown kind -> stop(error)=1; u32::MAX attempts -> exhausted=2 (no wraparound).
    expect(rawExports.yuki_ssh_attempt_failure(0, 1, 7, 9)).toBe(1);
    expect(rawExports.yuki_ssh_attempt_failure(4_294_967_295, 1, 2, 9)).toBe(2);
    expect(rawExports.yuki_ssh_attempt_failure(0, 1, 1, 9)).toBe(0);
  }
  if (typeof rawExports.yuki_ssh_connection_drop === "function") {
    expect(rawExports.yuki_ssh_connection_drop(Number.NaN, Number.NaN, 1)).toBe(
      0,
    );
    expect(
      rawExports.yuki_ssh_connection_drop(
        Number.POSITIVE_INFINITY,
        Number.POSITIVE_INFINITY,
        1,
      ),
    ).toBe(0);
  }
  if (typeof rawExports.yuki_ssh_status_flags === "function") {
    expect(rawExports.yuki_ssh_status_flags(8)).toBe(0);
    expect(rawExports.yuki_ssh_status_flags(99)).toBe(0);
  }
  if (
    typeof rawExports.blood_alloc === "function" &&
    typeof rawExports.blood_free === "function"
  ) {
    const ptr = rawExports.blood_alloc(64, 16) >>> 0;
    try {
      if (typeof rawExports.yuki_ssh_ready_poll === "function") {
        // Undersized out_sleep (len 0) fails closed with SSH_ERR instead of returning sleep.
        expect(
          rawExports.yuki_ssh_ready_poll(
            1,
            1,
            0,
            0,
            0,
            1000,
            0,
            1,
            100,
            250,
            ptr,
            0,
          ) >>> 0,
        ).toBe(4_294_967_295);
        expect(
          rawExports.yuki_ssh_ready_poll(
            Number.NaN,
            Number.NaN,
            1,
            0,
            0,
            1000,
            0,
            0,
            0,
            250,
            ptr,
            1,
          ),
        ).toBe(0);
        expect(
          rawExports.yuki_ssh_ready_poll(
            1,
            1,
            0,
            0,
            0,
            Number.NaN,
            0,
            1,
            100,
            250,
            ptr,
            1,
          ),
        ).toBe(4);
      }
      if (typeof rawExports.yuki_ssh_parse_directive === "function") {
        expect(
          rawExports.yuki_ssh_parse_directive(ptr, 0, ptr + 16, 2) >>> 0,
        ).toBe(4_294_967_295);
      }
      if (typeof rawExports.yuki_ssh_parse_g === "function") {
        expect(
          rawExports.yuki_ssh_parse_g(
            ptr,
            0,
            ptr + 16,
            4,
            ptr + 32,
            1,
            ptr + 40,
            0,
          ) >>> 0,
        ).toBe(4_294_967_295);
      }
    } finally {
      rawExports.blood_free(ptr, 64);
    }
  }

  // Unknown dep_gate in raw task_queued / task_pending fails closed (never starts).
  expect(typeof rawExports.yuki_task_queued).toBe("function");
  if (typeof rawExports.yuki_task_queued === "function") {
    expect(rawExports.yuki_task_queued(1, 0, 1, 99, 0, 0, 0, 1, 0, 0)).toBe(2);
  }
  expect(typeof rawExports.yuki_task_pending).toBe("function");
  if (typeof rawExports.yuki_task_pending === "function") {
    expect(rawExports.yuki_task_pending(0, 1, 0, 0, 0, 1, 0, 0, 99, 0)).toBe(5);
  }
  // Raw yuki_workspace_manual_verdict fails closed on unknown facts_state (>= 4) and re-occupied leftovers.
  expect(typeof rawExports.yuki_workspace_manual_verdict).toBe("function");
  if (typeof rawExports.yuki_workspace_manual_verdict === "function") {
    expect(
      rawExports.yuki_workspace_manual_verdict(
        1,
        0,
        1,
        1,
        0,
        99,
        1,
        0,
        0,
        1,
        1,
      ),
    ).toBe(5);
    expect(
      rawExports.yuki_workspace_manual_verdict(1, 1, 1, 1, 0, 1, 1, 0, 0, 1, 1),
    ).toBe(9);
  }
  // Raw yuki_task_settlement fails closed (0xFFFF_FFFF) on invalid enum codes or undersized output.
  expect(typeof rawExports.yuki_task_settlement).toBe("function");
  if (
    typeof rawExports.yuki_task_settlement === "function" &&
    typeof rawExports.blood_alloc === "function" &&
    typeof rawExports.blood_free === "function"
  ) {
    const outPtr = rawExports.blood_alloc(24, 16) >>> 0;
    try {
      expect(
        rawExports.yuki_task_settlement(
          0,
          1,
          0,
          99,
          3,
          0,
          0,
          0,
          0,
          1,
          0,
          0,
          1,
          2,
          outPtr,
          6,
        ) >>> 0,
      ).toBe(4_294_967_295);
      expect(
        rawExports.yuki_task_settlement(
          0,
          1,
          0,
          0,
          3,
          0,
          0,
          0,
          0,
          1,
          0,
          0,
          1,
          2,
          outPtr,
          3,
        ) >>> 0,
      ).toBe(4_294_967_295);
    } finally {
      rawExports.blood_free(outPtr, 24);
    }
  }
  // Raw yuki_task_graph_edge_state fails closed on unknown status (>= 8).
  expect(typeof rawExports.yuki_task_graph_edge_state).toBe("function");
  if (typeof rawExports.yuki_task_graph_edge_state === "function") {
    expect(rawExports.yuki_task_graph_edge_state(8, 0) >>> 0).toBe(
      4_294_967_295,
    );
  }

  // Adapter checks for new Track T exports (settlement, manual cleanup, task graph).
  expect(
    taskSettlementDecision({
      remote: true,
      opened: true,
      closing: true,
      stopped: undefined,
      endedStatus: "interrupted",
      hasEndedError: false,
      hasReviewVerifyError: false,
      reported: false,
      asked: false,
      inputStarted: true,
      resumedGone: false,
      role: "executor",
      isExecutorLane: true,
      runStatus: "running",
    }),
  ).toEqual({ action: "detach_leave_running" });
  expect(() => {
    Reflect.apply(taskSettlementDecision, undefined, [
      {
        remote: false,
        opened: true,
        closing: false,
        stopped: "bogus",
        endedStatus: "completed",
        hasEndedError: false,
        hasReviewVerifyError: false,
        reported: false,
        asked: false,
        inputStarted: true,
        resumedGone: false,
        role: "executor",
        isExecutorLane: true,
        runStatus: "running",
      },
    ]);
  }).toThrow(RangeError);

  expect(
    workspaceManualVerdict({
      isLeftover: true,
      claimedNow: true,
      machineOnline: true,
      identityKnown: true,
      running: false,
      factsState: "present",
      clean: true,
      keepIgnoredFiles: true,
      ignoredAtRisk: false,
      discardChanges: true,
      discardIgnoredFiles: true,
    }),
  ).toEqual({ action: "forget_reclaimed" });
  expect(() => {
    Reflect.apply(workspaceManualVerdict, undefined, [
      {
        isLeftover: false,
        claimedNow: true,
        machineOnline: true,
        identityKnown: true,
        running: false,
        factsState: "bogus",
        clean: true,
        keepIgnoredFiles: true,
        ignoredAtRisk: false,
        discardChanges: false,
        discardIgnoredFiles: false,
      },
    ]);
  }).toThrow(RangeError);

  expect(taskGraphEdgeState("in_review", false)).toBe("resolved");
  expect(taskGraphEdgeState("in_review", true)).toBe("waiting");
  expect(taskGraphEdgeState("cancelled", false)).toBe("cancelled");
  expect(taskGraphDerive(["done", "cancelled"])).toEqual({
    status: "done",
    reason: "subtasks",
  });
  expect(taskGraphDerive(["cancelled"])).toEqual({
    status: "blocked",
    reason: "all_cancelled",
  });
  expect(taskGraphDerive(["later", "cancelled"])).toBeUndefined();
  expect(
    taskGraphGate([
      {
        targetIndex: 2,
        targetStatus: "in_review",
        requireDone: false,
        inherited: false,
      },
      {
        targetIndex: 2,
        targetStatus: "in_review",
        requireDone: true,
        inherited: true,
      },
    ]),
  ).toEqual({
    state: "waiting",
    edges: [{ index: 0, requireDone: true, state: "waiting" }],
  });
  // High-fan-in packed gate (>64 edges exercises hash dedup + heap path) with V-51 override.
  const packedFanIn = new Uint32Array(256 * 4);
  for (let i = 0; i < 200; i += 1) {
    const base = i * 4;
    packedFanIn[base] = i;
    packedFanIn[base + 1] = 3; // in_review
    packedFanIn[base + 2] = 0;
    packedFanIn[base + 3] = 0;
  }
  for (let i = 0; i < 56; i += 1) {
    const base = (200 + i) * 4;
    packedFanIn[base] = i * 2;
    packedFanIn[base + 1] = 3; // in_review
    packedFanIn[base + 2] = 1; // inherited requireDone=true
    packedFanIn[base + 3] = 1;
  }
  const packedRes = taskGraphGatePacked(packedFanIn, 256, true);
  expect(packedRes.state).toBe("waiting");
  expect(packedRes.count).toBe(200);
  expect(packedRes.out?.[0]).toBe(0);
  expect(packedRes.out?.[1]).toBe(1);
  expect(packedRes.out?.[2]).toBe(1);
  expect(packedRes.out?.[3]).toBe(1);
  expect(packedRes.out?.[4]).toBe(0);
  expect(packedRes.out?.[5]).toBe(0);
  // Resolved fast path with needEdges=false returns out=null.
  const packedResolved = new Uint32Array(20 * 4);
  for (let i = 0; i < 20; i += 1) {
    packedResolved[i * 4] = i;
    packedResolved[i * 4 + 1] = 5; // done
  }
  expect(taskGraphGatePacked(packedResolved, 20, false)).toEqual({
    state: "resolved",
    count: 20,
    out: null,
  });
  // Unknown status code in packed buffer fails closed with RangeError.
  const packedBad = new Uint32Array([0, 99, 0, 0, 1, 5, 0, 0]);
  expect(() => taskGraphGatePacked(packedBad, 2, false)).toThrow(RangeError);
  expect(() => taskGraphGatePacked(new Uint32Array(2), 2, false)).toThrow(
    RangeError,
  );
  expect(
    taskGraphPropagate([
      { parentIndex: null, status: "todo", runsWithChildren: false },
      { parentIndex: 0, status: "todo", runsWithChildren: false },
      { parentIndex: 1, status: "done", runsWithChildren: false },
    ]),
  ).toEqual([
    { index: 1, status: "done", reason: "subtasks" },
    { index: 0, status: "done", reason: "subtasks" },
  ]);
  expect(
    taskGraphCheckMutation({
      nodes: [
        { parentIndex: null, runsWithChildren: false },
        { parentIndex: null, runsWithChildren: false },
      ],
      edges: [{ fromIndex: 0, toIndex: 1 }],
      mode: "edge",
      subjectIndex: 1,
      targetIndex: 0,
    }),
  ).toEqual({ kind: "cycle", cycle: [1, 0, 1] });
  expect(() => {
    taskGraphCheckMutation({
      nodes: [{ parentIndex: null, runsWithChildren: false }],
      edges: [],
      mode: "edge",
      subjectIndex: 0,
      targetIndex: 99,
    });
  }).toThrow(RangeError);
});
