import {
  ATTACH_CHUNK_BYTES,
  type AttachmentView,
} from "@yuki/client-contracts";
import { mount } from "nsh";
import { expect, test } from "nsh/test";
import { createHost } from "../src/services/host";
import {
  createUploadQueue,
  prepareTaskSubmission,
  uploadTaskFiles,
} from "../src/services/upload-queue";

// Pictures pasted into a task's description before the task exists (a new task's form, a draft
// being confirmed): sent once it does, each on its own, and put on the description. One that
// cannot be sent neither takes the others with it nor goes unsaid.

type Call = [string, string, Record<string, unknown>];

/** A host answering as a real one would, refusing what `refuse` names, keeping what was asked. */
function hostWith(
  refuse: (action: string, args: Record<string, unknown>) => boolean = () =>
    false,
) {
  const calls: Call[] = [];
  const host = {
    call: async (
      target: string,
      action: string,
      args: Record<string, unknown>,
    ) => {
      calls.push([target, action, args]);
      if (refuse(action, args)) {
        throw new Error("the link dropped");
      }
      if (action === "attach") {
        return {
          attachment: {
            id: args.uploadId,
            name: args.name,
            contentType: "image/png",
            size: 3,
          },
        };
      }
      return {};
    },
  };
  return { host: host as never, calls };
}

const picture = (name: string): File =>
  new File([new Uint8Array(3)], name, { type: "image/png" });
const pasted = (): { id: string; file: File }[] => [
  { id: "one", file: picture("one.png") },
  { id: "two", file: picture("two.png") },
  { id: "three", file: picture("three.png") },
];

test("each is sent on its own: one that cannot be does not take the others with it, and is counted", async () => {
  const { host, calls } = hostWith((_action, args) => args.name === "two.png");
  expect(await uploadTaskFiles(host, "t1", pasted())).toEqual({
    uploaded: [
      { id: "one", name: "one.png", contentType: "image/png", size: 3 },
      { id: "three", name: "three.png", contentType: "image/png", size: 3 },
    ],
    failed: 1,
  });
  // The one after the one that could not be sent was asked for all the same.
  expect(
    calls
      .filter(([target, action]) => `${target}.${action}` === "tasks.attach")
      .map(([, , args]) => args.uploadId),
  ).toEqual(["one", "two", "three"]);
});

test("those sent are put on the description, and how many are not on the task is said: the one not sent, or all when none could be put on", async () => {
  const first = hostWith((_action, args) => args.name === "two.png");
  expect(
    await prepareTaskSubmission(
      first.host,
      "A task",
      pasted(),
      "backlog",
    ).finish("t1"),
  ).toBe(1);
  expect(first.calls.at(-1)).toEqual([
    "tasks",
    "update",
    {
      taskId: "t1",
      description: "A task",
      attachments: ["one", "three"],
      initialAttachments: true,
    },
  ]);
  const second = hostWith((action) => action === "update");
  expect(
    await prepareTaskSubmission(
      second.host,
      "A task",
      pasted(),
      "backlog",
    ).finish("t1"),
  ).toBe(3);
  const third = hostWith();
  expect(
    await prepareTaskSubmission(
      third.host,
      "A task",
      pasted(),
      "backlog",
    ).finish("t1"),
  ).toBe(0);
  expect(third.calls.at(-1)?.[2].status).toBe(undefined);
  expect(third.calls.at(-1)?.[2]).toMatchObject({
    attachments: ["one", "two", "three"],
  });
});

test("with nothing pasted the host is asked for nothing", async () => {
  const { host, calls } = hostWith();
  expect(
    await prepareTaskSubmission(host, "A task", [], "backlog").finish("t1"),
  ).toBe(0);
  expect(calls).toEqual([]);
});

test("tasks start only in the update that claims every pasted file", async () => {
  const { host, calls } = hostWith();
  const submission = prepareTaskSubmission(host, "A task", pasted(), "todo");
  expect(submission.initialStatus).toBe("backlog");
  expect(prepareTaskSubmission(host, "A task", [], "todo").initialStatus).toBe(
    "todo",
  );
  await submission.finish("t1");
  expect(calls.at(-1)?.[2]).toMatchObject({
    attachments: ["one", "two", "three"],
    status: "todo",
    initialAttachments: true,
  });
  const partial = hostWith((_op, args) => args.name === "two.png");
  expect(
    await prepareTaskSubmission(
      partial.host,
      "A task",
      pasted(),
      "todo",
    ).finish("t1"),
  ).toBe(1);
  expect(partial.calls.at(-1)?.[2].status).toBe(undefined);
});

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
} {
  const box: {
    resolve?: (value: T) => void;
    reject?: (reason: Error) => void;
  } = {};
  const promise = new Promise<T>((resolve, reject) => {
    box.resolve = resolve;
    box.reject = reject;
  });
  return {
    promise,
    resolve: (value: T): void => {
      box.resolve?.(value);
    },
    reject: (reason: Error): void => {
      box.reject?.(reason);
    },
  };
}

