import { crc32, createInflate } from "node:zlib";
import {
  fitsWorkspaceImage,
  WORKSPACE_IMAGE_BYTES,
  type WorkspaceImage,
} from "@yuki/client-contracts";

type Size = Pick<WorkspaceImage, "width" | "height">;

const JPEG_START = 65_496;
const JPEG_END = 65_497;
const JPEG_MARKER = 255;
const JPEG_SCAN = 218;
const VP8L_SIGNATURE = 47;
const VP8_FRAME_CODE = 10_289_450;
const VP8_SIZE_MASK = 2 ** 14 - 1;
const GIF_TRAILER = 59;
// Check the container and bound the actual frame before handing compressed pixels
// to the client's image decoder. Animated containers have no single-frame budget.
async function png(b: Buffer): Promise<Size | undefined> {
  if (b.length < 45 || b.toString("hex", 0, 8) !== "89504e470d0a1a0a") {
    return;
  }
  const width = b.readUInt32BE(16),
    height = b.readUInt32BE(20);
  if (!fitsWorkspaceImage(width, height)) {
    return;
  }
  const depth = b.readUInt8(24),
    color = b.readUInt8(25);
  const channels = [1, 0, 3, 1, 2, 0, 4][color];
  if (
    channels === undefined ||
    channels === 0 ||
    ![1, 2, 4, 8, 16].includes(depth) ||
    (depth < 8 && color !== 0 && color !== 3) ||
    (depth === 16 && color === 3) ||
    (b[26] !== undefined && Boolean(b[26])) ||
    (b[27] !== undefined && Boolean(b[27])) ||
    b.readUInt8(28) > 1
  ) {
    return;
  }
  const pixels = Buffer.allocUnsafe(b.length);
  let used = 0;
  for (let i = 8; i + 12 <= b.length; ) {
    const length = b.readUInt32BE(i);
    const end = i + 8 + length;
    if (
      end + 4 > b.length ||
      crc32(b.subarray(i + 4, end)) !== b.readUInt32BE(end)
    ) {
      return;
    }
    const type = b.toString("latin1", i + 4, i + 8);
    if (i === 8 && (type !== "IHDR" || length !== 13)) {
      return;
    }
    if ((i !== 8 && type === "IHDR") || type === "acTL") {
      return;
    }
    if (type === "IDAT") {
      used += b.copy(pixels, used, i + 8, end);
    }
    if (type === "IEND") {
      if (!used || length || end + 4 !== b.length) {
        return;
      }
      // Some renderers quietly leave an empty rectangle for a broken IDAT.
      // Stream and discard scanlines, stopping at the declared pixel budget.
      const row = Math.ceil((width * channels * depth) / 8) + 1;
      if (
        !(await validScanlines(
          pixels.subarray(0, used),
          row,
          height,
          b[28] === 1,
        ))
      ) {
        return;
      }
      return { width, height };
    }
    i = end + 4;
  }
  return undefined;
}

async function validScanlines(
  data: Buffer,
  row: number,
  height: number,
  interlaced: boolean,
): Promise<boolean> {
  const maxBytes = (row + (interlaced ? 12 : 0)) * height;
  const inflater = createInflate();
  let total = 0;
  try {
    inflater.end(data);
    for await (const chunk of inflater) {
      if (!Buffer.isBuffer(chunk)) {
        return false;
      }
      total += chunk.length;
      if (total > maxBytes) {
        return false;
      }
    }
  } catch {
    return false;
  }
  return total > 0 && (interlaced || total === row * height);
}

function jpeg(b: Buffer): Size | undefined {
  if (
    b.length < 4 ||
    b.readUInt16BE() !== JPEG_START ||
    b.readUInt16BE(b.length - 2) !== JPEG_END
  ) {
    return;
  }
  let size: Size | undefined;
  for (let i = 2; i + 4 <= b.length; ) {
    if (b[i++] !== JPEG_MARKER) {
      return;
    }
    while (b[i] === JPEG_MARKER) {
      i++;
    }
    if (i + 3 > b.length) {
      return;
    }
    const marker = b[i++];
    const length = b.readUInt16BE(i);
    if (length < 2 || i + length > b.length - 2) {
      return;
    }
    if (marker === JPEG_SCAN) {
      return length >= 8 && i + length < b.length - 2 ? size : undefined;
    }
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (size || length < 11) {
        return;
      }
      size = { width: b.readUInt16BE(i + 5), height: b.readUInt16BE(i + 3) };
    }
    i += length;
  }
  return undefined;
}

