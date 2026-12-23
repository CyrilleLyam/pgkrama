import type {
  ApplyOutcome,
  Catalog,
  Change,
  ConnectionInput,
  ErrorPayload,
  HistoryEntry,
  OpenedConnection,
  Plan,
  QueryEvent,
  SavedConnection,
  SavedQuery,
  SessionOpened,
  SessionStatusEvent,
  StatementSpan,
  TableRequest,
  TestResult,
} from './types';

export type EventHandler = (event: QueryEvent) => void;
export type Unsubscribe = () => void;

export interface Backend {
  connectionsList(): Promise<SavedConnection[]>;
  connectionSave(input: ConnectionInput): Promise<SavedConnection>;
  connectionDelete(id: string): Promise<void>;
  connectionTest(input: ConnectionInput): Promise<TestResult>;
  connectionOpen(id: string): Promise<OpenedConnection>;
  connectionClose(id: string): Promise<void>;
  catalogGet(connectionId: string): Promise<Catalog>;
  catalogRefresh(connectionId: string): Promise<Catalog>;

  sessionOpen(connectionId: string): Promise<SessionOpened>;
  sessionClose(sessionId: string): Promise<void>;

  queryRun(sessionId: string, sql: string, onEvent: EventHandler): Promise<void>;
  queryFetchMore(sessionId: string, cursorId: number, onEvent: EventHandler): Promise<void>;
  queryCancel(sessionId: string): Promise<void>;
  statementAt(sql: string, cursor: number): Promise<StatementSpan | null>;

  tableOpen(sessionId: string, schema: string, table: string, request: TableRequest, onEvent: EventHandler): Promise<void>;
  changesPreview(connectionId: string, schema: string, table: string, changes: Change[]): Promise<Plan>;
  changesApply(sessionId: string, schema: string, table: string, changes: Change[], reviewedHash: string | null): Promise<ApplyOutcome>;

  historyList(connectionId: string | null, search: string | null, limit: number): Promise<HistoryEntry[]>;
  historyClear(connectionId: string | null): Promise<void>;
  savedQueriesList(connectionId: string | null): Promise<SavedQuery[]>;
  savedQuerySave(query: SavedQuery): Promise<SavedQuery>;
  savedQueryDelete(id: string): Promise<void>;

  onSessionStatus(handler: (event: SessionStatusEvent) => void): Promise<Unsubscribe>;
  onCatalogChanged(handler: (connectionId: string) => void): Promise<Unsubscribe>;

  pickFile(title: string): Promise<string | null>;
  copyText(text: string): Promise<void>;
}

export class BackendError extends Error {
  readonly payload: ErrorPayload;

  constructor(payload: ErrorPayload) {
    super(payload.message);
    this.name = 'BackendError';
    this.payload = payload;
  }
}

export function toBackendError(e: unknown): BackendError {
  if (e instanceof BackendError) return e;
  if (e && typeof e === 'object' && 'kind' in e && 'message' in e) {
    return new BackendError(e as ErrorPayload);
  }
  const message = e instanceof Error ? e.message : typeof e === 'string' ? e : 'Something went wrong.';
  return new BackendError({ kind: 'internal', message, db: null, offset: null });
}

let current: Backend | null = null;

export function setBackend(backend: Backend): void {
  current = backend;
}

export function backend(): Backend {
  if (!current) throw new Error('The backend has not been set up.');
  return current;
}
