import { describe, expect, it } from 'vitest';
import { toCsv, toTsv } from './csv';

describe('csv', () => {
  it('quotes only what needs it', () => {
    const out = toCsv(['id', 'note'], [['1', 'plain'], ['2', 'has, comma'], ['3', 'say "hi"'], ['4', 'two\nlines']]);
    expect(out).toBe('id,note\r\n1,plain\r\n2,"has, comma"\r\n3,"say ""hi"""\r\n4,"two\nlines"\r\n');
  });

  it('keeps NULL and the empty string apart', () => {
    expect(toCsv(['a', 'b'], [[null, '']])).toBe('a,b\r\n,""\r\n');
  });

  it('quotes header names too', () => {
    expect(toCsv(['a,b', 'c'], [])).toBe('"a,b",c\r\n');
  });

  it('writes tab-separated text for spreadsheets', () => {
    expect(toTsv([['a', null, 'c']])).toBe('a\t\tc');
    expect(toTsv([['x\ty', 'z']])).toBe('"x\ty"\tz');
    expect(toTsv([['1', '2'], ['3', '4']])).toBe('1\t2\n3\t4');
    expect(toTsv([['say "hi"']])).toBe('"say ""hi"""');
  });
});
