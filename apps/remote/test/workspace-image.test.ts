import { crc32 } from "node:zlib";
import { expect, it } from "vitest";
import { WORKSPACE_IMAGE_BYTES } from "@yuki/client-contracts";
import { workspaceImage } from "@yuki/reposcan/workspace-image";

// Two red pixels, encoded in each static format.
const examples = [
  [
    "image/png",
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGP8z8DAwMAAAAYIAQHLR3Z1AAAAAElFTkSuQmCC",
  ],
  [
    "image/jpeg",
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCLAGVxf//Z",
  ],
  ["image/gif", "R0lGODdhAgABAIEAAP8AAAAAAAAAAAAAACwAAAAAAgABAAAIBQABAAgIADs="],
  [
    "image/webp",
    "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAEAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=",
  ],
  ["image/webp", "UklGRhwAAABXRUJQVlA4TA8AAAAvAQAAAAcQ/Y/+ByKi/wEA"],
] as const;

it("checks the container before returning a complete bounded frame", async () => {
  for (const [mime, data] of examples) {
    const bytes = Buffer.from(data, "base64");
    expect(await workspaceImage(mime, bytes)).toEqual({
      mime,
      width: 2,
      height: 1,
      data,
    });
    expect(
      await workspaceImage(mime, bytes.subarray(0, bytes.length - 2)),
    ).toBeUndefined();
    expect(
      await workspaceImage(mime, Buffer.from("<svg onload='alert(1)'/>")),
    ).toBeUndefined();
    expect(
      await workspaceImage(
        mime === "image/png" ? "image/jpeg" : "image/png",
        bytes,
      ),
    ).toBeUndefined();
  }
});

function chunk(type: string, payload: Buffer) {
  const out = Buffer.alloc(payload.length + 12);
  out.writeUInt32BE(payload.length);
  out.write(type, 4);
  payload.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

it("checks PNG integrity, pixel count and the complete file size, not just a prefix", async () => {
  const png = Buffer.from(examples[0][1], "base64");
  const damaged = Buffer.from(png);
  damaged[42] = 0;
  expect(await workspaceImage("image/png", damaged)).toBeUndefined();
  const badStream = Buffer.concat([
    png.subarray(0, 33),
    chunk("IDAT", Buffer.alloc(15)),
    png.subarray(-12),
  ]);
  expect(await workspaceImage("image/png", badStream)).toBeUndefined();
  const header = Buffer.from(png.subarray(16, 29));
  header.writeUInt32BE(8192);
  header.writeUInt32BE(8192, 4);
  const large = Buffer.concat([
    png.subarray(0, 8),
    chunk("IHDR", header),
    png.subarray(33),
  ]);
  expect(await workspaceImage("image/png", large)).toBeUndefined();
  const insert = (extra: Buffer) =>
    Buffer.concat([png.subarray(0, 33), extra, png.subarray(33)]);
  expect(
    await workspaceImage("image/png", insert(chunk("acTL", Buffer.alloc(8)))),
  ).toBeUndefined();
  for (const excess of [0, 1]) {
    const bytes = insert(
      chunk(
        "prVw",
        Buffer.alloc(WORKSPACE_IMAGE_BYTES - png.length - 12 + excess),
      ),
    );
    expect((await workspaceImage("image/png", bytes))?.data.length).toBe(
      excess ? undefined : Math.ceil(bytes.length / 3) * 4,
    );
  }
});
