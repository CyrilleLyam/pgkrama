import type { SslMode } from '../api/types';

export interface ParsedConnectionUrl {
  host: string;
  port: number | null;
  database: string;
  user: string;
  password: string | null;
  sslMode: SslMode | null;
}

const SSL_MODES: Record<string, SslMode | null> = {
  disable: 'disable',
  allow: null,
  prefer: null,
  require: 'require',
  'verify-ca': 'verify-ca',
  'verify-full': 'verify-full',
};

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

export function parseConnectionUrl(text: string): ParsedConnectionUrl | null {
  const match = /^postgres(?:ql)?:\/\/(.*)$/i.exec(text.trim());
  if (!match) return null;
  let rest = match[1]!;

  let query = '';
  const q = rest.indexOf('?');
  if (q !== -1) {
    query = rest.slice(q + 1);
    rest = rest.slice(0, q);
  }

  let database = '';
  let authority = rest;
  const slash = rest.indexOf('/');
  if (slash !== -1) {
    authority = rest.slice(0, slash);
    database = decode(rest.slice(slash + 1));
  }

  let user = '';
  let password: string | null = null;
  let hostPort = authority;
  const at = authority.lastIndexOf('@');
  if (at !== -1) {
    const userInfo = authority.slice(0, at);
    hostPort = authority.slice(at + 1);
    const colon = userInfo.indexOf(':');
    if (colon === -1) {
      user = decode(userInfo);
    } else {
      user = decode(userInfo.slice(0, colon));
      password = decode(userInfo.slice(colon + 1));
    }
  }

  let host = hostPort;
  let port: number | null = null;
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(hostPort);
  if (bracketed) {
    host = bracketed[1]!;
    port = bracketed[2] ? Number(bracketed[2]) : null;
  } else {
    const colon = hostPort.lastIndexOf(':');
    if (colon !== -1 && /^\d+$/.test(hostPort.slice(colon + 1))) {
      host = hostPort.slice(0, colon);
      port = Number(hostPort.slice(colon + 1));
    }
  }
  host = decode(host);

  const params = new URLSearchParams(query);
  const socketHost = params.get('host');
  if (host === '' && socketHost) host = socketHost;
  const requested = params.get('sslmode');
  const sslMode = requested !== null && requested in SSL_MODES ? SSL_MODES[requested]! : null;

  return { host, port, database, user, password, sslMode };
}
