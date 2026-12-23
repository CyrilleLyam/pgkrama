import { describe, expect, it } from 'vitest';
import { bigCatalog, sampleCatalog } from '../api/fixtures';
import { completionsAt } from './completion';

const catalog = sampleCatalog();

function at(textWithCaret: string, explicit = false, cat = catalog) {
  const pos = textWithCaret.indexOf('|');
  const text = textWithCaret.replace('|', '');
  const result = completionsAt(text, pos, cat, explicit);
  return { text, pos, result, labels: result?.options.map((o) => o.label) ?? [] };
}

describe('columns through aliases (the design example)', () => {
  it('completes `o.st` from the FROM clause that comes after the caret', () => {
    const { result, labels, text, pos } = at('select o.id, o.st| from orders o');
    expect(labels).toEqual(['id', 'customer_id', 'status', 'total', 'placed_at', 'note']);
    expect(result!.hint).toBe('Columns of orders (o)');
    expect(text.slice(result!.from, pos)).toBe('st');
    const status = result!.options.find((o) => o.label === 'status')!;
    expect(status.detail).toBe('order_status');
    expect(result!.options.find((o) => o.label === 'id')!.detail).toBe('int8 · key');
  });

  it('works with a table name instead of an alias', () => {
    expect(at('select orders.| from orders').labels).toContain('status');
    expect(at('select orders.| from public.orders').labels).toContain('status');
  });

  it('works with AS, and with several tables and joins', () => {
    const sql = 'select c.|, o.id from customers as c join orders o on o.customer_id = c.id';
    expect(at(sql).labels).toEqual(['id', 'name', 'country', 'email']);
    expect(at('select * from customers c join orders o on o.| = c.id').labels).toContain('placed_at');
    expect(at('select * from customers c, orders o where c.| = 1').labels).toContain('email');
  });

  it('works in WHERE, ON, GROUP BY and ORDER BY too', () => {
    for (const clause of ['where o.|', 'order by o.|', 'group by o.|', 'having count(o.|']) {
      expect(at(`select 1 from orders o ${clause}`).labels, clause).toContain('status');
    }
  });

  it('knows the columns of tables joined by comma, in UPDATE and INSERT', () => {
    expect(at('update orders set |', true).labels).toContain('status');
    expect(at('update orders o set o.| = 1').labels).toContain('note');
    expect(at('insert into orders (|', true).labels).toContain('customer_id');
    expect(at('delete from orders o where o.|').labels).toContain('id');
  });

  it('ignores FROM inside function calls and IS DISTINCT FROM', () => {
    const sql = 'select extract(year from placed_at), x.| from orders x where a is distinct from b';
    expect(at(sql).labels).toContain('status');
  });
});

describe('columns without a qualifier', () => {
  it('offers the columns and the aliases of the tables in scope', () => {
    const { labels, result } = at('select | from orders o', true);
    expect(labels).toContain('status');
    expect(labels).toContain('o');
    expect(result!.options.find((o) => o.label === 'o')!.detail).toBe('alias of orders');
    expect(labels).not.toContain('email');
  });

  it('says which table a clashing name belongs to', () => {
    const { result } = at('select | from orders o, customers c', true);
    const ids = result!.options.filter((o) => o.label === 'id').map((o) => o.detail);
    expect(ids).toEqual(['int8 · key · o', 'int8 · key · c']);
  });

  it('stays quiet when nothing was typed and nothing was asked for', () => {
    expect(at('select | from orders o').result).toBeNull();
    expect(at('select * from orders o where |').result).toBeNull();
  });

  it('offers nothing when it knows no tables', () => {
    expect(at('select | ', true).result).toBeNull();
    expect(at('select x.| from nothing x').result).toBeNull();
  });
});

