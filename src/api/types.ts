export type Cell = string | null;
export type Row = Cell[];

export type TxStatus = 'idle' | 'inTransaction' | 'failed' | 'unknown';
export type Environment = 'local' | 'staging' | 'production';
export type SslMode = 'disable' | 'require' | 'verify-ca' | 'verify-full';

export interface ConnectionConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  sslMode: SslMode;
  sslRootCert: string | null;
  readOnly: boolean;
}

export interface SavedConnection {
  id: string;
  name: string;
  environment: Environment;
  config: ConnectionConfig;
  hasPassword: boolean;
  sortOrder: number;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface ConnectionInput {
  id: string | null;
  name: string;
  environment: Environment;
  config: ConnectionConfig;
  password: string | null;
  clearPassword: boolean;
}

export interface TestResult {
  serverVersion: string;
  latencyMs: number;
  encrypted: boolean;
  readOnly: boolean;
}

export interface SessionInfo {
  serverVersion: string;
  serverVersionNum: number;
  timeZone: string;
  readOnly: boolean;
}

export interface OpenedConnection {
  connection: SavedConnection;
  serverVersion: string;
  catalog: Catalog;
}

export interface SessionOpened {
  sessionId: string;
  info: SessionInfo;
}

export type RelationKind = 'table' | 'partitioned' | 'view' | 'materializedView' | 'foreign';
export type TypeKind = 'base' | 'enum' | 'domain' | 'composite' | 'range' | 'array' | 'other';

export interface CatalogColumn {
  name: string;
  num: number;
  quoted?: string;
  typeName: string;
  typeOid: number;
  typeKind: TypeKind;
  notNull: boolean;
  defaultExpr: string | null;
  generated: boolean;
  identity: 'always' | 'byDefault' | null;
  enumLabels: string[] | null;
  isPrimaryKey: boolean;
}

export interface ForeignKey {
  name: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
}

export interface Relation {
  oid: number;
  schema: string;
  name: string;
  quotedName?: string;
  kind: RelationKind;
  isPartition: boolean;
  columns: CatalogColumn[];
  primaryKey: string[];
  foreignKeys: ForeignKey[];
  editable: boolean;
  estimatedRows: number | null;
}

export interface SchemaInfo {
  name: string;
  quoted?: string;
  system: boolean;
}

export interface Catalog {
  database: string;
  serverVersion: string;
  schemas: SchemaInfo[];
  relations: Relation[];
  searchPath: string[];
  loadedAt: number;
}

export interface ColumnInfo {
  name: string;
  typeName: string;
  typeOid: number;
  tableOid: number;
  columnId: number;
}

export interface DbErrorInfo {
  severity: string;
  code: string;
  message: string;
  detail: string | null;
  hint: string | null;
  position: number | null;
  schema: string | null;
  table: string | null;
  column: string | null;
  constraint: string | null;
  context: string | null;
}

export type ErrorKind = 'db' | 'connect' | 'tls' | 'closed' | 'invalid' | 'cursorClosed' | 'internal';

export interface ErrorPayload {
  kind: ErrorKind;
  message: string;
  db: DbErrorInfo | null;
  offset: number | null;
}

export interface Notice {
  severity: string;
  code: string;
  message: string;
}

export type QueryEvent =
  | { event: 'statementStart'; index: number; verb: string }
  | { event: 'columns'; index: number; columns: ColumnInfo[] }
  | { event: 'rows'; index: number; rows: Row[] }
  | {
      event: 'statementDone';
      index: number;
      verb: string;
      commandRows: number;
      rowsReturned: number;
      hasMore: boolean;
      cursorId: number | null;
      truncated: boolean;
      firstPageMs: number;
      elapsedMs: number;
      txStatus: TxStatus;
    }
  | { event: 'pageDone'; index: number; rowsReturned: number; hasMore: boolean; cursorId: number | null; elapsedMs: number; txStatus: TxStatus }
  | { event: 'error'; index: number; error: ErrorPayload }
  | { event: 'notice'; notice: Notice }
  | { event: 'scriptDone'; statements: number; failed: boolean; elapsedMs: number; txStatus: TxStatus };

export interface StatementSpan {
  start: number;
  end: number;
  text: string;
  info: { verb: string; cursorEligible: boolean; txControl: boolean; copyStdio: boolean };
}

export interface SessionStatusEvent {
  sessionId: string;
  txStatus: TxStatus;
  cursorOpen: boolean;
  reason: string;
}

export type FilterOp = 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge' | 'contains' | 'startsWith' | 'isNull' | 'notNull';

export interface Filter {
  column: string;
  op: FilterOp;
  value: string | null;
}

export interface SortKey {
  column: string;
  descending: boolean;
}

export interface TableRequest {
  filters: Filter[];
  sort: SortKey[];
}

export type CellInput = { type: 'default' } | { type: 'null' } | { type: 'text'; value: string };

export interface KeyValue {
  column: string;
  value: string;
}

export type Change =
  | { kind: 'insert'; id: string; values: { column: string; value: CellInput }[] }
  | { kind: 'update'; id: string; key: KeyValue[]; edits: { column: string; original: Cell; value: CellInput }[] }
  | { kind: 'delete'; id: string; key: KeyValue[] };

export type ChangeKind = Change['kind'];

export interface PlannedChange {
  id: string;
  kind: ChangeKind;
  displaySql: string;
}

export interface Plan {
  changes: PlannedChange[];
  hash: string;
}

export interface AppliedChange {
  id: string;
  kind: ChangeKind;
  key: string[];
  row: Row | null;
}

export type ApplyOutcome =
  | { status: 'saved'; changes: AppliedChange[] }
  | { status: 'conflict'; changeId: string; kind: ChangeKind; matched: number; current: Row | null; message: string }
  | { status: 'failed'; changeId: string | null; error: ErrorPayload };

export interface HistoryEntry {
  id: number;
  connectionId: string;
  sql: string;
  ranAt: number;
  durationMs: number | null;
  rows: number | null;
  error: string | null;
}

export interface SavedQuery {
  id: string;
  connectionId: string | null;
  name: string;
  sql: string;
  updatedAt: number;
}
