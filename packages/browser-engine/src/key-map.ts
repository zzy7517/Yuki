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

export interface ParsedKeyChord {
  readonly definition: KeyDefinition;
  readonly modifiers: number;
}

export function resolveKeyDefinition(rawKey: string): KeyDefinition {
  const named = NAMED_KEYS[rawKey];
  if (named !== undefined) {
    return named;
  }
  if (/^F([1-9]|1[0-2])$/u.test(rawKey)) {
    const num = Number(rawKey.slice(1));
    return {
      key: rawKey,
      code: rawKey,
      windowsVirtualKeyCode: 111 + num,
    };
  }
  if (rawKey.length === 1) {
    const upper = rawKey.toUpperCase();
    const charCode = upper.codePointAt(0) ?? 0;
    const isLetter = charCode >= 65 && charCode <= 90;
    const isDigit = charCode >= 48 && charCode <= 57;
    let code = rawKey;
    if (isLetter) {
      code = `Key${upper}`;
    } else if (isDigit) {
      code = `Digit${upper}`;
    }
    return {
      key: rawKey,
      code,
      windowsVirtualKeyCode: charCode,
      text: rawKey,
    };
  }
  return {
    key: rawKey,
    code: rawKey,
    windowsVirtualKeyCode: 0,
  };
}

export function parseKeyChord(
  keyInput: string,
  explicitModifiers = 0,
): ParsedKeyChord {
  const parts = keyInput
    .split("+")
    .map((part) => part.trim())
    .filter((p) => p.length > 0);
  if (parts.length <= 1) {
    return {
      definition: resolveKeyDefinition(keyInput),
      modifiers: explicitModifiers,
    };
  }
  let modifiers = explicitModifiers;
  const keyPart = parts.pop() ?? keyInput;
  for (const mod of parts) {
    const bit = MODIFIER_BITS[mod.toLowerCase()];
    if (bit !== undefined) {
      modifiers |= bit;
    }
  }
  return {
    definition: resolveKeyDefinition(keyPart),
    modifiers,
  };
}
