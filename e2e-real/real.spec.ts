import { type Page, expect, test } from '@playwright/test';

const SHOTS = 'test-results-real/screens';
const BRIDGE = 'http://127.0.0.1:4310';
const START = `/?bridge=${BRIDGE}`;

const pg = Object.fromEntries(
  (process.env.PGKRAMA_TEST_PG ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((pair) => pair.split(/=(.*)/s).slice(0, 2) as [string, string]),
) as Record<string, string>;

test.skip(!pg.port, 'set PGKRAMA_TEST_PG (see scripts/test-db.sh)');

test.beforeEach(async ({ request }) => {
  await request.post(`${BRIDGE}/rpc/reset`, { data: {} });
});
test.afterEach(async ({ request }) => {
  await request.post(`${BRIDGE}/rpc/reset`, { data: {} });
});

let counter = 0;
const unique = (prefix: string) => `${prefix}_${Date.now().toString(36)}${++counter}`;

async function openForm(page: Page) {
  await page.goto(START);
  await page.getByRole('button', { name: 'New connection…' }).click();
  return page.getByRole('dialog', { name: 'New connection' });
}

async function fillForm(page: Page, name: string, overrides: { password?: string; readOnly?: boolean } = {}) {
  const dialog = page.getByRole('dialog', { name: 'New connection' });
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  await dialog.getByLabel('Host', { exact: true }).fill(pg.host ?? '127.0.0.1');
  await dialog.getByLabel('Port', { exact: true }).fill(pg.port!);
  await dialog.getByLabel('Database', { exact: true }).fill(pg.dbname ?? 'postgres');
  await dialog.getByLabel('User', { exact: true }).fill(pg.user ?? 'postgres');
  await dialog.getByLabel('Password', { exact: true }).fill(overrides.password ?? pg.password ?? '');
  if (overrides.readOnly) await dialog.locator('input[type="checkbox"]').check();
  return dialog;
}

async function connect(page: Page, name = unique('real')) {
  const dialog = await openForm(page);
  await fillForm(page, name);
  await dialog.getByRole('button', { name: 'Save and connect' }).click();
  await expect(page.locator('.conn-button')).toContainText(name);
  return name;
}

const editor = (page: Page) => page.locator('.cm-content');

async function run(page: Page, sql: string, mode: 'statement' | 'all' = 'statement') {
  await editor(page).click();
  await page.keyboard.press('Meta+a');
  await page.keyboard.insertText(sql);
  await page.keyboard.press(mode === 'all' ? 'Meta+Shift+Enter' : 'Meta+Enter');
}

async function runOk(page: Page, sql: string, mode: 'statement' | 'all' = 'all') {
  await run(page, sql, mode);
  await expect(page.getByRole('button', { name: /^Run statement/ })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('alert')).toHaveCount(0);
}

async function scalar(page: Page, sql: string): Promise<string> {
  await page.keyboard.press('Meta+t');
  await run(page, sql);
  const cell = page.getByRole('grid', { name: 'Query result' }).locator('.grid-row [data-col="0"]').first();
  await expect(cell).toBeVisible();
  const value = (await cell.textContent()) ?? '';
  await page.keyboard.press('Meta+w');
  return value;
}

async function chooseSchema(page: Page, schema: string) {
  await page.getByRole('navigation', { name: 'Schema browser' }).getByLabel('Schema').selectOption(schema);
}

async function makeItems(page: Page, schema: string, rows = 30) {
  await runOk(
    page,
    `create schema ${schema}; create table ${schema}.items (id int primary key, name text, qty int, flag bool, note text); ` +
      `insert into ${schema}.items select g, 'item ' || g, g * 10, null, case when g % 2 = 0 then 'even' end from generate_series(1, ${rows}) g`,
  );
}

const cellOf = (page: Page, id: string, col: number) =>
  page.locator('.grid-row', { has: page.locator('.grid-cell.rn + .grid-cell', { hasText: new RegExp(`^${id}$`) }) }).locator(`[data-col="${col}"]`);

test('connects through the form; the password never comes back to the page', async ({ page }) => {
  const bodies: string[] = [];
  page.on('response', async (response) => {
    if (response.url().includes('/rpc/') || response.url().includes('/stream/')) bodies.push(await response.text().catch(() => ''));
  });

  const name = unique('form');
  const dialog = await openForm(page);
  await fillForm(page, name);
  await dialog.getByRole('button', { name: 'Test connection' }).click();
  await expect(dialog.getByRole('status')).toContainText(/Connected: PostgreSQL 1[5-9]/);
  await expect(dialog.getByRole('status')).toContainText('not encrypted');
  await dialog.getByRole('button', { name: 'Save and connect' }).click();

  await expect(page.locator('.conn-button')).toContainText(name);
  await expect(page.getByRole('navigation', { name: 'Schema browser' }).getByLabel('Schema')).toHaveValue('public');
  await page.screenshot({ path: `${SHOTS}/connected.png` });

  await page.reload();
  const card = page.locator('.conn-card', { hasText: name });
  await expect(card).toBeVisible();
  const password = pg.password ?? '';
  if (password) {
    expect(await page.content()).not.toContain(password);
    for (const body of bodies) expect(body).not.toContain(password);
  }
  expect(bodies.some((b) => b.includes('"hasPassword":true'))).toBe(true);
});

test('a wrong password is explained by the server, and nothing is saved', async ({ page }) => {
  const dialog = await openForm(page);
  await fillForm(page, unique('wrong'), { password: 'definitely-wrong' });
  await dialog.getByRole('button', { name: 'Test connection' }).click();
  await expect(dialog.getByRole('alert')).toContainText('password authentication failed');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('.conn-card', { hasText: /wrong_/ })).toHaveCount(0);
});

