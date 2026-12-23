import { describe, expect, it } from 'vitest';
import { identifierName, splitStatements, tokenize } from './sqlTokens';

const kinds = (sql: string) => tokenize(sql).map((t) => `${t.kind}:${t.text}`);

describe('tokenize', () => {
  it('splits words, numbers, punctuation and parameters', () => {
    expect(kinds('select a.b, 12 from t where x = $1')).toEqual([
      'word:select', 'word:a', 'punct:.', 'word:b', 'punct:,', 'number:12', 'word:from', 'word:t', 'word:where', 'word:x', 'punct:=', 'param:$1',
    ]);
  });

  it('keeps strings whole, whatever is inside them', () => {
    expect(kinds("select 'a;b', 'it''s', E'it\\'s;' from t")).toEqual([
      'word:select', "string:'a;b'", 'punct:,', "string:'it''s'", 'punct:,', "string:E'it\\'s;'", 'word:from', 'word:t',
    ]);
  });

  it('treats a backslash as ordinary in a normal string but as an escape in an E-string', () => {
    expect(kinds("select 'a\\' ; select 2").slice(0, 3)).toEqual(['word:select', "string:'a\\'", 'punct:;']);
  });

  it('handles dollar quoting and tells it apart from parameters and identifiers', () => {
    expect(kinds('select $$a;b$$, $t$ x $t$ from c').filter((k) => k.startsWith('string'))).toEqual(['string:$$a;b$$', 'string:$t$ x $t$']);
    expect(kinds('select a$b$c')).toEqual(['word:select', 'word:a$b$c']);
    expect(kinds('select $1, $22')).toEqual(['word:select', 'param:$1', 'punct:,', 'param:$22']);
  });

  it('keeps quoted identifiers and their doubled quotes', () => {
    const t = tokenize('select "we""ird" from "Mixed Case"');
    expect(t.filter((x) => x.kind === 'quoted').map((x) => identifierName(x))).toEqual(['we"ird', 'Mixed Case']);
  });

  it('skips comments, and can report them', () => {
    expect(kinds('select 1 -- ; comment\n, 2 /* ; /* nested */ ; */ from t')).toEqual([
      'word:select', 'number:1', 'punct:,', 'number:2', 'word:from', 'word:t',
    ]);
    const withComments = tokenize('select 1 -- x\n/* y */', { comments: true }).filter((t) => t.kind === 'comment');
    expect(withComments.map((t) => t.text)).toEqual(['-- x', '/* y */']);
  });

  it('folds unquoted names to lower case', () => {
    expect(identifierName(tokenize('Orders')[0]!)).toBe('orders');
  });

  it('survives unterminated input', () => {
    for (const sql of ["'", '"', '$', '$$', '$a', '/*', '--', "E'", "U&'", 'é', 'select (', '))']) {
      expect(() => tokenize(sql, { comments: true })).not.toThrow();
    }
  });

  it('splits statements at top-level semicolons only', () => {
    const parts = splitStatements(tokenize("select 'a;b'; select (1;2); select 3"));
    expect(parts.map((p) => p.tokens.map((t) => t.text).join(' '))).toEqual(["select 'a;b'", 'select ( 1 ; 2 )', 'select 3']);
  });
});
