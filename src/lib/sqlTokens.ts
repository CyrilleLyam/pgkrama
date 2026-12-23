export type TokKind = 'word' | 'quoted' | 'string' | 'number' | 'param' | 'punct' | 'comment';

export interface Tok {
  kind: TokKind;
  start: number;
  end: number;
  text: string;
}

const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isIdentStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c > 127;
const isIdentCont = (c: number): boolean => isIdentStart(c) || isDigit(c) || c === 36;

function scanQuoted(src: string, i: number, quote: number, backslash: boolean): number {
  const n = src.length;
  i++;
  while (i < n) {
    const c = src.charCodeAt(i);
    if (backslash && c === 92) {
      i += 2;
    } else if (c === quote) {
      if (i + 1 < n && src.charCodeAt(i + 1) === quote) i += 2;
      else return i + 1;
    } else {
      i++;
    }
  }
  return n;
}

function dollarTagEnd(src: string, i: number): number {
  let j = i + 1;
  if (j < src.length && isDigit(src.charCodeAt(j))) return -1;
  while (j < src.length && (isIdentStart(src.charCodeAt(j)) || isDigit(src.charCodeAt(j)))) j++;
  return j < src.length && src.charCodeAt(j) === 36 ? j : -1;
}

export function tokenize(src: string, options: { comments?: boolean } = {}): Tok[] {
  const out: Tok[] = [];
  const n = src.length;
  const push = (kind: TokKind, start: number, end: number) => out.push({ kind, start, end, text: src.slice(start, end) });
  let i = 0;
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c <= 32) {
      i++;
    } else if (c === 45 && src.charCodeAt(i + 1) === 45) {
      const start = i;
      while (i < n && src.charCodeAt(i) !== 10 && src.charCodeAt(i) !== 13) i++;
      if (options.comments) push('comment', start, i);
    } else if (c === 47 && src.charCodeAt(i + 1) === 42) {
      const start = i;
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (src.charCodeAt(i) === 47 && src.charCodeAt(i + 1) === 42) {
          depth++;
          i += 2;
        } else if (src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47) {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (options.comments) push('comment', start, i);
    } else if (c === 39) {
      const start = i;
      i = scanQuoted(src, i, 39, false);
      push('string', start, i);
    } else if (c === 34) {
      const start = i;
      i = scanQuoted(src, i, 34, false);
      push('quoted', start, i);
    } else if (c === 36) {
      const start = i;
      const tagEnd = dollarTagEnd(src, i);
      if (tagEnd !== -1) {
        const tag = src.slice(i, tagEnd + 1);
        const close = src.indexOf(tag, tagEnd + 1);
        i = close === -1 ? n : close + tag.length;
        push('string', start, i);
      } else if (isDigit(src.charCodeAt(i + 1))) {
        i++;
        while (i < n && isDigit(src.charCodeAt(i))) i++;
        push('param', start, i);
      } else {
        i++;
        push('punct', start, i);
      }
    } else if (isIdentStart(c)) {
      const start = i;
      i++;
      while (i < n && isIdentCont(src.charCodeAt(i))) i++;
      const quoteNext = src.charCodeAt(i) === 39;
      const word = src.slice(start, i).toLowerCase();
      if (quoteNext && word === 'e') {
        i = scanQuoted(src, i, 39, true);
        push('string', start, i);
      } else if (quoteNext && (word === 'b' || word === 'x' || word === 'n')) {
        i = scanQuoted(src, i, 39, false);
        push('string', start, i);
      } else if (word === 'u' && src.charCodeAt(i) === 38 && (src.charCodeAt(i + 1) === 39 || src.charCodeAt(i + 1) === 34)) {
        const quote = src.charCodeAt(i + 1);
        i = scanQuoted(src, i + 1, quote, false);
        push(quote === 34 ? 'quoted' : 'string', start, i);
      } else {
        push('word', start, i);
      }
    } else if (isDigit(c)) {
      const start = i;
      while (i < n && (isIdentCont(src.charCodeAt(i)) || src.charCodeAt(i) === 46)) i++;
      push('number', start, i);
    } else {
      push('punct', i, i + 1);
      i++;
    }
  }
  return out;
}

export function identifierName(tok: Tok): string {
  if (tok.kind === 'quoted') return tok.text.replace(/^U&/i, '').slice(1, tok.text.endsWith('"') && tok.text.length > 1 ? -1 : undefined).replace(/""/g, '"');
  return tok.text.toLowerCase();
}

export function isIdentifier(tok: Tok | undefined): tok is Tok {
  return tok !== undefined && (tok.kind === 'word' || tok.kind === 'quoted');
}

export function isKeyword(tok: Tok | undefined, keyword: string): boolean {
  return tok !== undefined && tok.kind === 'word' && tok.text.toLowerCase() === keyword;
}

export function isPunct(tok: Tok | undefined, char: string): boolean {
  return tok !== undefined && tok.kind === 'punct' && tok.text === char;
}

export function splitStatements(tokens: Tok[]): { tokens: Tok[]; start: number; end: number }[] {
  const out: { tokens: Tok[]; start: number; end: number }[] = [];
  let depth = 0;
  let current: Tok[] = [];
  let start = 0;
  for (const tok of tokens) {
    if (isPunct(tok, '(')) depth++;
    else if (isPunct(tok, ')')) depth = Math.max(0, depth - 1);
    if (isPunct(tok, ';') && depth === 0) {
      out.push({ tokens: current, start, end: tok.start });
      current = [];
      start = tok.end;
    } else {
      current.push(tok);
    }
  }
  out.push({ tokens: current, start, end: Number.MAX_SAFE_INTEGER });
  return out;
}
