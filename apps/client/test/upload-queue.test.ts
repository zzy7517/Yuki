import { expect, test } from "nsh/test";
import { landTaskFiles, uploadTaskFiles } from "../src/services/upload-queue";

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
      if (refuse(action, args)) throw new Error("the link dropped");
      if (action === "attach")
        return {
          attachment: {
            id: args.uploadId,
            name: args.name,
            contentType: "image/png",
            size: 3,
          },
        };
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
  expect(await landTaskFiles(first.host, "t1", "A task", pasted())).toBe(1);
  expect(first.calls.at(-1)).toEqual([
    "tasks",
    "update",
    { taskId: "t1", description: "A task", attachments: ["one", "three"] },
  ]);
  const second = hostWith((action) => action === "update");
  expect(await landTaskFiles(second.host, "t1", "A task", pasted())).toBe(3);
  const third = hostWith();
  expect(await landTaskFiles(third.host, "t1", "A task", pasted())).toBe(0);
  expect(third.calls.at(-1)?.[2]).toMatchObject({
    attachments: ["one", "two", "three"],
  });
});

test("with nothing pasted the host is asked for nothing", async () => {
  const { host, calls } = hostWith();
  expect(await landTaskFiles(host, "t1", "A task", [])).toBe(0);
  expect(calls).toEqual([]);
});
