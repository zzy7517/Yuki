import { crc32, createInflate } from "node:zlib";
import { rasterFrame } from "@yuki/native";
import {
  WORKSPACE_IMAGE_BYTES,
  type WorkspaceImage,
} from "@yuki/client-contracts";

/** Discard decompressed PNG bytes as they arrive, aborting on the first
 * chunk outside the frame's scanline budget. */
async function validScanlines(
  data: Buffer,
  min: number,
  max: number,
): Promise<boolean> {
  const inflater = createInflate();
  let total = 0;
  try {
    inflater.end(data);
    for await (const chunk of inflater) {
      if (!Buffer.isBuffer(chunk)) {
        return false;
      }
      total += chunk.length;
      if (total > max) {
        return false;
      }
    }
  } catch {
    return false;
  }
  return total >= min;
}

export async function workspaceImage(
  mime: WorkspaceImage["mime"],
  bytes: Buffer,
): Promise<WorkspaceImage | undefined> {
  const frame =
    bytes.length <= WORKSPACE_IMAGE_BYTES
      ? rasterFrame(bytes, mime, crc32)
      : undefined;
  if (frame) {
    const { width, height, scanlines } = frame;
    if (
      !scanlines ||
      (await validScanlines(scanlines.data, scanlines.min, scanlines.max))
    ) {
      return { mime, width, height, data: bytes.toString("base64") };
    }
  }
  return undefined;
}