test('values reach the grid exactly as the server prints them', async ({ page }) => {
  await connect(page);
  await run(page, "select 9007199254740993::int8 as big, 1.10::numeric(5,2) as price, null::text as nothing, ''::text as empty, 'é😀'::text as text, true as flag");
  const row = page.getByRole('grid', { name: 'Query result' }).locator('.grid-row').first();
  await expect(row.locator('[data-col="0"]')).toHaveText('9007199254740993');
  await expect(row.locator('[data-col="1"]')).toHaveText('1.10');
  await expect(row.locator('[data-col="2"] .null')).toHaveText('NULL');
  await expect(row.locator('[data-col="3"]')).toHaveText('');
  await expect(row.locator('[data-col="3"] .null')).toHaveCount(0);
  await expect(row.locator('[data-col="4"]')).toHaveText('é😀');
  await expect(row.locator('[data-col="5"]')).toHaveText('t');
  await expect(page.getByRole('grid', { name: 'Query result' }).getByRole('columnheader', { name: /^big/ })).toBeVisible();
});

test('DDL refreshes the schema browser, and the editor completes aliases from the real catalog', async ({ page }) => {
  await connect(page);
  const schema = unique('ddl');
  await makeItems(page, schema, 5);

  await chooseSchema(page, schema);
  await expect(page.getByRole('navigation', { name: 'Schema browser' }).getByRole('button', { name: 'items', exact: true })).toBeVisible();

  await editor(page).click();
  await page.keyboard.press('Meta+a');
  await page.keyboard.type(`select i. from ${schema}.items i`);
  for (let i = 0; i < ` from ${schema}.items i`.length; i++) await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('na');
  const popup = page.locator('.cm-tooltip-autocomplete');
  await expect(popup).toBeVisible();
  await expect(popup.locator('li[aria-selected="true"]')).toContainText('name');
  await expect(popup.locator('li[aria-selected="true"] .cm-completionDetail')).toHaveText('text');
  await page.keyboard.press('Tab');
  await expect(editor(page)).toContainText(`select i.name from ${schema}.items i`);

  await runOk(page, `drop schema ${schema} cascade`);
});

