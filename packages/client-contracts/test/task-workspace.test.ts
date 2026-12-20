import { expect, it } from "vitest";
import {
  base64EncodedLength,
  MAX_DICTATION_BYTES,
  REMOTE_MAX_FRAME_BYTES,
} from "../src/runtime-inventory";
import {
  fitsWorkspaceImage,
  workspaceImageMime,
  workspaceImageSource,
  WORKSPACE_IMAGE_BYTES,
  type WorkspaceImage,
} from "../src/task-workspace";

it("limits workspace previews to static raster types and bounded dimensions", () => {
  expect(
    ["a.PNG", "a.jpg", "a.jpeg", "a.WeBP", "a.gif", "a.svg", "a.png.html"].map(
      workspaceImageMime,
    ),
  ).toEqual([
    "image/png",
    "image/jpeg",
    "image/jpeg",
    "image/webp",
    "image/gif",
    undefined,
    undefined,
  ]);
  expect(fitsWorkspaceImage(8192, 2048)).toBe(true);
  for (const [x, y] of [
    [8193, 1],
    [0, 1],
    [1, -1],
    [4096, 4097],
    [1.5, 5],
  ] as const)
    expect(fitsWorkspaceImage(x, y)).toBe(false);
});

it("does not treat mismatched, oversized or URL payloads as images", () => {
  const image: WorkspaceImage = {
    mime: "image/png",
    width: 2,
    height: 1,
    data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGP8z8DAwMAAAAYIAQHLR3Z1AAAAAElFTkSuQmCC",
  };
  expect(workspaceImageSource("a.png", image)).toBe(
    "data:image/png;base64," + image.data,
  );
  expect(workspaceImageSource("a.jpg", image)).toBeUndefined();
  for (const data of [
    "file:///tmp/a",
    "data:image/svg+xml;base64,AAAA",
    "A".repeat(base64EncodedLength(WORKSPACE_IMAGE_BYTES) + 4),
  ])
    expect(workspaceImageSource("a.png", { ...image, data })).toBeUndefined();
});

it("keeps base64-encoded workspace images and dictation audio safely inside the 4 MiB remote frame", () => {
  const envelopeAllowance = 64 * 1024;
  expect(
    base64EncodedLength(WORKSPACE_IMAGE_BYTES) + envelopeAllowance,
  ).toBeLessThan(REMOTE_MAX_FRAME_BYTES);
  expect(
    base64EncodedLength(MAX_DICTATION_BYTES) + envelopeAllowance,
  ).toBeLessThan(REMOTE_MAX_FRAME_BYTES);
});
