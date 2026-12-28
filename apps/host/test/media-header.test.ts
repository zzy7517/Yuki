import { expect, it } from "vitest";
import { validMediaHeader } from "../src/media-header";

it("recognizes only complete media signatures at their specified offsets", () => {
  const examples = [
    ["image/png", "89504e470d0a1a0a"],
    ["image/jpeg", "ffd8ff"],
    ["image/gif", "474946383761"],
    ["image/gif", "474946383961"],
    ["image/webp", "524946460000000057454250"],
    ["image/avif", "000000006674797061766966"],
    ["image/avif", "000000006674797061766973"],
    ["video/mp4", "0000000066747970"],
    ["audio/mp4", "0000000066747970"],
    ["video/webm", "1a45dfa3"],
    ["audio/wav", "524946460000000057415645"],
    ["audio/ogg", "4f676753"],
    ["audio/flac", "664c6143"],
    ["audio/mpeg", "494433"],
    ["audio/mpeg", "ffe0"],
    ["audio/aac", "fff9"],
    ["application/pdf", "255044462d"],
  ] as const;
  for (const [mime, hex] of examples) {
    const bytes = Buffer.from(hex, "hex");
    expect(validMediaHeader(bytes, mime)).toBe(true);
    expect(validMediaHeader(bytes.subarray(0, -1), mime)).toBe(false);
    expect(validMediaHeader(bytes, "text/plain")).toBe(false);
  }
  expect(validMediaHeader(Buffer.from("fff6", "hex"), "audio/aac")).toBe(false);
  expect(validMediaHeader(Buffer.from("ffdf", "hex"), "audio/mpeg")).toBe(
    false,
  );
  expect(validMediaHeader(Buffer.from("RIFF1234WAVE"), "image/webp")).toBe(
    false,
  );
});
