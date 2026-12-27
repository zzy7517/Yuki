import type { useHost } from "./host";
import type {
  ArtifactArgs,
  ArtifactReadChunkResult,
  AttachmentReadChunkArgs,
  AttachmentReadChunkResult,
} from "@yuki/client-contracts";

type Source =
  | {
      artifact: { artifactId: string; version?: number };
      readArtifact: (
        args: ArtifactArgs["readChunk"],
      ) => Promise<ArtifactReadChunkResult>;
    }
  | {
      attachmentId: string;
      readAttachment: (
        args: AttachmentReadChunkArgs,
      ) => Promise<AttachmentReadChunkResult>;
    };
type Progress = (fraction: number) => void;
type Chunk = AttachmentReadChunkResult | ArtifactReadChunkResult;
type FileInfo = Pick<Chunk, "contentType" | "name" | "size">;
interface Download {
  contentType: string;
  name: string;
  bytes: Uint8Array;
}

/** File saves and inline pictures use the same attachment identity and chunk operation. */
export function attachmentSource(
  host: Pick<ReturnType<typeof useHost>, "call">,
  attachmentId: string,
): Source {
  return {
    attachmentId,
    readAttachment: async (args) => {
      const chunk = await host.call("attachments", "readChunk", args);
      return chunk;
    },
  };
}

function join(chunks: readonly Uint8Array[], size: number): Uint8Array {
  const combined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

/** HTTP may report the encoded length. Use it for progress only. */
export async function readResponseBytes(
  response: Response,
  onProgress?: Progress,
): Promise<Uint8Array> {
  const total = Number(response.headers.get("content-length"));
  if (!Number.isFinite(total) || total <= 0 || !response.body?.getReader) {
    return new Uint8Array(await response.arrayBuffer());
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    onProgress?.(0);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return join(chunks, received);
      }
      chunks.push(value);
      received += value.byteLength;
      onProgress?.(Math.min(1, received / total));
    }
  } finally {
    reader.releaseLock();
  }
}

function aborted(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error(
    typeof reason === "string" && reason !== "" ? reason : "Aborted",
  );
  error.name = "AbortError";
  return error;
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted === true) {
    throw aborted(signal);
  }
}

async function nextChunk(
  source: Source,
  offset: number,
  signal?: AbortSignal,
): Promise<Chunk> {
  checkAbort(signal);
  const request =
    "artifact" in source
      ? source.readArtifact({ ...source.artifact, offset })
      : source.readAttachment({ attachmentId: source.attachmentId, offset });
  if (!signal) {
    return request;
  }
  // A pending call cannot be cancelled on the wire. Stop waiting immediately and
  // detach the listener even if the host never replies.
  const listener: { cancel?: () => void } = {};
  const interrupted = new Promise<never>((_resolve, reject) => {
    const cancel = (): void => {
      reject(aborted(signal));
    };
    listener.cancel = cancel;
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) {
      cancel();
    }
  });
  try {
    const chunk = await Promise.race([request, interrupted]);
    checkAbort(signal);
    return chunk;
  } finally {
    if (listener.cancel) {
      signal.removeEventListener("abort", listener.cancel);
    }
  }
}

/** Both operations use standard, padded Base64. Check the decoded length before advancing. */
function decodeChunk(
  part: Chunk,
  offset: number,
  attachmentId?: string,
): Uint8Array {
  if (
    part.offset !== offset ||
    !Number.isSafeInteger(part.size) ||
    part.size < 0
  ) {
    throw new Error("Unexpected download range");
  }
  if (
    attachmentId !== undefined &&
    (!("id" in part) || part.id !== attachmentId)
  ) {
    throw new Error("Attachment changed during download");
  }
  if (
    typeof part.data !== "string" ||
    typeof part.name !== "string" ||
    typeof part.contentType !== "string"
  ) {
    throw new TypeError("Invalid download chunk");
  }
  const binary = atob(part.data);
  if (btoa(binary) !== part.data) {
    throw new Error("Invalid download encoding");
  }
  if (binary.length === 0 && (!part.done || part.size > 0)) {
    throw new Error(`Unexpected empty chunk at offset ${offset}`);
  }
  const end = offset + binary.length;
  if (
    end > part.size ||
    part.done !== (end === part.size) ||
    (attachmentId === undefined &&
      (!("nextOffset" in part) || part.nextOffset !== end))
  ) {
    throw new Error("Download length does not match the advertised range");
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.codePointAt(index) ?? 0;
  }
  return bytes;
}

export async function readOverWire(
  source: Source,
  onProgress?: Progress,
  signal?: AbortSignal,
): Promise<Download> {
  // Allocate only for received bytes, never for a peer's claimed total size.
  const chunks: Uint8Array[] = [];
  let offset = 0;
  let file: FileInfo | null = null;
  for (;;) {
    const part = await nextChunk(source, offset, signal);
    if (
      file &&
      (part.size !== file.size ||
        part.name !== file.name ||
        part.contentType !== file.contentType)
    ) {
      throw new Error("File changed during download");
    }
    const bytes = decodeChunk(
      part,
      offset,
      "attachmentId" in source ? source.attachmentId : undefined,
    );
    file ??= {
      size: part.size,
      name: part.name,
      contentType: part.contentType,
    };
    chunks.push(bytes);
    offset += bytes.length;
    onProgress?.(file.size === 0 ? 1 : offset / file.size);
    checkAbort(signal);
    if (part.done) {
      return {
        name: file.name,
        contentType: file.contentType,
        bytes: join(chunks, offset),
      };
    }
  }
}
