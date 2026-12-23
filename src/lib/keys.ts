const BY_CODE: Record<string, string> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
};

export function shortcutKey(e: { key: string; code: string }): string {
  const { key, code } = e;
  if (key.length === 1 && key.charCodeAt(0) < 128) return key.toLowerCase();
  if (/^[A-Za-z][A-Za-z0-9]+$/.test(key)) return key;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  return BY_CODE[code] ?? key;
}
