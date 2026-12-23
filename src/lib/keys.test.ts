import { describe, expect, it } from 'vitest';
import { shortcutKey } from './keys';

const press = (key: string, code: string) => shortcutKey({ key, code });

describe('shortcutKey', () => {
  it('uses the typed letter on a Latin layout, whatever its case', () => {
    expect(press('c', 'KeyC')).toBe('c');
    expect(press('C', 'KeyC')).toBe('c');
    expect(press('.', 'Period')).toBe('.');
  });

  it('follows the letter on the key cap, not its position, for Dvorak and AZERTY', () => {
    expect(press('c', 'KeyJ')).toBe('c');
    expect(press('a', 'KeyQ')).toBe('a');
  });

  it('falls back to the physical key when the layout types another script', () => {
    expect(press('ឈ', 'KeyC')).toBe('c');
    expect(press('с', 'KeyC')).toBe('c');
    expect(press('១', 'Digit1')).toBe('1');
    expect(press('ឮ', 'BracketLeft')).toBe('[');
    expect(press('ឭ', 'Period')).toBe('.');
  });

  it('leaves named keys alone', () => {
    for (const name of ['Enter', 'ArrowUp', 'F2', 'Escape', 'Dead', 'Process']) expect(press(name, 'KeyA')).toBe(name);
  });

  it('keeps the key itself when there is nothing better to go on', () => {
    expect(press('é', 'IntlBackslash')).toBe('é');
  });
});