function webp(b: Buffer): Size | undefined {
  if (
    b.length < 30 ||
    b.toString("latin1", 0, 4) !== "RIFF" ||
    b.readUInt32LE(4) !== b.length - 8 ||
    b.toString("latin1", 8, 12) !== "WEBP"
  ) {
    return;
  }
  let size: Size | undefined;
  for (let i = 12; i < b.length; ) {
    if (i + 8 > b.length) {
      return;
    }
    const type = b.toString("latin1", i, i + 4);
    const length = b.readUInt32LE(i + 4);
    i += 8;
    if (
      i + length + (length % 2) > b.length ||
      type === "ANIM" ||
      type === "ANMF"
    ) {
      return;
    }
    if (type === "VP8X") {
      if (
        i !== 20 ||
        length !== 10 ||
        b.readUInt8(i) & 2 ||
        !fitsWorkspaceImage(
          1 + b.readUIntLE(i + 4, 3),
          1 + b.readUIntLE(i + 7, 3),
        )
      ) {
        return;
      }
    }
    if (type === "VP8 ") {
      if (size || length <= 10 || b.readUIntBE(i + 3, 3) !== VP8_FRAME_CODE) {
        return;
      }
      size = {
        width: b.readUInt16LE(i + 6) & VP8_SIZE_MASK,
        height: b.readUInt16LE(i + 8) & VP8_SIZE_MASK,
      };
    }
    if (type === "VP8L") {
      if (size || length <= 5 || b[i] !== VP8L_SIGNATURE) {
        return;
      }
      const bits = b.readUInt32LE(i + 1);
      size = {
        width: (bits & VP8_SIZE_MASK) + 1,
        height: ((bits >>> 14) & VP8_SIZE_MASK) + 1,
      };
    }
    i += length + (length % 2);
  }
  return size;
}

const palette = (flags: number): number =>
  (flags & 128) !== 0 ? 6 << (flags & 7) : 0;

function gif(b: Buffer): Size | undefined {
  if (b.length < 14 || !/^GIF8[79]a$/u.test(b.toString("latin1", 0, 6))) {
    return;
  }
  const width = b.readUInt16LE(6),
    height = b.readUInt16LE(8);
  let frame = false;
  let i = 13 + palette(b.readUInt8(10));
  while (i < b.length) {
    const block = b[i++];
    if (block === GIF_TRAILER) {
      return frame && i === b.length ? { width, height } : undefined;
    }
    if (block === 0x21) {
      i++;
    } // Extension label
    else if (block === 0x2c) {
      if (
        frame ||
        i + 10 > b.length ||
        b.readUInt16LE(i) + b.readUInt16LE(i + 4) > width ||
        b.readUInt16LE(i + 2) + b.readUInt16LE(i + 6) > height
      ) {
        return;
      }
      frame = true;
      i += 10 + palette(b.readUInt8(i + 8)); // descriptor, local palette, LZW code size
      if (b[i] === undefined || b[i] === 0) {
        return;
      }
    } else {
      return;
    }
    while (i < b.length && b[i] !== undefined && b[i] !== 0) {
      i += 1 + b.readUInt8(i);
    }
    i++;
  }
  return undefined;
}

const dimensions = {
  "image/png": png,
  "image/jpeg": jpeg,
  "image/webp": webp,
  "image/gif": gif,
};

export async function workspaceImage(
  mime: WorkspaceImage["mime"],
  bytes: Buffer,
): Promise<WorkspaceImage | undefined> {
  if (bytes.length > WORKSPACE_IMAGE_BYTES) {
    return;
  }
  const size = await dimensions[mime](bytes);
  if (!size || !fitsWorkspaceImage(size.width, size.height)) {
    return;
  }
  return { mime, ...size, data: bytes.toString("base64") };
}
