import type { Catalog, CatalogColumn, ForeignKey, Relation, RelationKind, Row, SavedConnection } from './types';

export function column(name: string, typeName: string, extra: Partial<CatalogColumn> = {}): CatalogColumn {
  return {
    name,
    num: 0,
    typeName,
    typeOid: 0,
    typeKind: 'base',
    notNull: false,
    defaultExpr: null,
    generated: false,
    identity: null,
    enumLabels: null,
    isPrimaryKey: false,
    ...extra,
  };
}

let oid = 16_000;

export function table(
  schema: string,
  name: string,
  columns: CatalogColumn[],
  options: { primaryKey?: string[]; kind?: RelationKind; foreignKeys?: ForeignKey[]; quotedName?: string } = {},
): Relation {
  const primaryKey = options.primaryKey ?? (columns.some((c) => c.name === 'id') ? ['id'] : []);
  const kind = options.kind ?? 'table';
  return {
    oid: ++oid,
    schema,
    name,
    ...(options.quotedName ? { quotedName: options.quotedName } : {}),
    kind,
    isPartition: false,
    columns: columns.map((c, i) => ({ ...c, num: i + 1, isPrimaryKey: primaryKey.includes(c.name) })),
    primaryKey,
    foreignKeys: options.foreignKeys ?? [],
    editable: (kind === 'table' || kind === 'partitioned') && primaryKey.length > 0,
    estimatedRows: null,
  };
}

export const ORDER_STATUSES = ['pending', 'paid', 'shipped', 'cancelled', 'refunded'];

export function sampleCatalog(): Catalog {
  const id = column('id', 'int8', { notNull: true, identity: 'byDefault' });
  const relations: Relation[] = [
    table('public', 'addresses', [id, column('customer_id', 'int8', { notNull: true }), column('line1', 'text'), column('city', 'text'), column('country', 'text')]),
    table('public', 'customers', [id, column('name', 'text', { notNull: true }), column('country', 'text'), column('email', 'text')]),
    table('public', 'inventory', [id, column('product_id', 'int8', { notNull: true }), column('quantity', 'int4', { notNull: true })]),
    table('public', 'order_items', [id, column('order_id', 'int8', { notNull: true }), column('product_id', 'int8', { notNull: true }), column('qty', 'int4'), column('price', 'numeric')]),
    table(
      'public',
      'orders',
      [
        id,
        column('customer_id', 'int8', { notNull: true }),
        column('status', 'order_status', { typeKind: 'enum', enumLabels: ORDER_STATUSES, notNull: true, defaultExpr: "'pending'::order_status" }),
        column('total', 'numeric'),
        column('placed_at', 'timestamptz', { notNull: true, defaultExpr: 'now()' }),
        column('note', 'text'),
      ],
      { foreignKeys: [{ name: 'orders_customer_id_fkey', columns: ['customer_id'], refSchema: 'public', refTable: 'customers', refColumns: ['id'] }] },
    ),
    table('public', 'products', [id, column('sku', 'text', { notNull: true }), column('name', 'text'), column('price', 'numeric')]),
    table('public', 'refunds', [id, column('order_id', 'int8', { notNull: true }), column('amount', 'numeric'), column('reason', 'text')]),
    table('public', 'shipments', [id, column('order_id', 'int8', { notNull: true }), column('carrier', 'text'), column('shipped_at', 'timestamptz')]),
    table('public', 'daily_sales', [column('day', 'date'), column('orders', 'int8'), column('revenue', 'numeric')], { kind: 'view', primaryKey: [] }),
    table('public', 'low_stock', [column('product_id', 'int8'), column('name', 'text'), column('quantity', 'int4')], { kind: 'view', primaryKey: [] }),
    table('billing', 'invoices', [id, column('customer_id', 'int8'), column('amount', 'numeric'), column('issued_at', 'timestamptz')]),
    table('billing', 'payments', [id, column('invoice_id', 'int8'), column('amount', 'numeric'), column('paid_at', 'timestamptz')]),
    table('audit', 'log', [id, column('at', 'timestamptz'), column('who', 'text'), column('what', 'text')]),
    table('public', 'Weird Table', [column('order', 'int4', { quoted: '"order"' }), column('Mixed Case', 'text', { quoted: '"Mixed Case"' })], { primaryKey: ['order'], quotedName: '"Weird Table"' }),
    table('pg_catalog', 'pg_class', [column('oid', 'oid'), column('relname', 'name'), column('relkind', 'char')], { primaryKey: [] }),
  ];
  return {
    database: 'shop',
    serverVersion: '17.2',
    schemas: [
      { name: 'audit', system: false },
      { name: 'billing', system: false },
      { name: 'pg_catalog', system: true },
      { name: 'public', system: false },
    ],
    relations,
    searchPath: ['public'],
    loadedAt: 0,
  };
}

