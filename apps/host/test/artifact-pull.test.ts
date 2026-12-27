import { MAX_BINARY_ARTIFACT_BYTES } from "@yuki/client-contracts";
import type { ArtifactPullChunkReply } from "@yuki/remote-protocol";
import type { WorkspaceReply } from "@yuki/reposcan/workspace-file";
import { expect, it, vi } from "vitest";
import { pullArtifactFromMachine } from "../src/artifacts/workspace-io";

function chunk(offset: number, text: string, size = 4): ArtifactPullChunkReply {
  const bytes = Buffer.from(text);
  const nextOffset = offset + bytes.length;
  return {
    offset,
    nextOffset,
    size,
    done: nextOffset === size,
    dataBase64: bytes.toString("base64"),
    stat: { dev: "1", ino: "2", size, ctimeNs: "3" },
  };
}

function source(...replies: ArtifactPullChunkReply[]) {
  return {
    artifactPullChunk: vi
      .fn<() => Promise<ArtifactPullChunkReply | undefined>>()
      .mockImplementation(async () => replies.shift()),
  };
}

it("pulls contiguous bytes against the original file identity", async () => {
  const first = chunk(0, "ab");
  const machine = source(first, chunk(2, "cd"));
  await expect(
    pullArtifactFromMachine(machine, "/repo", "result.txt"),
  ).resolves.toEqual(Buffer.from("abcd"));
  expect(machine.artifactPullChunk).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ offset: 2, expectedStat: first.stat }),
    expect.any(Number),
  );
});

it("accepts an empty file and rejects an oversized file before requesting more", async () => {
  const empty = source(chunk(0, "", 0));
  await expect(
    pullArtifactFromMachine(empty, "/repo", "empty.txt"),
  ).resolves.toEqual(Buffer.alloc(0));
  const machine = source(chunk(0, "a", MAX_BINARY_ARTIFACT_BYTES + 1));
  await expect(
    pullArtifactFromMachine(machine, "/repo", "large.txt"),
  ).rejects.toMatchObject({ problem: { code: "too_large" } });
  expect(machine.artifactPullChunk).toHaveBeenCalledTimes(1);
});

const last = chunk(2, "cd");
it.each([
  { problem: "early EOF", replies: [{ ...chunk(0, "ab"), done: true }] },
  {
    problem: "skipped bytes",
    replies: [{ ...chunk(0, "ab"), nextOffset: 3 }, chunk(3, "d")],
  },
  { problem: "overlap", replies: [chunk(0, "ab"), chunk(1, "bcd")] },
  { problem: "no progress", replies: [chunk(0, ""), chunk(0, "abcd")] },
  {
    problem: "replaced file",
    replies: [chunk(0, "ab"), { ...last, stat: { ...last.stat, ino: "4" } }],
  },
  { problem: "size change", replies: [chunk(0, "ab"), chunk(2, "c", 3)] },
  {
    problem: "bad encoding",
    replies: [{ ...chunk(0, "abcd"), dataBase64: "%%%%" }],
  },
])("rejects $problem in a remote artifact", async ({ replies }) => {
  await expect(
    pullArtifactFromMachine(source(...replies), "/repo", "result.txt"),
  ).rejects.toMatchObject({ problem: { code: "file_changed" } });
});

it("uses a complete image preview only when the first chunk is unsupported", async () => {
  const data =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const path = "result.png";
  const preview = (truncated: boolean): WorkspaceReply => ({
    file: {
      path,
      kind: "binary",
      truncated,
      lines: [],
      image: { mime: "image/png", width: 1, height: 1, data },
    },
  });
  const workspace = vi
    .fn<() => Promise<WorkspaceReply>>()
    .mockResolvedValue(preview(false));
  const pull = async (...replies: ArtifactPullChunkReply[]) =>
    pullArtifactFromMachine(
      { ...source(...replies), workspace },
      "/repo",
      path,
      { kind: "image" },
    );
  await expect(pull()).resolves.toEqual(Buffer.from(data, "base64"));
  await expect(pull(chunk(0, "ab"))).rejects.toMatchObject({
    problem: { code: "unsupported" },
  });
  expect(workspace).toHaveBeenCalledTimes(1);
  workspace.mockResolvedValue(preview(true));
  await expect(pull()).rejects.toMatchObject({
    problem: { code: "unsupported" },
  });
});
