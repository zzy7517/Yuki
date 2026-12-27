import { describe, it, expect } from "vitest";
import { clientHello, type ServerFrame } from "@yuki/client-wire-proto";
import { createConnection } from "../src/pipe/connection";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { op } from "@yuki/host-core/wire";

describe("wire unordered concurrency for read-only taskWorkspace ops", () => {
  it("does not block file/diff behind a slow in-flight status call on the same connection", async () => {
    const wire = createWire();
    const releaseStatus = Promise.withResolvers<void>();
    op(
      wire,
      "taskWorkspace",
      "status",
      async () => {
        await releaseStatus.promise;
        return {
          path: "work",
          isGit: true,
          branch: "main",
          changes: [],
          plus: 0,
          minus: 0,
          truncated: false,
        };
      },
      { unordered: true },
    );
    op(
      wire,
      "taskWorkspace",
      "file",
      () => ({
        path: "a.ts",
        kind: "text" as const,
        lines: ["fast"],
        truncated: false,
      }),
      { unordered: true },
    );

    const replies: ServerFrame[] = [];
    const conn = createConnection(
      {
        id: 1,
        send: (frame) => {
          replies.push(frame);
        },
      },
      { wire, mounted: () => [] },
    );
    await conn.handle(clientHello());

    // Fire slow status first, then fast file on the same socket.
    const slowStatus = conn.handle(
      JSON.stringify({
        op: "call",
        requestId: "r-status",
        target: "taskWorkspace",
        action: "status",
        args: { taskId: "t1" },
      }),
    );
    await conn.handle(
      JSON.stringify({
        op: "call",
        requestId: "r-file",
        target: "taskWorkspace",
        action: "file",
        args: { taskId: "t1", path: "a.ts" },
      }),
    );

    // `file` must have replied BEFORE `status` is released.
    expect(
      replies.some((f) => f.type === "reply" && f.requestId === "r-file"),
    ).toBe(true);
    expect(
      replies.some((f) => f.type === "reply" && f.requestId === "r-status"),
    ).toBe(false);

    releaseStatus.resolve();
    await slowStatus;
    expect(
      replies.some((f) => f.type === "reply" && f.requestId === "r-status"),
    ).toBe(true);
  });

  it("never blocks taskWorkspace.status behind a slow taskWorkspace.pullRequest call", async () => {
    const wire = createWire();
    const releasePr = Promise.withResolvers<void>();
    op(
      wire,
      "taskWorkspace",
      "pullRequest",
      async () => {
        await releasePr.promise;
        return { pullRequest: null };
      },
      { unordered: true },
    );
    op(
      wire,
      "taskWorkspace",
      "status",
      () => ({
        path: "work",
        isGit: true,
        branch: "yuki/task-274",
        changes: [],
        plus: 0,
        minus: 0,
        truncated: false,
      }),
      { unordered: true },
    );

    const replies: ServerFrame[] = [];
    const conn = createConnection(
      {
        id: 1,
        send: (frame) => {
          replies.push(frame);
        },
      },
      { wire, mounted: () => [] },
    );
    await conn.handle(clientHello());

    const slowPr = conn.handle(
      JSON.stringify({
        op: "call",
        requestId: "r-pr",
        target: "taskWorkspace",
        action: "pullRequest",
        args: { taskId: "t1" },
      }),
    );
    await conn.handle(
      JSON.stringify({
        op: "call",
        requestId: "r-status",
        target: "taskWorkspace",
        action: "status",
        args: { taskId: "t1" },
      }),
    );

    expect(
      replies.some((f) => f.type === "reply" && f.requestId === "r-status"),
    ).toBe(true);
    expect(
      replies.some((f) => f.type === "reply" && f.requestId === "r-pr"),
    ).toBe(false);

    releasePr.resolve();
    await slowPr;
    expect(
      replies.some((f) => f.type === "reply" && f.requestId === "r-pr"),
    ).toBe(true);
  });
});
