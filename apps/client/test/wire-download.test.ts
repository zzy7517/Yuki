import { expect, test } from "nsh/test";
import { readOverWire } from "../src/services/downloads";

const file = { name: "a", contentType: "text/plain", size: 2 };
const first = { ...file, offset: 0, data: btoa("a"), done: false };
const last = { ...file, offset: 1, data: btoa("b"), done: true };

for (const [label, chunk] of Object.entries({
  "an empty unfinished reply": { ...first, data: "" },
  "early completion": { ...first, done: true },
  "an unrelated attachment": { ...last, id: "other" },
  "a different size": { ...last, size: 7 },
  "a different name": { ...last, name: "b" },
  "a repeated offset": { ...last, offset: 0 },
  "extra bytes": { ...last, data: btoa("bc") },
})) {
  test(`attachment downloads reject ${label}`, async () => {
    const progress: number[] = [];
    await expect(
      readOverWire(
        {
          attachmentId: "id",
          readAttachment: async ({ offset }) => ({
            id: "id",
            ...(offset === 0 && chunk.offset !== 0 ? first : chunk),
          }),
        },
        (portion) => {
          progress.push(portion);
        },
      ),
    ).rejects.toThrow();
    expect(progress.includes(1)).toBe(false);
  });
}

test("artifact downloads verify every acknowledged offset before accepting done", async () => {
  await expect(
    readOverWire({
      artifact: { artifactId: "id", version: 1 },
      readArtifact: async () => ({
        ...first,
        nextOffset: 2,
        done: true,
      }),
    }),
  ).rejects.toThrow();
});

test("a completely received empty file is valid", async () => {
  const result = await readOverWire({
    attachmentId: "id",
    readAttachment: async () => ({
      ...first,
      id: "id",
      data: "",
      done: true,
      size: 0,
    }),
  });
  expect(result.bytes.length).toBe(0);
});

test("cancelling a pending read rejects without waiting for a reply", async () => {
  const controller = new AbortController();
  const reading = readOverWire(
    {
      attachmentId: "id",
      readAttachment: async () => new Promise<never>(() => {}),
    },
    undefined,
    controller.signal,
  );
  controller.abort(new Error("dismissed"));
  await expect(reading).rejects.toThrow("dismissed");
});
