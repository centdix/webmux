/** Fields of a DevTools `Input.dispatchKeyEvent`. */
export interface KeyEvent {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers: number;
  /** What the key types; absent for a shortcut or a key such as Escape. */
  text?: string;
  /** Editing commands, which macOS does not derive from the key itself. */
  commands?: string[];
}

const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

const NAMED_KEYS: Record<string, { code: number; text?: string }> = {
  Enter: { code: 13, text: "\r" },
  Tab: { code: 9 },
  Escape: { code: 27 },
  Backspace: { code: 8 },
  Delete: { code: 46 },
  Insert: { code: 45 },
  PageUp: { code: 33 },
  PageDown: { code: 34 },
  End: { code: 35 },
  Home: { code: 36 },
  ArrowLeft: { code: 37 },
  ArrowUp: { code: 38 },
  ArrowRight: { code: 39 },
  ArrowDown: { code: 40 },
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, { code: 112 + i }])),
};

function physicalKey(character: string): { code: string; windowsVirtualKeyCode: number } {
  const upper = character.toUpperCase();
  if (/^[A-Z]$/.test(upper)) return { code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0) };
  if (/^\d$/.test(character)) return { code: `Digit${character}`, windowsVirtualKeyCode: character.charCodeAt(0) };
  if (character === " ") return { code: "Space", windowsVirtualKeyCode: 32 };
  return { code: "", windowsVirtualKeyCode: 0 };
}

/** Parses a key such as `Enter`, `a` or `Control+Shift+K`. */
export function keyEvent(input: string): KeyEvent {
  // The key itself may be a plus.
  const parts = input.split(/\+(?=.)/);
  const name = parts.pop() ?? "";
  let modifiers = 0;
  for (const part of parts) {
    const bit = MODIFIERS[part];
    if (bit === undefined) throw new Error(`Unknown modifier "${part}": use ${Object.keys(MODIFIERS).join(", ")}`);
    modifiers |= bit;
  }
  const isShortcut = (modifiers & ~(MODIFIERS.Shift ?? 0)) !== 0;

  const named = NAMED_KEYS[name];
  if (named) {
    const text = isShortcut ? undefined : named.text;
    return { key: name, code: name, windowsVirtualKeyCode: named.code, modifiers, text };
  }
  const character = name === "Space" ? " " : name;
  if ([...character].length !== 1) {
    throw new Error(`Unknown key "${name}": use one character, Space, ${Object.keys(NAMED_KEYS).join(", ")}`);
  }
  const shifted = (modifiers & (MODIFIERS.Shift ?? 0)) !== 0;
  const key = shifted ? character.toUpperCase() : isShortcut ? character.toLowerCase() : character;
  return {
    key,
    ...physicalKey(character),
    modifiers,
    text: isShortcut ? undefined : key,
    commands:
      key === "a" && (modifiers === MODIFIERS.Control || modifiers === MODIFIERS.Meta) ? ["selectAll"] : undefined,
  };
}
