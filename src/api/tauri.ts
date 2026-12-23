import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { open } from '@tauri-apps/plugin-dialog';
import { type Backend, type EventHandler, toBackendError } from './backend';
import type { QueryEvent, SessionStatusEvent } from './types';

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (e) {
    throw toBackendError(e);
  }
}

async function stream(command: string, args: Record<string, unknown>, onEvent: EventHandler): Promise<void> {
  const channel = new Channel<QueryEvent>();
  channel.onmessage = onEvent;
  await call<void>(command, { ...args, onEvent: channel });
}

export function tauriBackend(): Backend {
  return {
    connectionsList: () => call('connections_list'),
    connectionSave: (input) => call('connection_save', { input }),
    connectionDelete: (id) => call('connection_delete', { id }),
    connectionTest: (input) => call('connection_test', { input }),
    connectionOpen: (id) => call('connection_open', { id }),
    connectionClose: (id) => call('connection_close', { id }),
    catalogGet: (connectionId) => call('catalog_get', { connectionId }),
    catalogRefresh: (connectionId) => call('catalog_refresh', { connectionId }),

    sessionOpen: (connectionId) => call('session_open', { connectionId }),
    sessionClose: (sessionId) => call('session_close', { sessionId }),

    queryRun: (sessionId, sql, onEvent) => stream('query_run', { sessionId, sql }, onEvent),
    queryFetchMore: (sessionId, cursorId, onEvent) => stream('query_fetch_more', { sessionId, cursorId }, onEvent),
    queryCancel: (sessionId) => call('query_cancel', { sessionId }),
    statementAt: (sql, cursor) => call('statement_at', { sql, cursor }),

    tableOpen: (sessionId, schema, table, request, onEvent) =>
      stream('table_open', { sessionId, schema, table, request }, onEvent),
    changesPreview: (connectionId, schema, table, changes) => call('changes_preview', { connectionId, schema, table, changes }),
    changesApply: (sessionId, schema, table, changes, reviewedHash) =>
      call('changes_apply', { sessionId, schema, table, changes, reviewedHash }),

    historyList: (connectionId, search, limit) => call('history_list', { connectionId, search, limit }),
    historyClear: (connectionId) => call('history_clear', { connectionId }),
    savedQueriesList: (connectionId) => call('saved_queries_list', { connectionId }),
    savedQuerySave: (query) => call('saved_query_save', { query }),
    savedQueryDelete: (id) => call('saved_query_delete', { id }),

    onSessionStatus: (handler) => listen<SessionStatusEvent>('session-status', (e) => handler(e.payload)),
    onCatalogChanged: (handler) => listen<string>('catalog-changed', (e) => handler(e.payload)),

    pickFile: async (title) => {
      const picked = await open({ title, multiple: false, directory: false });
      return typeof picked === 'string' ? picked : null;
    },
    copyText: (text) => writeText(text),
  };
}
