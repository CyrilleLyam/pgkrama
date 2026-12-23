import { describe, expect, it } from 'vitest';
import { parseConnectionUrl } from './connectionUrl';

describe('parseConnectionUrl', () => {
  it('reads every part', () => {
    expect(parseConnectionUrl('postgres://app:s3cret@db.example.com:6543/shop?sslmode=require')).toEqual({
      host: 'db.example.com',
      port: 6543,
      database: 'shop',
      user: 'app',
      password: 's3cret',
      sslMode: 'require',
    });
  });

  it('accepts the postgresql scheme and leaves out what is missing', () => {
    expect(parseConnectionUrl('postgresql://localhost/mydb')).toEqual({
      host: 'localhost', port: null, database: 'mydb', user: '', password: null, sslMode: null,
    });
    expect(parseConnectionUrl('postgres://u@h')).toMatchObject({ user: 'u', password: null, host: 'h', database: '' });
  });

  it('decodes percent-escapes in the user and password', () => {
    const parsed = parseConnectionUrl('postgres://us%40er:p%3Ass%2Fw%40rd@h/d');
    expect(parsed).toMatchObject({ user: 'us@er', password: 'p:ss/w@rd' });
  });

  it('keeps an @ inside the password when it is escaped, and splits on the last one otherwise', () => {
    expect(parseConnectionUrl('postgres://u:a@b@host/d')).toMatchObject({ user: 'u', password: 'a@b', host: 'host' });
  });

  it('reads IPv6 hosts and socket directories', () => {
    expect(parseConnectionUrl('postgres://u@[::1]:5433/d')).toMatchObject({ host: '::1', port: 5433 });
    expect(parseConnectionUrl('postgres:///d?host=/var/run/postgresql')).toMatchObject({ host: '/var/run/postgresql', database: 'd' });
  });

  it('maps sslmode to the modes this app has, and ignores the ones it does not', () => {
    const mode = (m: string) => parseConnectionUrl(`postgres://u@h/d?sslmode=${m}`)!.sslMode;
    expect(mode('disable')).toBe('disable');
    expect(mode('require')).toBe('require');
    expect(mode('verify-ca')).toBe('verify-ca');
    expect(mode('verify-full')).toBe('verify-full');
    expect(mode('prefer')).toBeNull();
    expect(mode('allow')).toBeNull();
    expect(mode('bogus')).toBeNull();
  });

  it('rejects text that is not a PostgreSQL URL', () => {
    expect(parseConnectionUrl('mysql://u@h/d')).toBeNull();
    expect(parseConnectionUrl('host=localhost dbname=x')).toBeNull();
    expect(parseConnectionUrl('')).toBeNull();
  });
});
