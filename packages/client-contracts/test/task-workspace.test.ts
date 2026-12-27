import { expect, it } from "vitest";
import {
  base64EncodedLength,
  MAX_DICTATION_BYTES,
  REMOTE_MAX_FRAME_BYTES,
} from "../src/runtime-inventory";
import {
  fitsWorkspaceImage,
  formatComparisonSnapshot,
  parseComparisonSnapshot,
  workspaceImageMime,
  workspaceMatches,
  workspaceImageSource,
  WORKSPACE_IMAGE_BYTES,
  type ComparisonSnapshotParts,
  type WorkspaceImage,
} from "../src/index";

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
  ] as const) {
    expect(fitsWorkspaceImage(x, y)).toBe(false);
  }
});

it("does not treat mismatched, oversized or URL payloads as images", () => {
  const image: WorkspaceImage = {
    mime: "image/png",
    width: 2,
    height: 1,
    data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGP8z8DAwMAAAAYIAQHLR3Z1AAAAAElFTkSuQmCC",
  };
  expect(workspaceImageSource("a.png", image)).toBe(
    `data:image/png;base64,${image.data}`,
  );
  expect(workspaceImageSource("a.jpg", image)).toBeUndefined();
  for (const data of [
    "file:///tmp/a",
    "data:image/svg+xml;base64,AAAA",
    "A".repeat(base64EncodedLength(WORKSPACE_IMAGE_BYTES) + 4),
  ]) {
    expect(workspaceImageSource("a.png", { ...image, data })).toBeUndefined();
  }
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

it("round-trips workspace comparison snapshots and rejects malformed tokens (缝隙2)", () => {
  const sha1Parts: ComparisonSnapshotParts = {
    target: "origin/feature/v2",
    oid: "a".repeat(40),
    base: "0123456789abcdef0123456789abcdef01234567",
    head: "FEDCBA9876543210fedcba9876543210fedcba98",
  };
  const encoded = formatComparisonSnapshot(sha1Parts);
  expect(encoded).toBe(
    `origin/feature/v2:${sha1Parts.oid}:${sha1Parts.base}:${sha1Parts.head}`,
  );
  expect(parseComparisonSnapshot(encoded)).toEqual(sha1Parts);

  // Supports abbreviated OIDs (>= 7 hex chars) and SHA-256 64-hex OIDs.
  const sha256Parts: ComparisonSnapshotParts = {
    target: "upstream/release-1.0",
    oid: "b".repeat(64),
    base: "c".repeat(64),
    head: "d".repeat(64),
  };
  expect(
    parseComparisonSnapshot(formatComparisonSnapshot(sha256Parts)),
  ).toEqual(sha256Parts);

  const shortParts: ComparisonSnapshotParts = {
    target: "origin/main",
    oid: "5b3f1d0",
    base: "1234abc",
    head: "9f8e7d6",
  };
  expect(parseComparisonSnapshot(formatComparisonSnapshot(shortParts))).toEqual(
    shortParts,
  );

  for (const invalid of [
    undefined,
    null,
    "",
    "origin/main:1234567:89abcde",
    "origin/main:extra:1234567:89abcde:fedcba9",
    ":1234567:89abcde:fedcba9",
    "origin/main::89abcde:fedcba9",
    "origin/main:123456:89abcde:fedcba9",
    "origin/main:123456g:89abcde:fedcba9",
    `origin/main:${"a".repeat(65)}:89abcde:fedcba9`,
    "origin main:1234567:89abcde:fedcba9",
    "origin\nmain:1234567:89abcde:fedcba9",
  ]) {
    expect(parseComparisonSnapshot(invalid)).toBeNull();
  }
});

it("finds common declaration forms without jumping to imports, comments or longer identifiers", () => {
  const lines = [
    "import type Builder from './types';",
    "import { type Builder } from './types';",
    "// class Builder",
    "class BuilderFactory {}",
    "export type Builder = () => void;",
    "pub fn Builder() {}",
    "func (ctx *Context) Builder() {}",
    "async def Builder(value):",
    "  public void Builder() {",
    "const Builder = () => {};",
  ];
  expect(
    workspaceMatches("source", lines, {
      query: "Builder",
      mode: "definition",
    }).map((hit) => hit.line),
  ).toEqual([5, 6, 7, 8, 9, 10]);
  expect(
    workspaceMatches("source", ["run(a.b)", "run(axb)"], {
      query: "a.b",
      mode: "text",
    }),
  ).toEqual([{ path: "source", line: 1, column: 4, text: "run(a.b)" }]);
});
