import { describe, expect, it } from 'vitest';
import { formatCount, formatDuration, isLoopbackHost, isNumericType, majorVersion, plural, relativeTime, sqlSummary } from './format';

describe('format', () => {
  it('groups digits', () => {
    expect(formatCount(1234567)).toBe('1,234,567');
    expect(formatCount(0)).toBe('0');
  });

  it('formats durations the way the status bar reads', () => {
    expect(formatDuration(38)).toBe('38 ms');
    expect(formatDuration(999.4)).toBe('999 ms');
    expect(formatDuration(1234)).toBe('1.2 s');
    expect(formatDuration(42_000)).toBe('42 s');
    expect(formatDuration(75_000)).toBe('1 min 15 s');
    expect(formatDuration(120_000)).toBe('2 min');
  });

  it('pluralises', () => {
    expect(plural(1, 'row')).toBe('1 row');
    expect(plural(1000, 'row')).toBe('1,000 rows');
    expect(plural(0, 'change')).toBe('0 changes');
    expect(plural(2, 'query', 'queries')).toBe('2 queries');
  });

  it('describes time relative to now', () => {
    const now = new Date('2026-12-22T12:00:00Z').getTime();
    expect(relativeTime(now - 5_000, now)).toBe('just now');
    expect(relativeTime(now - 5 * 60_000, now)).toBe('5 min ago');
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe('3 h ago');
    expect(relativeTime(now - 30 * 3_600_000, now)).toBe('yesterday');
    expect(relativeTime(now - 10 * 86_400_000, now)).toMatch(/Dec 12, 2026/);
  });

  it('knows which types are numbers', () => {
    for (const t of ['int2', 'int4', 'int8', 'numeric', 'float8', 'oid', 'money']) expect(isNumericType(t)).toBe(true);
    for (const t of ['text', 'timestamptz', 'bool', 'uuid', 'int4[]']) expect(isNumericType(t)).toBe(false);
  });

  it('recognises hosts on this machine', () => {
    for (const h of ['localhost', 'LOCALHOST', '127.0.0.1', '::1', '[::1]', '/tmp', ' localhost ']) expect(isLoopbackHost(h)).toBe(true);
    for (const h of ['db.example.com', '10.0.0.1', 'localhost.example.com', '']) expect(isLoopbackHost(h)).toBe(false);
  });

  it('summarises SQL on one line', () => {
    expect(sqlSummary('\n\n  select  1,\n 2')).toBe('select 1,');
    expect(sqlSummary('x'.repeat(200), 20)).toHaveLength(20);
    expect(sqlSummary('')).toBe('');
  });

  it('reads the major version', () => {
    expect(majorVersion('17.2 (Debian 17.2-1)')).toBe('17');
    expect(majorVersion('15beta1')).toBe('15');
    expect(majorVersion('?')).toBe('?');
  });
});