export function bigCatalog(n: number): Catalog {
  const relations: Relation[] = [];
  for (let i = 1; i <= n; i++) {
    relations.push(
      table('public', `t${i}`, [
        column('id', 'int8', { notNull: true }),
        ...['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'status', 'created_at'].map((c) => column(c, 'text')),
      ]),
    );
  }
  return { database: 'big', serverVersion: '17.2', schemas: [{ name: 'public', system: false }], relations, searchPath: ['public'], loadedAt: 0 };
}

export function sampleConnection(overrides: Partial<SavedConnection> = {}): SavedConnection {
  return {
    id: 'conn-shop',
    name: 'shop',
    environment: 'production',
    config: { host: 'db.example.com', port: 5432, database: 'shop', user: 'app', sslMode: 'verify-full', sslRootCert: null, readOnly: false },
    hasPassword: true,
    sortOrder: 0,
    createdAt: 1_766_000_000_000,
    lastUsedAt: null,
    ...overrides,
  };
}

export const ORDER_ROWS: Row[] = [
  ['90412', '1187', 'paid', '128.50', '2026-12-22 21:58:03+07', null],
  ['90411', '2044', 'paid', '42.00', '2026-12-22 21:51:40+07', null],
  ['90410', '873', 'shipped', '315.20', '2026-12-22 21:44:19+07', 'Arrived damaged'],
  ['90409', '1562', 'shipped', '19.99', '2026-12-22 21:30:55+07', null],
  ['90408', '1187', 'shipped', '76.40', '2026-12-22 21:12:07+07', 'Gift wrap'],
  ['90407', '1', 'pending', '0.00', '2026-12-22 20:59:31+07', 'Test order'],
  ['90406', '2210', 'paid', '210.00', '2026-12-22 20:47:12+07', null],
  ['90405', '1904', 'shipped', '58.75', '2026-12-22 20:33:48+07', null],
  ['90404', '655', 'cancelled', '33.10', '2026-12-22 20:20:26+07', 'Customer request'],
  ['90403', '2044', 'paid', '149.00', '2026-12-22 19:58:02+07', null],
  ['90402', '1733', 'shipped', '24.60', '2026-12-22 19:41:37+07', null],
  ['90401', '980', 'shipped', '87.25', '2026-12-22 19:22:14+07', 'Leave at desk'],
  ['90400', '2118', 'paid', '12.80', '2026-12-22 19:05:50+07', null],
  ['90399', '1420', 'shipped', '402.00', '2026-12-22 18:49:09+07', null],
  ['90398', '873', 'shipped', '66.30', '2026-12-22 18:31:44+07', null],
  ['90397', '1675', 'paid', '91.00', '2026-12-22 18:14:20+07', null],
  ['90396', '2003', 'shipped', '37.45', '2026-12-22 17:56:33+07', null],
  ['90395', '1562', 'shipped', '118.90', '2026-12-22 17:40:11+07', 'Second parcel'],
  ['90394', '744', 'cancelled', '55.00', '2026-12-22 17:22:58+07', null],
  ['90393', '1311', 'shipped', '29.95', '2026-12-22 17:03:27+07', null],
];

export const TOP_CUSTOMERS: Row[] = [
  ['Dara Sok', 'KH', '14', '1,842.60'],
  ['Maya Lindqvist', 'SE', '11', '1,620.00'],
  ['Tom Okafor', 'NG', '9', '1,388.45'],
  ['Ines Duarte', 'PT', '12', '1,204.10'],
  ['Kenji Mori', 'JP', '7', '1,150.00'],
  ['Lucia Ferri', 'IT', '8', '986.75'],
  ['Sam Whitlock', 'GB', '10', '941.20'],
  ['Priya Nair', 'IN', '6', '902.00'],
  ['Oskar Weiss', 'DE', '5', '877.35'],
  ['Chan Rith', 'KH', '9', '812.90'],
];