describe('tables', () => {
  it('completes after FROM, JOIN, a comma in a FROM list, INTO and UPDATE', () => {
    for (const sql of ['select * from ord|', 'select * from orders o join ord|', 'select * from customers c, ord|', 'insert into ord|', 'update ord|']) {
      const { labels } = at(sql);
      expect(labels, sql).toContain('orders');
      expect(labels, sql).toContain('order_items');
      expect(labels, sql).not.toContain('status');
    }
  });

  it('offers schemas, hides system schemas until asked, and keeps other schemas behind their name', () => {
    const { labels } = at('select * from |', true);
    expect(labels).toContain('billing');
    expect(labels).toContain('audit');
    expect(labels).not.toContain('pg_catalog');
    expect(labels).not.toContain('invoices');
    expect(at('select * from pg_|').labels).toContain('pg_catalog');
  });

  it('lists the tables of a schema after `schema.`', () => {
    const { labels, result } = at('select * from billing.|');
    expect(labels).toEqual(['invoices', 'payments']);
    expect(result!.hint).toBe('Tables in billing');
  });

  it('finds tables in other schemas by name, as schema.table', () => {
    const { result } = at('select * from inv|');
    const hit = result!.options.find((o) => o.label === 'billing.invoices')!;
    expect(hit.apply).toBe('billing.invoices');
  });

  it('completes columns of a table that is not in the FROM clause yet', () => {
    expect(at('select billing.invoices.| from billing.invoices').labels).toContain('issued_at');
    expect(at('select customers.| ').labels).toContain('email');
  });

  it('does not offer tables once the table and its alias are written', () => {
    const { labels } = at('select * from orders o |', true);
    expect(labels).not.toContain('customers');
  });

  it('offers WITH-query names', () => {
    const { result } = at('with recent as (select * from orders) select * from rec|');
    expect(result!.options.find((o) => o.label === 'recent')).toMatchObject({ detail: 'WITH query' });
    expect(at('with recent as (select 1) select r.| from recent r').result).toBeNull();
  });
});

describe('quoting', () => {
  it('inserts quoted identifiers where the name needs them', () => {
    const cols = at('select w.| from "Weird Table" w').result!;
    expect(cols.options.find((o) => o.label === 'order')!.apply).toBe('"order"');
    expect(cols.options.find((o) => o.label === 'Mixed Case')!.apply).toBe('"Mixed Case"');
    expect(cols.hint).toBe('Columns of Weird Table (w)');
    const tables = at('select * from Wei|').result!;
    expect(tables.options.find((o) => o.label === 'Weird Table')!.apply).toBe('"Weird Table"');
    expect(at('select * from billing.|').result!.options[0]!.apply).toBeUndefined();
  });

  it('matches unquoted names case-insensitively, and quoted names exactly', () => {
    expect(at('select O.| from ORDERS O').labels).toContain('status');
    expect(at('select o.| from "orders" o').labels).toContain('status');
    expect(at('select o.| from "Orders" o').result).toBeNull();
  });
});

describe('where it stays out of the way', () => {
  it('offers nothing inside strings or comments', () => {
    expect(at("select 'o.|' from orders o").result).toBeNull();
    expect(at("select 'abc|").result).toBeNull();
    expect(at('select 1 -- o.|\nfrom orders o').result).toBeNull();
    expect(at('select /* o.| */ 1 from orders o').result).toBeNull();
    expect(at('select $$ o.| $$ from orders o').result).toBeNull();
  });

  it('works again right after a string or comment closes', () => {
    expect(at("select 'x', o.| from orders o").labels).toContain('status');
    expect(at('select /* c */ o.| from orders o').labels).toContain('status');
    expect(at('select 1 -- c\n, o.| from orders o').labels).toContain('status');
  });

  it('only looks at the statement the caret is in', () => {
    const sql = 'select 1 from customers c; select o.| from orders o; select * from products p';
    expect(at(sql).labels).toEqual(['id', 'customer_id', 'status', 'total', 'placed_at', 'note']);
    expect(at('select 1 from customers c; select c.| from orders o').result).toBeNull();
  });

  it('does nothing without a catalog', () => {
    expect(completionsAt('select o. from orders o', 9, null)).toBeNull();
  });
});

describe('on a database with a thousand tables', () => {
  const big = bigCatalog(1000);

  it('completes aliased columns quickly', () => {
    at('select t1.id from t1', false, big);
    const started = performance.now();
    let result;
    for (let i = 0; i < 20; i++) result = at('select a.st| from t500 a join t501 b on b.id = a.id', false, big);
    const perCall = (performance.now() - started) / 20;
    expect(result!.labels).toEqual(['id', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'status', 'created_at']);
    expect(perCall).toBeLessThan(15);
  });

  it('lists tables quickly too', () => {
    const { labels } = at('select * from t|', false, big);
    expect(labels.filter((l) => /^t\d+$/.test(l))).toHaveLength(1000);
    expect(labels).toContain('public');
    const started = performance.now();
    for (let i = 0; i < 20; i++) at('select * from t|', false, big);
    expect((performance.now() - started) / 20).toBeLessThan(15);
  });
});
