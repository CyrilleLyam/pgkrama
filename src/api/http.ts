import { type Backend, BackendError, type EventHandler, type Unsubscribe, toBackendError } from './backend';
import type { ErrorPayload, QueryEvent, SessionStatusEvent } from './types';

export function httpBackend(baseUrl: string): Backend {
  async function rpc<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    let body: { ok: boolean; value?: T; error?: ErrorPayload };
    try {
      const response = await fetch(`${baseUrl}/rpc/${command}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
      body = await response.json();
    } catch (e) {
      throw toBackendError(e);
    }
    if (!body.ok) throw new BackendError(body.error!);
    return body.value as T;
  }

  async function stream(command: string, args: Record<string, unknown>, onEvent: EventHandler): Promise<void> {
    const response = await fetch(`${baseUrl}/stream/${command}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
    if (!response.body) throw new BackendError({ kind: 'internal', message: 'The bridge sent no body.', db: null, offset: null });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (!line) continue;
        const message = JSON.parse(line) as { event?: QueryEvent; done?: boolean; error?: ErrorPayload };
        if (message.event) onEvent(message.event);
        else if (message.error) throw new BackendError(message.error);
        else if (message.done) return;
      }
      if (done) return;
    }
  }

  let source: EventSource | null = null;
  const listeners = new Set<(message: { type: string; payload: unknown }) => void>();
  function subscribe(handler: (message: { type: string; payload: unknown }) => void): Unsubscribe {
    if (!source) {
      source = new EventSource(`${baseUrl}/events`);
      source.onmessage = (e) => {
        const message = JSON.parse(e.data) as { type: string; payload: unknown };
        for (const l of listeners) l(message);
      };
    }
    listeners.add(handler);
    return () => listeners.delete(handler);
  }

  return {
    connectionsList: () => rpc('connections_list'),
    connectionSave: (input) => rpc('connection_save', { input }),
    connectionDelete: (id) => rpc('connection_delete', { id }),
    connectionTest: (input) => rpc('connection_test', { input }),
    connectionOpen: (id) => rpc('connection_open', { id }),
    connectionClose: (id) => rpc('connection_close', { id }),
    catalogGet: (connectionId) => rpc('catalog_get', { connectionId }),
    catalogRefresh: (connectionId) => rpc('catalog_refresh', { connectionId }),
    sessionOpen: (connectionId) => rpc('session_open', { connectionId }),
    sessionClose: (sessionId) => rpc('session_close', { sessionId }),
    queryRun: (sessionId, sql, onEvent) => stream('query_run', { sessionId, sql }, onEvent),
    queryFetchMore: (sessionId, cursorId, onEvent) => stream('query_fetch_more', { sessionId, cursorId }, onEvent),
    queryCancel: (sessionId) => rpc('query_cancel', { sessionId }),
    statementAt: (sql, cursor) => rpc('statement_at', { sql, cursor }),
    tableOpen: (sessionId, schema, table, request, onEvent) => stream('table_open', { sessionId, schema, table, request }, onEvent),
    changesPreview: (connectionId, schema, table, changes) => rpc('changes_preview', { connectionId, schema, table, changes }),
    changesApply: (sessionId, schema, table, changes, reviewedHash) => rpc('changes_apply', { sessionId, schema, table, changes, reviewedHash }),
    historyList: (connectionId, search, limit) => rpc('history_list', { connectionId, search, limit }),
    historyClear: (connectionId) => rpc('history_clear', { connectionId }),
    savedQueriesList: (connectionId) => rpc('saved_queries_list', { connectionId }),
    savedQuerySave: (query) => rpc('saved_query_save', { query }),
    savedQueryDelete: (id) => rpc('saved_query_delete', { id }),
    onSessionStatus: async (handler) => subscribe((m) => m.type === 'session-status' && handler(m.payload as SessionStatusEvent)),
    onCatalogChanged: async (handler) => subscribe((m) => m.type === 'catalog-changed' && handler(m.payload as string)),
    pickFile: async () => null,
    copyText: async (text) => {
      (window as unknown as { __lastCopied?: string }).__lastCopied = text;
      try {
        await navigator.clipboard?.writeText(text);
      } catch {
      }
    },
  };
}
