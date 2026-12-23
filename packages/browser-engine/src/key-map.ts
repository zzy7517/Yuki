/**
 * Key descriptor and modifier-chord parser for CDP `Input.dispatchKeyEvent`.
 */

export interface KeyDefinition {
  readonly key: string;
  readonly code: string;
  readonly windowsVirtualKeyCode: number;
  readonly text?: string;
}

const NAMED_KEYS: Readonly<Record<string, KeyDefinition>> = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowRight: {
    key: "ArrowRight",
    code: "ArrowRight",
    windowsVirtualKeyCode: 39,
  },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  Insert: { key: "Insert", code: "Insert", windowsVirtualKeyCode: 45 },
  Shift: { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 },
  Control: { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
  Alt: { key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18 },
  Meta: { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
  CapsLock: { key: "CapsLock", code: "CapsLock", windowsVirtualKeyCode: 20 },
};

const NAMED_KEYS_LOWER: Readonly<Record<string, KeyDefinition>> = {
  ...Object.fromEntries(
    Object.entries(NAMED_KEYS).map(([name, def]) => [name.toLowerCase(), def]),
  ),
  return: {
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    text: "\r",
  },
  esc: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  del: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  spacebar: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  ctrl: { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
  cmd: { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
  command: { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
};

const PUNCTUATION_KEYS: Readonly<Record<string, KeyDefinition>> = {
  "!": { key: "!", code: "Digit1", windowsVirtualKeyCode: 49, text: "!" },
  "@": { key: "@", code: "Digit2", windowsVirtualKeyCode: 50, text: "@" },
  "#": { key: "#", code: "Digit3", windowsVirtualKeyCode: 51, text: "#" },
  $: { key: "$", code: "Digit4", windowsVirtualKeyCode: 52, text: "$" },
  "%": { key: "%", code: "Digit5", windowsVirtualKeyCode: 53, text: "%" },
  "^": { key: "^", code: "Digit6", windowsVirtualKeyCode: 54, text: "^" },
  "&": { key: "&", code: "Digit7", windowsVirtualKeyCode: 55, text: "&" },
  "*": { key: "*", code: "Digit8", windowsVirtualKeyCode: 56, text: "*" },
  "(": { key: "(", code: "Digit9", windowsVirtualKeyCode: 57, text: "(" },
  ")": { key: ")", code: "Digit0", windowsVirtualKeyCode: 48, text: ")" },
  "-": { key: "-", code: "Minus", windowsVirtualKeyCode: 189, text: "-" },
  _: { key: "_", code: "Minus", windowsVirtualKeyCode: 189, text: "_" },
  "=": { key: "=", code: "Equal", windowsVirtualKeyCode: 187, text: "=" },
  "+": { key: "+", code: "Equal", windowsVirtualKeyCode: 187, text: "+" },
  "[": { key: "[", code: "BracketLeft", windowsVirtualKeyCode: 219, text: "[" },
  "{": { key: "{", code: "BracketLeft", windowsVirtualKeyCode: 219, text: "{" },
  "]": {
    key: "]",
    code: "BracketRight",
    windowsVirtualKeyCode: 221,
    text: "]",
  },
  "}": {
    key: "}",
    code: "BracketRight",
    windowsVirtualKeyCode: 221,
    text: "}",
  },
  ";": { key: ";", code: "Semicolon", windowsVirtualKeyCode: 186, text: ";" },
  ":": { key: ":", code: "Semicolon", windowsVirtualKeyCode: 186, text: ":" },
  "'": { key: "'", code: "Quote", windowsVirtualKeyCode: 222, text: "'" },
  '"': { key: '"', code: "Quote", windowsVirtualKeyCode: 222, text: '"' },
  ",": { key: ",", code: "Comma", windowsVirtualKeyCode: 188, text: "," },
  "<": { key: "<", code: "Comma", windowsVirtualKeyCode: 188, text: "<" },
  ".": { key: ".", code: "Period", windowsVirtualKeyCode: 190, text: "." },
  ">": { key: ">", code: "Period", windowsVirtualKeyCode: 190, text: ">" },
  "/": { key: "/", code: "Slash", windowsVirtualKeyCode: 191, text: "/" },
  "?": { key: "?", code: "Slash", windowsVirtualKeyCode: 191, text: "?" },
  "\\": {
    key: "\\",
    code: "Backslash",
    windowsVirtualKeyCode: 220,
    text: "\\",
  },
  "|": { key: "|", code: "Backslash", windowsVirtualKeyCode: 220, text: "|" },
  "`": { key: "`", code: "Backquote", windowsVirtualKeyCode: 192, text: "`" },
  "~": { key: "~", code: "Backquote", windowsVirtualKeyCode: 192, text: "~" },
};

const MODIFIER_BITS: Readonly<Record<string, number>> = {
  alt: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};

/** Bitmask for Alt (1) | Control (2) | Meta (4) — excludes Shift (8). */
const NON_SHIFT_MODIFIER_MASK = 1 | 2 | 4;

export function hasNonShiftModifier(modifiers: number): boolean {
  return (modifiers & NON_SHIFT_MODIFIER_MASK) !== 0;
}

export interface ParsedKeyChord {
  readonly definition: KeyDefinition;
  readonly modifiers: number;
}

export function resolveKeyDefinition(rawKey: string): KeyDefinition {
  const named = NAMED_KEYS[rawKey] ?? NAMED_KEYS_LOWER[rawKey.toLowerCase()];
  if (named !== undefined) {
    return named;
  }
  const punctuation = PUNCTUATION_KEYS[rawKey];
  if (punctuation !== undefined) {
    return punctuation;
  }
  if (/^f([1-9]|1[0-2])$/iu.test(rawKey)) {
    const num = Number(rawKey.slice(1));
    const normalized = `F${String(num)}`;
    return {
      key: normalized,
      code: normalized,
      windowsVirtualKeyCode: 111 + num,
    };
  }
  if (rawKey.length === 1) {
    const upper = rawKey.toUpperCase();
    const charCode = upper.codePointAt(0) ?? 0;
    const isLetter = charCode >= 65 && charCode <= 90;
    const isDigit = charCode >= 48 && charCode <= 57;
    if (isLetter) {
      return {
        key: rawKey,
        code: `Key${upper}`,
        windowsVirtualKeyCode: charCode,
        text: rawKey,
      };
    }
    if (isDigit) {
      return {
        key: rawKey,
        code: `Digit${upper}`,
        windowsVirtualKeyCode: charCode,
        text: rawKey,
      };
    }
    return {
      key: rawKey,
      code: rawKey,
      windowsVirtualKeyCode: 0,
      text: rawKey,
    };
  }
  return {
    key: rawKey,
    code: rawKey,
    windowsVirtualKeyCode: 0,
  };
}

function applyShiftToDefinition(
  definition: KeyDefinition,
  modifiers: number,
): KeyDefinition {
  if (
    (modifiers & 8) !== 0 &&
    definition.key.length === 1 &&
    definition.key >= "a" &&
    definition.key <= "z"
  ) {
    const upper = definition.key.toUpperCase();
    return {
      ...definition,
      key: upper,
      ...(definition.text !== undefined ? { text: upper } : {}),
    };
  }
  return definition;
}

export function parseKeyChord(
  keyInput: string,
  explicitModifiers = 0,
): ParsedKeyChord {
  if (keyInput === "+" || !keyInput.includes("+")) {
    return {
      definition: applyShiftToDefinition(
        resolveKeyDefinition(keyInput),
        explicitModifiers,
      ),
      modifiers: explicitModifiers,
    };
  }

  // Handle trailing "+" as the literal Plus key (e.g. "Control++", "Meta+Shift++").
  let remaining = keyInput;
  let keyPart = "";
  if (remaining.endsWith("++")) {
    keyPart = "+";
    remaining = remaining.slice(0, -2);
  } else {
    const lastPlus = remaining.lastIndexOf("+");
    keyPart = remaining.slice(lastPlus + 1).trim();
    remaining = remaining.slice(0, lastPlus);
  }

  const modTokens = remaining
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  let modifiers = explicitModifiers;
  for (const token of modTokens) {
    const bit = MODIFIER_BITS[token.toLowerCase()];
    if (bit !== undefined) {
      modifiers |= bit;
    }
  }

  return {
    definition: applyShiftToDefinition(
      resolveKeyDefinition(keyPart.length > 0 ? keyPart : keyInput),
      modifiers,
    ),
    modifiers,
  };
}
