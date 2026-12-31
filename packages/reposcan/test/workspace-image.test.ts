import { crc32, deflateSync } from "node:zlib";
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
    expect(await workspaceImage(mime, bytes.subarray(0, -2))).toBeUndefined();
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

function chunk(type: string, payload: Buffer): Buffer {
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
  const insert = (extra: Buffer): Buffer =>
    Buffer.concat([png.subarray(0, 33), extra, png.subarray(33)]);
  const animatedChunk = chunk("acTL", Buffer.alloc(8));
  expect(
    await workspaceImage("image/png", insert(animatedChunk)),
  ).toBeUndefined();
  for (const excess of [0, 1]) {
    const bytes = insert(
      chunk(
        "prVw",
        Buffer.alloc(WORKSPACE_IMAGE_BYTES - png.length - 12 + excess),
      ),
    );
    const frame = await workspaceImage("image/png", bytes);
    expect(frame?.data.length).toBe(
      excess === 0 ? Math.ceil(bytes.length / 3) * 4 : undefined,
    );
  }
});

it("rejects every truncated prefix and oversized unsigned chunk lengths", async () => {
  for (const [mime, data] of examples) {
    const bytes = Buffer.from(data, "base64");
    for (let length = 0; length < bytes.length; length += 1) {
      expect(
        await workspaceImage(mime, bytes.subarray(0, length)),
      ).toBeUndefined();
    }
    if (mime === "image/webp" || mime === "image/png") {
      bytes.fill(
        255,
        mime === "image/png" ? 33 : 16,
        mime === "image/png" ? 37 : 20,
      );
      expect(await workspaceImage(mime, bytes)).toBeUndefined();
    }
  }
});

it("assembles split IDAT, limits inflation and keeps concurrent reads independent", async () => {
  const png = Buffer.from(examples[0][1], "base64");
  const make = (n: number, interlaced: boolean): Buffer => {
    const header = Buffer.from(png.subarray(16, 29));
    header[12] = Number(interlaced);
    const body = deflateSync(Buffer.alloc(n));
    return Buffer.concat([
      png.subarray(0, 8),
      chunk("IHDR", header),
      chunk("IDAT", body.subarray(0, 2)),
      chunk("IDAT", body.subarray(2)),
      png.subarray(-12),
    ]);
  };
  const inputs = [
    make(7, false),
    make(6, false),
    make(8, false),
    make(19, true),
    make(20, true),
    make(65_536, false),
  ];
  const data = inputs.map((bytes) => bytes.toString("base64"));
  const frames = await Promise.all(
    inputs.map(async (bytes) => workspaceImage("image/png", bytes)),
  );
  expect(frames.map((frame) => frame?.data)).toEqual([
    data[0],
    undefined,
    undefined,
    data[3],
    undefined,
    undefined,
  ]);
});

it("enforces both the edge and pixel limits on the JPEG frame", async () => {
  const bytes = Buffer.from(examples[1][1], "base64");
  const start = bytes.indexOf(Buffer.from([255, 192]));
  expect(start).toBeGreaterThan(0);
  bytes.writeUInt16BE(8192, start + 7);
  bytes.writeUInt16BE(2048, start + 5);
  expect(await workspaceImage("image/jpeg", bytes)).toMatchObject({
    width: 8192,
    height: 2048,
  });
  bytes.writeUInt16BE(2049, start + 5);
  expect(await workspaceImage("image/jpeg", bytes)).toBeUndefined();
  bytes.writeUInt16BE(1, start + 5);
  bytes.writeUInt16BE(8193, start + 7);
  expect(await workspaceImage("image/jpeg", bytes)).toBeUndefined();
});

it("checks IEND itself and rejects multi-frame GIF and animated WebP", async () => {
  const png = Buffer.from(examples[0][1], "base64");
  png.subarray(-4).fill(0);
  expect(await workspaceImage("image/png", png)).toBeUndefined();
  const gif = Buffer.from(examples[2][1], "base64");
  const twice = Buffer.concat([gif.subarray(0, -1), gif.subarray(25)]);
  expect(await workspaceImage("image/gif", twice)).toBeUndefined();
  const webp = Buffer.from(examples[3][1], "base64");
  const extension = Buffer.alloc(18);
  extension.write("VP8X");
  extension.writeUInt32LE(10, 4);
  extension[12] = 1;
  const extended = Buffer.concat([
    webp.subarray(0, 12),
    extension,
    webp.subarray(12),
  ]);
  extended.writeUInt32LE(extended.length - 8, 4);
  expect(await workspaceImage("image/webp", extended)).toMatchObject({
    width: 2,
    height: 1,
  });
  extended[20] = 2;
  expect(await workspaceImage("image/webp", extended)).toBeUndefined();
});

it("checks distant PNG checksums and joins one-byte IDATs across empty chunks", async () => {
  const png = Buffer.from(examples[0][1], "base64");
  const extra = chunk("prVw", Buffer.alloc(128 * 1024));
  const chunks = [...png.subarray(41, -16)].map((byte) =>
    chunk("IDAT", Buffer.from([byte])),
  );
  const bytes = Buffer.concat([
    png.subarray(0, 33),
    extra,
    chunk("IDAT", Buffer.alloc(0)),
    ...chunks,
    png.subarray(-12),
  ]);
  expect(await workspaceImage("image/png", bytes)).toMatchObject({
    data: bytes.toString("base64"),
    width: 2,
    height: 1,
  });
  bytes[33 + extra.length - 5] = 1;
  expect(await workspaceImage("image/png", bytes)).toBeUndefined();
});