async function withHostAt(
  origin: string,
  run: (host: ReturnType<typeof createHost>) => Promise<void>,
): Promise<void> {
  const ref: { host?: ReturnType<typeof createHost> } = {};
  const dispose = mount(() => {
    const host = createHost();
    host.address.set({ origin });
    ref.host = host;
    return null;
  });
  try {
    const host = ref.host;
    if (host === undefined) {
      throw new Error("host did not initialize");
    }
    await run(host);
  } finally {
    dispose();
  }
}

test("createUploadQueue fails and unattaches instead of sticking on uploading when server returns attachment: null", async () => {
  await withHostAt("http://host.invalid", async (host) => {
    const done: AttachmentView[] = [];
    const unattached: string[] = [];
    let idleCalls = 0;
    const queue = createUploadQueue({
      onDone: (_id, attachment) => {
        done.push(attachment);
      },
      onIdle: () => {
        idleCalls++;
      },
    });
    const uploads = queue.uploads(host, {
      attach: async () => {
        await Promise.resolve();
        return { attachment: null };
      },
      unattach: async (id) => {
        unattached.push(id);
        await Promise.resolve();
      },
    });

    uploads.start("u-null", picture("empty.png"));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });

    expect(done).toEqual([]);
    expect(unattached).toEqual(["u-null"]);
    expect(queue.uploading()).toBe(false);
    expect(queue.failed()).toBe(true);
    expect(idleCalls).toBe(1);
    const finalState = uploads.state("u-null");
    expect(finalState?.state).toBe("failed");
    if (finalState?.state === "failed") {
      expect(finalState.retry).toBe(true);
      expect(finalState.error.length).toBeGreaterThan(0);
    }
  });
});

test("createUploadQueue.clear() cancels in-flight chunks, prevents stale state/onDone/thumbnail leaks, and unattaches orphans", async () => {
  await withHostAt("http://host.invalid", async (host) => {
    const done: AttachmentView[] = [];
    const unattached: string[] = [];
    let attachCalls = 0;
    let idleCalls = 0;
    const firstChunk = deferred<{ attachment: AttachmentView | null }>();
    const thumbRead = deferred<ArrayBuffer>();

    const queue = createUploadQueue({
      onDone: (_id, attachment) => {
        done.push(attachment);
      },
      onIdle: () => {
        idleCalls++;
      },
    });
    const target = {
      attach: async () => {
        attachCalls++;
        return firstChunk.promise;
      },
      unattach: async (id: string) => {
        unattached.push(id);
        await Promise.resolve();
      },
    };
    const uploads = queue.uploads(host, target);

    // Multi-chunk file (> ATTACH_CHUNK_BYTES) with a slow arrayBuffer() for thumbnail generation.
    const largeBytes = new Uint8Array(ATTACH_CHUNK_BYTES + 16);
    const slowFile = new File([largeBytes], "big.png", { type: "image/png" });
    let arrayBufferCalls = 0;
    Object.defineProperty(slowFile, "arrayBuffer", {
      value: async (): Promise<ArrayBuffer> => {
        arrayBufferCalls++;
        // First call is thumbnail read; second call is sendFileInChunks.
        if (arrayBufferCalls === 1) {
          return thumbRead.promise;
        }
        await Promise.resolve();
        return largeBytes.buffer;
      },
    });

    uploads.start("u-big", slowFile);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(attachCalls).toBe(1);
    expect(queue.uploading()).toBe(true);

    // Draft clears while chunk 0 and thumbnail read are still in flight.
    queue.clear(host, target, []);
    expect(queue.uploading()).toBe(false);
    expect(queue.states()).toEqual({});

    // Late chunk 0 completion and late thumbnail read resolve after clear().
    firstChunk.resolve({
      attachment: {
        id: "u-big",
        name: "big.png",
        contentType: "image/png",
        size: largeBytes.byteLength,
      },
    });
    thumbRead.resolve(new Uint8Array([1, 2, 3]).buffer);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });

    // Chunk 1 must never be sent, stale state/thumbnail/onDone/onIdle must not leak, and orphan must be unattached.
    expect(attachCalls).toBe(1);
    expect(done).toEqual([]);
    expect(idleCalls).toBe(0);
    expect(queue.uploading()).toBe(false);
    expect(queue.states()).toEqual({});
    expect(uploads.thumbnail("u-big")).toBeUndefined();
    expect(unattached).toContain("u-big");
  });
});