test('edits real rows: review the SQL, save, and the database really changed', async ({ page }) => {
  await connect(page);
  const schema = unique('edit');
  await makeItems(page, schema);
  await chooseSchema(page, schema);
  await page.getByRole('navigation', { name: 'Schema browser' }).getByRole('button', { name: 'items', exact: true }).click();
  const grid = page.getByRole('grid', { name: `${schema}.items` });
  await expect(grid).toBeVisible();
  await expect(page.locator('.statusbar')).toContainText('30 rows loaded');

  await cellOf(page, '3', 1).dblclick();
  await grid.getByLabel('name').fill("renamed 'quoted'");
  await grid.getByLabel('name').press('Enter');
  await cellOf(page, '4', 3).dblclick();
  await grid.getByLabel('flag').selectOption('true');
  await cellOf(page, '9', 0).click();
  await page.keyboard.press('Delete');
  await page.keyboard.press('Meta+i');
  await grid.locator('.grid-row.added [data-col="0"]').dblclick();
  await grid.getByLabel('id').fill('100');
  await grid.getByLabel('id').press('Enter');
  await grid.locator('.grid-row.added [data-col="1"]').dblclick();
  await grid.getByLabel('name').fill('brand new');
  await grid.getByLabel('name').press('Enter');

  await page.getByRole('button', { name: /Review 4 changes/ }).click();
  const dialog = page.getByRole('dialog', { name: /Review changes/ });
  await expect(dialog.locator('.env')).toHaveCount(0);
  const sections = dialog.locator('.review-section');
  await expect(sections.nth(0).locator('pre.sql')).toContainText(`update ${schema}.items set name = E'renamed ''quoted'''`.replace("E'", "'"));
  await expect(sections.nth(0).locator('pre.sql')).toContainText("name::text is not distinct from 'item 3'");
  await expect(sections.nth(1).locator('pre.sql')).toContainText("set flag = 'true'");
  await expect(sections.nth(1).locator('pre.sql')).toContainText('flag is null');
  await expect(sections.nth(2).locator('pre.sql')).toContainText(`delete from ${schema}.items where id = 9;`);
  await expect(sections.nth(3).locator('pre.sql')).toContainText(`insert into ${schema}.items (id, name)`);
  await page.screenshot({ path: `${SHOTS}/review.png` });
  await dialog.getByRole('button', { name: 'Save 4 changes' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved 4 changes' })).toBeVisible();

  await expect(cellOf(page, '3', 1)).toHaveText("renamed 'quoted'");
  await expect(cellOf(page, '4', 3)).toHaveText('t');
  await expect(cellOf(page, '9', 0)).toHaveCount(0);
  await expect(cellOf(page, '100', 1)).toHaveText('brand new');

  expect(await scalar(page, `select name from ${schema}.items where id = 3`)).toBe("renamed 'quoted'");
  expect(await scalar(page, `select count(*) from ${schema}.items`)).toBe('30');
  expect(await scalar(page, `select count(*) from ${schema}.items where id = 9`)).toBe('0');

  await page.getByRole('tab', { name: /Query/ }).first().click();
  await page.getByRole('button', { name: 'History' }).click();
  await expect(page.getByRole('dialog', { name: 'Query history' })).toContainText('update ' + schema);
  await page.keyboard.press('Escape');

  await page.getByRole('tab', { name: /Query/ }).first().click();
  await runOk(page, `drop schema ${schema} cascade`);
});

test('a change made behind your back is a conflict; rebasing is a deliberate choice', async ({ page }) => {
  await connect(page);
  const schema = unique('conflict');
  await makeItems(page, schema, 10);
  await chooseSchema(page, schema);
  await page.getByRole('navigation', { name: 'Schema browser' }).getByRole('button', { name: 'items', exact: true }).click();
  const grid = page.getByRole('grid', { name: `${schema}.items` });
  await expect(grid).toBeVisible();

  await cellOf(page, '5', 2).dblclick();
  await grid.getByLabel('qty').fill('555');
  await grid.getByLabel('qty').press('Enter');

  await page.getByRole('tab', { name: 'Query 1' }).click();
  await runOk(page, `update ${schema}.items set qty = 999 where id = 5`);
  await page.getByRole('tab', { name: 'items' }).click();

  await page.getByRole('button', { name: /Review 1 change/ }).click();
  const dialog = page.getByRole('dialog', { name: /Review changes/ });
  await dialog.getByRole('button', { name: /Save 1 change/ }).click();
  const problem = dialog.getByRole('alert');
  await expect(problem).toContainText('Nothing was saved');
  const row = problem.locator('tbody tr');
  await expect(row.locator('td').nth(1)).toHaveText('50');
  await expect(row.locator('td').nth(2)).toHaveText('999');
  await expect(row.locator('td').nth(3)).toHaveText('555');
  await page.screenshot({ path: `${SHOTS}/conflict.png` });

  await dialog.getByRole('button', { name: 'Keep editing' }).click();
  expect(await scalar(page, `select qty from ${schema}.items where id = 5`)).toBe('999');

  await page.getByRole('tab', { name: 'items' }).click();
  await page.keyboard.press('Meta+s');
  await dialog.getByRole('button', { name: /Save 1 change/ }).click();
  await expect(dialog.getByRole('alert')).toContainText('Nothing was saved');

  await dialog.getByRole('button', { name: 'Use the current row as the starting point' }).click();
  await expect(dialog.locator('pre.sql')).toContainText("qty::text is not distinct from '999'");
  await dialog.getByRole('button', { name: /Save 1 change/ }).click();
  await expect(dialog).toBeHidden();
  expect(await scalar(page, `select qty from ${schema}.items where id = 5`)).toBe('555');

  await page.getByRole('tab', { name: 'Query 1' }).click();
  await runOk(page, `drop schema ${schema} cascade`);
});

test('a constraint violation names the problem and saves nothing', async ({ page }) => {
  await connect(page);
  const schema = unique('constraint');
  await makeItems(page, schema, 5);
  await chooseSchema(page, schema);
  await page.getByRole('navigation', { name: 'Schema browser' }).getByRole('button', { name: 'items', exact: true }).click();
  const grid = page.getByRole('grid', { name: `${schema}.items` });

  await page.keyboard.press('Meta+i');
  await grid.locator('.grid-row.added [data-col="0"]').dblclick();
  await grid.getByLabel('id').fill('3');
  await grid.getByLabel('id').press('Enter');
  await page.getByRole('button', { name: /Review 1 change/ }).click();
  const dialog = page.getByRole('dialog', { name: /Review changes/ });
  await dialog.getByRole('button', { name: /Save 1 change/ }).click();
  await expect(dialog.getByRole('alert')).toContainText('duplicate key value violates unique constraint');
  await expect(dialog.getByRole('alert')).toContainText('SQLSTATE 23505');
  await dialog.getByRole('button', { name: 'Keep editing' }).click();

  await page.getByRole('tab', { name: 'Query 1' }).click();
  await runOk(page, `drop schema ${schema} cascade`);
});

test('a syntax error is marked where the server says it is, even after emoji', async ({ page }) => {
  await connect(page);
  await run(page, "select '😀😀'; selec 2", 'all');
  await expect(page.getByRole('alert')).toContainText('syntax error at or near "selec"');
  await expect(page.getByRole('alert')).toContainText('SQLSTATE 42601');
  await expect(page.locator('.cm-error-mark')).toHaveText('selec');
  await expect(page.locator('.chip').first()).toBeVisible();
});

test('only the statement at the cursor runs, with a real transaction status', async ({ page }) => {
  await connect(page);
  await editor(page).click();
  await page.keyboard.press('Meta+a');
  await page.keyboard.insertText("begin;\nselect 'a;b' as x;\ncreate temp table t as select 1;");
  await page.keyboard.press('Meta+ArrowUp');
  await page.keyboard.press('Meta+Enter');
  await expect(page.locator('.statusbar')).toContainText('Transaction open');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Meta+Enter');
  await expect(page.getByRole('grid', { name: 'Query result' }).locator('[data-col="0"]').first()).toHaveText('a;b');
  await expect(page.locator('.statusbar')).toContainText('Transaction open');
  await run(page, 'rollback');
  await expect(page.locator('.statusbar')).toContainText('No open transaction');
});

test('a failed statement inside a transaction is reported as aborted', async ({ page }) => {
  await connect(page);
  await run(page, 'begin');
  await expect(page.locator('.statusbar')).toContainText('Transaction open');
  await run(page, 'select 1/0');
  await expect(page.getByRole('alert')).toContainText('division by zero');
  await expect(page.locator('.statusbar')).toContainText('Transaction aborted');
  await run(page, 'rollback');
  await expect(page.locator('.statusbar')).toContainText('No open transaction');
});

test('a running statement is cancelled on the server', async ({ page }) => {
  await connect(page);
  await run(page, 'select pg_sleep(60)');
  const cancel = page.getByRole('button', { name: /^Cancel/ });
  await expect(cancel).toBeVisible();
  const started = Date.now();
  await cancel.click();
  await expect(page.getByRole('alert')).toContainText('canceling statement due to user request');
  expect(Date.now() - started).toBeLessThan(5000);
  await expect(page.getByRole('button', { name: /^Run statement/ })).toBeVisible();
  await run(page, 'select 42');
  await expect(page.getByRole('grid', { name: 'Query result' }).locator('[data-col="0"]').first()).toHaveText('42');
  await expect(page.locator('.statusbar')).toContainText('No open transaction');
});

test('a million rows stream into the grid and scroll without stalling', async ({ page, browserName }) => {
  test.setTimeout(240_000);
  await connect(page);
  const started = Date.now();
  await run(page, 'select g as id, md5(g::text) as hash, (g::numeric / 7)::numeric(20,6) as ratio from generate_series(1, 1000000) g');
  const grid = page.getByRole('grid', { name: 'Query result' });
  await expect(grid.locator('.grid-row').first()).toBeVisible();
  const firstRows = Date.now() - started;
  await expect(page.locator('.result-head')).toContainText('rows shown so far');

  const stats = await page.evaluate(async () => {
    const scroller = document.querySelector('.grid') as HTMLElement;
    let worst = 0;
    let last = performance.now();
    let live = true;
    const tick = () => {
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
      if (live) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    const begun = performance.now();
    for (let i = 0; i < 20000; i++) {
      scroller.scrollTop = scroller.scrollHeight;
      await new Promise((r) => setTimeout(r, 10));
      if (/1,000,000 rows shown(?! so far)/.test(document.querySelector('.result-head')?.textContent ?? '')) break;
    }
    live = false;
    return { worst: Math.round(worst), seconds: Math.round((performance.now() - begun) / 100) / 10, head: document.querySelector('.result-head')?.textContent ?? '' };
  });
  console.log(`[${browserName}] REAL 1M rows: first rows after ${firstRows} ms, all loaded in ${stats.seconds} s while scrolling, worst frame gap ${stats.worst} ms`);
  expect(stats.head).toContain('1,000,000 rows shown');
  expect(stats.worst).toBeLessThan(250);
  expect(await grid.locator('.grid-row').count()).toBeLessThan(80);
  await expect(page.locator('.statusbar')).toContainText('No open transaction');
});

test('a read-only connection refuses edits in the UI as well as on the server', async ({ page }) => {
  const dialog = await openForm(page);
  const name = unique('readonly');
  await fillForm(page, name, { readOnly: true });
  await dialog.getByRole('button', { name: 'Save and connect' }).click();
  await expect(page.locator('.conn-button')).toContainText('read-only');

  await runOk(page, 'select 1');
  const schema = unique('ro');
  await run(page, `create schema ${schema}`);
  await expect(page.getByRole('alert')).toContainText('read-only transaction');

  await page.getByRole('navigation', { name: 'Schema browser' }).getByLabel('Schema').selectOption('pg_catalog');
  await page.getByRole('navigation', { name: 'Schema browser' }).getByRole('button', { name: 'pg_class', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'This connection is read-only' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Add row/ })).toHaveCount(0);
});

test('tables without a primary key stay read-only', async ({ page }) => {
  await connect(page);
  const schema = unique('nokey');
  await runOk(page, `create schema ${schema}; create table ${schema}.loose (a int, b text); insert into ${schema}.loose values (1, 'x'), (1, 'x')`);
  await chooseSchema(page, schema);
  await page.getByRole('navigation', { name: 'Schema browser' }).getByRole('button', { name: 'loose', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'no primary key' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Add row/ })).toHaveCount(0);
  await cellOf(page, '1', 1).first().dblclick({ trial: false }).catch(() => undefined);
  await expect(page.locator('.cell-editor')).toHaveCount(0);

  await page.getByRole('tab', { name: 'Query 1' }).click();
  await runOk(page, `drop schema ${schema} cascade`);
});
