/**
 * An agent's avatar as a string, so the host keeps it as it kept a face's seed (`avatarSeed`) and
 * nothing else changes: a character, one of a few built-in patterns by number, a picture of the
 * user's own as a data URL, or `runtime:` for the mark of whatever runtime the agent has now. No
 * address of a remote picture: what the avatar is, is in the string. A string that is not one of
 * these — empty, or a seed from when faces were drawn at random — is the agent's default: the
 * mark of its runtime, or its initial when the runtime has none. A pattern number that is not
 * built in draws the agent's initial, never the raw string.
 */
export type Avatar =
  | { kind: "char"; text: string }
  | { kind: "pattern"; number: number }
  /** A pattern number that is not built in: the agent's initial, never the raw string. */
  | { kind: "initial" }
  | { kind: "image"; src: string }
  /** The mark of the agent's runtime, drawn from the runtime it has now. */
  | { kind: "runtime" }
  /** Not chosen — empty, or a seed left by the faces once drawn at random: the default. */
  | { kind: "default" };

/** How many built-in patterns there are; a tile for each in the editor. */
export const patternCount = 8;

/** The most a character avatar holds, in code points: an emoji with its modifiers, or two letters. */
export const charMax = 4;

/** `avatarSeed` for an agent that wears its runtime's mark, whichever runtime that is now. */
export const runtimeSeed = "runtime:";

/** What `avatarSeed` says, or that it says nothing (the default). */
export function avatarOf(seed: string | null | undefined): Avatar {
  const value = seed ?? "";
  if (value === runtimeSeed) return { kind: "runtime" };
  if (value.startsWith("char:")) {
    const text = [...value.slice(5).trim()].slice(0, charMax).join("");
    return text ? { kind: "char", text } : { kind: "default" };
  }
  if (value.startsWith("pattern:")) {
    const number = Number(value.slice(8));
    return Number.isInteger(number) && number >= 1 && number <= patternCount
      ? { kind: "pattern", number }
      : { kind: "initial" };
  }
  if (value.startsWith("image:data:image/"))
    return { kind: "image", src: value.slice(6) };
  return { kind: "default" };
}

/** The strings the editor saves for a character, a pattern and a picture. */
export const charSeed = (text: string) => `char:${text.trim()}`;
export const patternSeed = (number: number) => `pattern:${number}`;
export const imageSeed = (dataUrl: string) => `image:${dataUrl}`;

/**
 * The built-in patterns, each a picture of 100 by 100 drawn in `ink` on the identity fill: a
 * dot, a ring, two dots, three dots, a cross, a bar, a diamond, and a moon. Simple shapes, so
 * they read at 16 points.
 */
export function patternSvg(number: number, fill: string, ink: string): string {
  const shapes: Record<number, string> = {
    1: `<circle cx="50" cy="50" r="22" fill="${ink}"/>`,
    2: `<circle cx="50" cy="50" r="24" fill="none" stroke="${ink}" stroke-width="12"/>`,
    3: `<circle cx="34" cy="66" r="15" fill="${ink}"/><circle cx="66" cy="34" r="15" fill="${ink}"/>`,
    4: `<circle cx="50" cy="30" r="13" fill="${ink}"/><circle cx="30" cy="66" r="13" fill="${ink}"/><circle cx="70" cy="66" r="13" fill="${ink}"/>`,
    5: `<path d="M42 16h16v26h26v16H58v26H42V58H16V42h26z" fill="${ink}"/>`,
    6: `<rect x="14" y="42" width="72" height="16" rx="8" transform="rotate(-45 50 50)" fill="${ink}"/>`,
    7: `<rect x="26" y="26" width="48" height="48" transform="rotate(45 50 50)" fill="${ink}"/>`,
    8: `<path d="M50 14a36 36 0 1 0 0 72 28 28 0 1 1 0-72z" fill="${ink}"/>`,
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="${fill}"/>${shapes[number] ?? shapes[1]}</svg>`;
}

/** The bytes of a small picture as a data URL, for `imageSeed`. */
export async function pictureDataUrl(
  file: File,
  type = file.type || "image/jpeg",
): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return `data:${type};base64,${btoa(binary)}`;
}

/** Muted fills a character or a pattern sits on. */
// design-value: an agent's identity colour, like a logo: hashed from its name and the same in both themes, not a UI colour of the palette
const AVATAR_FILLS = [
  "#5B6EAE",
  "#3F8F8B",
  "#9A5B8F",
  "#B0663F",
  "#5E8C4A",
  "#8A6FB0",
  "#B05A6A",
  "#4F7FA3",
];

/** The letter an avatar shows: the first character of the name, upper case; "?" for an empty name. */
export const avatarInitial = (name: string): string => {
  const first = [...name.trim()][0];
  return first === undefined ? "?" : first.toUpperCase();
};

/** One fill per first letter: "firecrawl" and "figma" share it, whatever the case. */
export const avatarFill = (name: string): string => {
  let h = 0;
  for (const ch of avatarInitial(name)) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return AVATAR_FILLS[h % AVATAR_FILLS.length]!;
};

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};

/** The text colour with the better contrast on a fill. */
// design-value: black or white on an identity fill above, whichever reads; the same in both themes
export const avatarInk = (fill: string): string =>
  luminance(fill) > 0.179 ? "#000000" : "#FFFFFF";
