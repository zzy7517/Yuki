import type { DictationRuntime } from "./contracts";
import {
  type DictationInput,
  type DictationReply,
  base64EncodedLength,
  MAX_DICTATION_BYTES,
} from "@yuki/client-contracts";

/** A single mono PCM16 WAV, bounded before base64 transport across SSH. */
export function validRecording(data: string): boolean {
  if (!data || data.length > base64EncodedLength(MAX_DICTATION_BYTES)) {
    return false;
  }
  const wav = Buffer.from(data, "base64");
  return (
    wav.length >= 46 &&
    wav.length <= MAX_DICTATION_BYTES &&
    wav.toString("base64") === data &&
    wav.toString("ascii", 0, 4) === "RIFF" &&
    wav.readUInt32LE(4) === wav.length - 8 &&
    wav.toString("ascii", 8, 16) === "WAVEfmt " &&
    wav.readUInt32LE(16) === 16 &&
    wav.readUInt16LE(20) === 1 &&
    wav.readUInt16LE(22) === 1 &&
    wav.readUInt32LE(24) === 16_000 &&
    wav.readUInt32LE(28) === 32_000 &&
    wav.readUInt16LE(32) === 2 &&
    wav.readUInt16LE(34) === 16 &&
    wav.toString("ascii", 36, 40) === "data" &&
    wav.readUInt32LE(40) === wav.length - 44 &&
    wav.length % 2 === 0
  );
}

export async function dictate(
  runtime: DictationRuntime,
  cwd: string,
  input: DictationInput,
): Promise<DictationReply> {
  const speech = runtime.dictation;
  if (!speech) {
    return { kind: "unsupported", reason: "Dictation unavailable" };
  }
  const found = await runtime.installation?.();
  if (found?.kind !== "available") {
    return { kind: "unsupported", reason: "Runtime unavailable" };
  }
  if (input.kind === "sources") {
    return speech.sources(found, { cwd });
  }
  if (!validRecording(input.data)) {
    return { kind: "unavailable", code: "invalid_audio" };
  }
  return speech.transcribe(found, {
    cwd,
    source: { id: input.id, location: input.location },
    wav: Buffer.from(input.data, "base64"),
  });
}
