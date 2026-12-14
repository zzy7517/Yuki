import { expect, test } from "nsh/test";
import {
  avatarOf,
  charSeed,
  imageSeed,
  patternCount,
  patternSeed,
  patternSvg,
  pictureDataUrl,
  runtimeSeed,
} from "../src/components/avatar-custom";

// An agent's avatar as one string: a character, a pattern's number, a picture as a data URL, or
// the runtime's mark. Anything else — empty, or a seed from when faces were drawn at random —
// is the default, and what is not known falls back, never to the raw string.

test("a seed with no marker is the default: the faces once drawn at random are gone", () => {
  for (const seed of [
    "a1b2c3d4-0000-4000-8000-000000000000",
    "a1",
    "",
    null,
    undefined,
    "char:",
    "char:   ",
  ])
    expect(avatarOf(seed)).toEqual({ kind: "default" });
});

test("runtime: is the mark of whatever runtime the agent has now", () => {
  expect(avatarOf(runtimeSeed)).toEqual({ kind: "runtime" });
});

test("a character is kept whole, trimmed, and cut to what a tile holds", () => {
  expect(avatarOf(charSeed(" 🦊 "))).toEqual({ kind: "char", text: "🦊" });
  // An emoji with its modifiers is several code points: kept, up to the most a tile holds.
  expect(avatarOf(charSeed("👨‍💻"))).toEqual({ kind: "char", text: "👨‍💻" });
  expect(avatarOf(charSeed("abcde"))).toEqual({ kind: "char", text: "abcd" });
});

test("a pattern is one of the built-in numbers; any other draws the initial", () => {
  for (let number = 1; number <= patternCount; number++)
    expect(avatarOf(patternSeed(number))).toEqual({ kind: "pattern", number });
  for (const seed of [
    "pattern:0",
    `pattern:${patternCount + 1}`,
    "pattern:abc",
    "pattern:2.5",
    "pattern:-1",
  ])
    expect(avatarOf(seed)).toEqual({ kind: "initial" });
});

test("a picture is a data URL only; an address is not a picture here", () => {
  const url = "data:image/jpeg;base64,/9j/4AAQ";
  expect(avatarOf(imageSeed(url))).toEqual({ kind: "image", src: url });
  for (const seed of [
    "image:https://example.invalid/a.png",
    "image:/home/dev/a.png",
    "image:data:text/plain;base64,AA",
    "image:",
  ])
    expect(avatarOf(seed)).toEqual({ kind: "default" });
});

test("each pattern is a picture in the fill with its own shape", () => {
  for (let number = 1; number <= patternCount; number++) {
    const svg = patternSvg(number, "#5B6EAE", "#FFFFFF");
    expect(svg).toContain('fill="#5B6EAE"');
    expect(svg).toContain("#FFFFFF");
  }
  expect(patternSvg(1, "#000000", "#ffffff")).not.toBe(
    patternSvg(2, "#000000", "#ffffff"),
  );
  // A number that is not built in draws the first.
  expect(patternSvg(99, "#000000", "#ffffff")).toBe(
    patternSvg(1, "#000000", "#ffffff"),
  );
});

test("a picture's bytes become a data URL", async () => {
  const file = new File([new Uint8Array([0, 1, 2, 250, 251])], "a.png", {
    type: "image/png",
  });
  expect(await pictureDataUrl(file)).toBe("data:image/png;base64,AAEC+vs=");
  // A file that does not say what it is reads as a JPEG, as the picker gives one.
  const plain = new File([new Uint8Array([0, 1, 2])], "a", { type: "" });
  expect(await pictureDataUrl(plain)).toBe("data:image/jpeg;base64,AAEC");
});
