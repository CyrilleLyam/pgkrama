import { type Page, expect, test } from '@playwright/test';

const SHOTS = 'test-results/screens';

async function connect(page: Page, name = 'shop') {
  await page.goto('/');
  await page.locator('.conn-card', { hasText: name }).getByRole('button', { name: 'Connect' }).click();
  await expect(page.locator('.conn-button')).toContainText(name);
}

async function openOrders(page: Page) {
  await page.getByRole('navigation', { name: 'Schema browser' }).getByRole('button', { name: 'orders', exact: true }).click();
  await expect(page.getByRole('grid', { name: 'public.orders' })).toBeVisible();
  await expect(page.locator('.grid-row')).not.toHaveCount(0);
}

const cellEditor = (page: Page, label: string) => page.getByRole('grid', { name: 'public.orders' }).getByLabel(label);

const cell = (page: Page, id: string, col: number) =>
  page.locator('.grid-row', { has: page.locator('.grid-cell.rn + .grid-cell', { hasText: new RegExp(`^${id}$`) }) }).locator(`[data-col="${col}"]`);

test('connects and lists the database', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'pgkrama' })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/01-welcome.png` });

  await page.locator('.conn-card', { hasText: 'shop' }).getByRole('button', { name: 'Connect' }).click();
  const toolbar = page.locator('.toolbar');
  await expect(toolbar.locator('.env.production')).toHaveText('Production');
  await expect(toolbar).toContainText('shop');
  await expect(toolbar).toContainText('db.example.com, Postgres 17');

  const sidebar = page.getByRole('navigation', { name: 'Schema browser' });
  for (const name of ['addresses', 'customers', 'inventory', 'order_items', 'orders', 'products', 'refunds', 'shipments']) {
    await expect(sidebar.getByRole('button', { name, exact: true })).toBeVisible();
  }
  for (const view of ['daily_sales', 'low_stock']) await expect(sidebar.getByRole('button', { name: view })).toBeVisible();
  await expect(sidebar.getByLabel('Schema')).toHaveValue('public');
});

test('a failed connection says why and stays on the welcome screen', async ({ page }) => {
  await page.goto('/');
  await page.locator('.conn-card', { hasText: 'unreachable' }).getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByRole('alert')).toContainText('Could not connect');
  await expect(page.getByRole('alert')).toContainText('unreachable.invalid');
  await expect(page.locator('.conn-card')).toHaveCount(3);
});

test('opens a table, stages an edit, a delete and a new row, and shows them as the design does', async ({ page }) => {
  await connect(page);
  await openOrders(page);
  await expect(page.getByRole('tab', { name: /orders/ })).toBeVisible();
  await expect(page.locator('.statusbar')).toContainText('20 rows loaded');

  const status = cell(page, '90410', 2);
  await status.dblclick();
  await cellEditor(page, 'status').selectOption('refunded');
  await expect(status).toHaveClass(/edited/);
  await expect(status).toHaveText('refunded');
  await expect(page.getByRole('tab', { name: /orders/ })).toContainText('1 edit');

  await cell(page, '90407', 0).click();
  await page.keyboard.press('Delete');
  await expect(page.locator('.grid-row.deleted')).toHaveCount(1);

  await page.keyboard.press('Meta+i');
  await expect(page.locator('.grid-row.added')).toHaveCount(1);
  const added = page.locator('.grid-row.added');
  await added.locator('[data-col="1"]').dblclick();
  await cellEditor(page, 'customer_id').fill('2291');
  await page.keyboard.press('Enter');
  await expect(added.locator('[data-col="1"]')).toHaveText('2291');
  await expect(added.locator('[data-col="0"] .default')).toHaveText('default');
  await expect(added.locator('[data-col="4"] .default')).toHaveText('now()');

  await expect(page.locator('.statusbar')).toContainText('1 added');
  await expect(page.locator('.statusbar')).toContainText('1 edited');
  await expect(page.locator('.statusbar')).toContainText('1 deleted');
  await expect(page.getByRole('button', { name: /Review 3 changes/ })).toBeEnabled();
  await page.screenshot({ path: `${SHOTS}/02-table-with-staged-changes.png` });
});

test('reviews the exact SQL and saves to production', async ({ page }) => {
  await connect(page);
  await openOrders(page);
  await cell(page, '90410', 2).dblclick();
  await cellEditor(page, 'status').selectOption('refunded');
  await cell(page, '90407', 0).click();
  await page.keyboard.press('Delete');

  await page.getByRole('button', { name: /Review 2 changes/ }).click();
  const dialog = page.getByRole('dialog', { name: /Review changes/ });
  await expect(dialog.getByRole('heading', { level: 1 })).toHaveText('Review 2 changes to orders');
  await expect(dialog.locator('.env.production')).toBeVisible();
  await expect(dialog).toContainText('shop, db.example.com');
  const sections = dialog.locator('.review-section');
  await expect(sections.nth(0)).toContainText('Edit row 90410');
  await expect(sections.nth(0)).toContainText('status: shipped to refunded');
  await expect(sections.nth(0).locator('pre.sql')).toContainText("update public.orders set status = 'refunded'");
  await expect(sections.nth(0).locator('pre.sql')).toContainText("where id = 90410 and status::text is not distinct from 'shipped';");
  await expect(sections.nth(1)).toContainText('Delete row 90407');
  await expect(sections.nth(1).locator('pre.sql')).toContainText('delete from public.orders where id = 90407;');
  await expect(dialog).toContainText('Each edit or delete must match exactly one row');
  await page.screenshot({ path: `${SHOTS}/03-review.png` });

  await sections.nth(1).getByRole('button', { name: 'Drop this change' }).click();
  await expect(dialog.getByRole('heading', { level: 1 })).toHaveText('Review 1 change to orders');

  const save = dialog.getByRole('button', { name: 'Save 1 change to production' });
  await expect(save).toHaveClass(/danger/);
  await save.click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved 1 change' })).toBeVisible();
  await expect(dialog).toBeHidden();
  await expect(cell(page, '90410', 2)).toHaveText('refunded');
  await expect(cell(page, '90410', 2)).not.toHaveClass(/edited/);
  await expect(page.locator('.grid-row.deleted')).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /orders/ })).not.toContainText('edit');
});

test('a change made behind your back is a conflict, not an overwrite', async ({ page }) => {
  await connect(page);
  await openOrders(page);
  await cell(page, '90410', 2).dblclick();
  await cellEditor(page, 'status').selectOption('refunded');

  await page.evaluate(() => (window as unknown as { __mock: { setOrderCell(i: string, c: string, v: string): void } }).__mock.setOrderCell('90410', 'status', 'cancelled'));

  await page.getByRole('button', { name: /Review 1 change/ }).click();
  const dialog = page.getByRole('dialog', { name: /Review changes/ });
  await dialog.getByRole('button', { name: /Save 1 change/ }).click();

  const problem = dialog.getByRole('alert');
  await expect(problem).toContainText('Nothing was saved');
  await expect(problem).toContainText('changed by someone else');
  const row = problem.locator('tbody tr');
  await expect(row).toContainText('status');
  await expect(row.locator('td').nth(1)).toHaveText('shipped');
  await expect(row.locator('td').nth(2)).toHaveText('cancelled');
  await expect(row.locator('td').nth(3)).toHaveText('refunded');
  await expect(dialog.getByRole('button', { name: /Save 1 change/ })).toBeDisabled();
  await page.screenshot({ path: `${SHOTS}/04-conflict.png` });

  await problem.getByRole('button', { name: 'Use the current row as the starting point' }).click();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(dialog.locator('pre.sql')).toContainText("is not distinct from 'cancelled'");
  await dialog.getByRole('button', { name: /Save 1 change/ }).click();
  await expect(dialog).toBeHidden();
  await expect(cell(page, '90410', 2)).toHaveText('refunded');
});

test('keyboard: space toggles the details, delete marks a row, escape leaves the editor', async ({ page }) => {
  await connect(page);
  await openOrders(page);
  await cell(page, '90410', 3).click();

  const details = page.getByRole('complementary', { name: 'Selected row' });
  await expect(details.getByRole('heading')).toHaveText('orders 90410');
  await expect(details.getByLabel('id, primary key')).toHaveAttribute('readonly', '');
  await expect(details.getByLabel('status')).toHaveValue('shipped');
  await expect(details.getByRole('button', { name: 'Open customer 873' })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/05-details.png` });

  await page.keyboard.press(' ');
  await expect(details).toBeHidden();
  await page.keyboard.press(' ');
  await expect(details).toBeVisible();

  await details.getByLabel('note').fill('Refund issued');
  await details.getByLabel('note').blur();
  await expect(details.locator('.was')).toContainText('Arrived damaged');
  await expect(cell(page, '90410', 5)).toHaveClass(/edited/);
  await details.getByRole('button', { name: 'Revert' }).click();
  await expect(cell(page, '90410', 5)).not.toHaveClass(/edited/);

  await cell(page, '90410', 5).dblclick();
  await cellEditor(page, 'note').fill('typed but cancelled');
  await page.keyboard.press('Escape');
  await expect(cell(page, '90410', 5)).toHaveText('Arrived damaged');
  await expect(page.getByRole('tab', { name: /orders/ })).not.toContainText('edit');

  await cell(page, '90410', 0).dblclick();
  await expect(page.getByRole('status').filter({ hasText: 'primary key' })).toBeVisible();
});

test('a foreign key opens the referenced row, filtered', async ({ page }) => {
  await connect(page);
  await openOrders(page);
  await cell(page, '90410', 1).click();
  await page.getByRole('complementary', { name: 'Selected row' }).getByRole('button', { name: 'Open customer 873' }).click();
  await expect(page.getByRole('grid', { name: 'public.customers' })).toBeVisible();
  await expect(page.getByLabel('Filter column')).toHaveValue('id');
  await expect(page.getByLabel('Filter value')).toHaveValue('873');
  await expect(page.getByRole('tab', { name: 'customers' })).toHaveAttribute('aria-selected', 'true');
});

test('filters and sorts through the filter bar and the column headers', async ({ page }) => {
  await connect(page);
  await openOrders(page);
  await page.getByLabel('Filter column').selectOption('status');
  await page.getByLabel('Filter value').fill('cancelled');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.locator('.grid-row')).toHaveCount(2);
  await expect(page.locator('.statusbar')).toContainText('2 rows loaded');

  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.locator('.statusbar')).toContainText('20 rows loaded');

  await page.getByRole('columnheader', { name: /^total/ }).click();
  await expect(page.getByRole('columnheader', { name: /^total/ })).toHaveAttribute('aria-sort', 'ascending');
  await expect(page.locator('.grid-row[data-row="0"] [data-col="3"]')).toHaveText('0.00');
  await page.getByRole('columnheader', { name: /^total/ }).click();
  await expect(page.locator('.grid-row[data-row="0"] [data-col="3"]')).toHaveText('402.00');
});

test('runs a query, shows the result, and reports a syntax error where it is', async ({ page }) => {
  await connect(page);
  const editor = page.locator('.cm-content');
  await editor.click();
  await page.keyboard.type('select c.name, c.country from customers c;');
  await page.keyboard.press('Meta+Enter');
  const grid = page.getByRole('grid', { name: 'Query result' });
  await expect(grid.locator('.grid-row')).toHaveCount(10);
  await expect(page.locator('.result-head')).toContainText('Statement 1, 10 rows shown');
  await expect(page.locator('.statusbar')).toContainText('No open transaction');
  await expect(page.locator('.statusbar')).toContainText('Read-only. This result is computed');
  await expect(grid.getByRole('columnheader', { name: 'country' })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/06-query.png` });

  await editor.click();
  await page.keyboard.press('Meta+a');
  await page.keyboard.type('selec 1');
  await page.keyboard.press('Meta+Enter');
  await expect(page.getByRole('alert')).toContainText('syntax error at or near "selec"');
  await expect(page.getByRole('alert')).toContainText('SQLSTATE 42601');
  await expect(page.locator('.cm-error-mark')).toHaveText('selec');
  await page.keyboard.type(' ');
  await expect(page.locator('.cm-error-mark')).toHaveCount(0);
});

test('only the statement at the cursor runs', async ({ page }) => {
  await connect(page);
  await page.locator('.cm-content').click();
  await page.keyboard.type("begin;\nselect 1;\nselect * from customers;");
  await page.keyboard.press('Meta+Enter');
  await expect(page.locator('.result-head')).toContainText('Statement 1, 10 rows shown');
  await page.keyboard.press('Meta+ArrowUp');
  await page.keyboard.press('Meta+Enter');
  await expect(page.locator('.statusbar')).toContainText('Transaction open');
});

test('autocomplete knows aliases, and finds columns even though FROM comes after the caret', async ({ page }) => {
  await connect(page);
  await page.locator('.cm-content').click();
  await page.keyboard.type('select o.');
  await page.keyboard.type(' from orders o');
  for (let i = 0; i < ' from orders o'.length; i++) await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('st');

  const popup = page.locator('.cm-tooltip-autocomplete');
  await expect(popup).toBeVisible();
  await expect(popup.locator('li[aria-selected="true"]')).toContainText('status');
  await expect(popup.locator('li[aria-selected="true"] .cm-completionDetail')).toHaveText('order_status');
  await expect(page.locator('.completion-hint')).toContainText('Columns of orders (o). Tab to insert');
  await page.screenshot({ path: `${SHOTS}/07-autocomplete.png` });
  await page.keyboard.press('Tab');
  await expect(page.locator('.cm-content')).toContainText('select o.status from orders o');
});

test('a running statement can be cancelled', async ({ page }) => {
  await connect(page);
  await page.locator('.cm-content').click();
  await page.keyboard.type('select pg_sleep(30)');
  await page.keyboard.press('Meta+Enter');
  const cancel = page.getByRole('button', { name: /^Cancel/ });
  await expect(cancel).toBeVisible();
  await expect(page.locator('.statusbar')).toContainText('Running');
  await cancel.click();
  await expect(page.getByRole('alert')).toContainText('canceling statement due to user request');
  await expect(page.getByRole('button', { name: /^Run statement/ })).toBeVisible();
});

test('open anything finds a table by a few letters', async ({ page }) => {
  await connect(page);
  await page.keyboard.press('Meta+p');
  const palette = page.getByRole('dialog', { name: 'Open anything' });
  await expect(palette).toBeVisible();
  await palette.getByRole('combobox').fill('ordit');
  await expect(palette.getByRole('option').first()).toContainText('public.order_items');
  await palette.getByRole('combobox').fill('billinv');
  await expect(palette.getByRole('option').first()).toContainText('billing.invoices');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('grid', { name: 'billing.invoices' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Schema browser' }).getByLabel('Schema')).toHaveValue('billing');
});

test('the connection form fills itself from a URL and warns about unsafe TLS', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'New connection…' }).click();
  const dialog = page.getByRole('dialog', { name: 'New connection' });
  await dialog.getByLabel(/Paste a connection URL/).fill('postgres://app:s3cret@db.internal.example:6543/billing?sslmode=require');
  await expect(dialog.getByLabel('Host', { exact: true })).toHaveValue('db.internal.example');
  await expect(dialog.getByLabel('Port', { exact: true })).toHaveValue('6543');
  await expect(dialog.getByLabel('Database', { exact: true })).toHaveValue('billing');
  await expect(dialog.getByLabel('User', { exact: true })).toHaveValue('app');
  await expect(dialog.getByLabel('Password', { exact: true })).toHaveValue('s3cret');
  await expect(dialog.getByLabel('Encryption (TLS)')).toHaveValue('require');
  await expect(dialog.getByLabel('Kind of database')).toHaveValue('production');
  await expect(dialog.getByRole('alert')).toContainText('could pretend to be the server');

  await dialog.getByLabel('Encryption (TLS)').selectOption('verify-full');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await dialog.getByLabel('Encryption (TLS)').selectOption('disable');
  await expect(dialog.getByRole('alert')).toContainText('plain text');

  await dialog.getByRole('button', { name: 'Test connection' }).click();
  await expect(dialog.getByRole('status')).toContainText('Connected: PostgreSQL 17');
  await page.screenshot({ path: `${SHOTS}/08-connection-form.png` });
});

test('pages through a result far larger than the screen without stalling', async ({ page, browserName }) => {
  test.setTimeout(90_000);
  await connect(page);
  await page.locator('.cm-content').click();
  await page.keyboard.type('select g from generate_series(1, 300000) g');
  await page.keyboard.press('Meta+Enter');
  const grid = page.getByRole('grid', { name: 'Query result' });
  await expect(grid.locator('.grid-row').first()).toBeVisible();
  await expect(page.locator('.result-head')).toContainText('1,000 rows shown so far');

  const stats = await page.evaluate(async () => {
    const scroller = document.querySelector('.grid') as HTMLElement;
    let worst = 0;
    let last = performance.now();
    let running = true;
    const tick = () => {
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
      if (running) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    const started = performance.now();
    for (let i = 0; i < 4000; i++) {
      scroller.scrollTop = scroller.scrollHeight;
      await new Promise((r) => setTimeout(r, 15));
      if (/300,000 rows shown/.test(document.querySelector('.result-head')?.textContent ?? '')) break;
    }
    running = false;
    return { worstFrameMs: Math.round(worst), seconds: Math.round((performance.now() - started) / 100) / 10, shown: document.querySelector('.result-head')?.textContent ?? '' };
  });
  console.log(`[${browserName}] paging 300,000 rows: worst frame gap ${stats.worstFrameMs} ms over ${stats.seconds} s: ${stats.shown}`);
  expect(stats.shown).toContain('300,000 rows shown');
  expect(stats.worstFrameMs).toBeLessThan(250);
  expect(await grid.locator('.grid-row').count()).toBeLessThan(80);
});

test('unsaved changes are not lost by accident', async ({ page }) => {
  await connect(page);
  await openOrders(page);
  await cell(page, '90410', 2).dblclick();
  await cellEditor(page, 'status').selectOption('refunded');

  await page.getByRole('tab', { name: /orders/ }).getByRole('button', { name: /Close/ }).click();
  const confirm = page.getByRole('dialog', { name: /Close orders/ });
  await expect(confirm).toContainText('1 unsaved change will be lost');
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('tab', { name: /orders/ })).toBeVisible();

  await page.getByRole('button', { name: 'Discard' }).click();
  await page.getByRole('dialog', { name: 'Discard all changes?' }).getByRole('button', { name: 'Discard changes' }).click();
  await expect(cell(page, '90410', 2)).not.toHaveClass(/edited/);
});

test('an error in a later statement is not hidden behind the rows of an earlier one', async ({ page }) => {
  await connect(page);
  await page.locator('.cm-content').click();
  await page.keyboard.type("select 1; selec 2");
  await page.keyboard.press('Meta+Shift+Enter');
  await expect(page.getByRole('alert')).toContainText('Statement 2 failed, so the rest of the script did not run');
  await expect(page.getByRole('alert')).toContainText('syntax error at or near "selec"');
  await expect(page.getByRole('grid', { name: 'Query result' }).locator('.grid-row')).toHaveCount(1);
  await expect(page.locator('.chip.failed')).toHaveText('2 SELEC');
});

test.describe('cancelling is never lost', () => {
  const knob = (page: Page, call: string) => page.evaluate((c) => new Function('m', `m.${c}`)((window as unknown as { __mock: unknown }).__mock), call);

  test('before the session is even open', async ({ page }) => {
    await connect(page);
    await knob(page, 'setSessionDelay(600)');
    await page.locator('.cm-content').click();
    await page.keyboard.type('select pg_sleep(30)');
    await page.keyboard.press('Meta+Enter');
    const cancel = page.getByRole('button', { name: /^Cancel/ });
    await expect(cancel).toBeVisible();
    await cancel.click();
    await expect(page.getByRole('button', { name: 'Cancelling…' })).toBeDisabled();
    await expect(page.getByRole('alert')).toContainText('canceling statement due to user request', { timeout: 3000 });
    await expect(page.getByRole('button', { name: /^Run statement/ })).toBeVisible();
    await knob(page, 'setSessionDelay(0)');
    await page.locator('.cm-content').click();
    await page.keyboard.press('Meta+a');
    await page.keyboard.type('select 1');
    await page.keyboard.press('Meta+Enter');
    await expect(page.getByRole('grid', { name: 'Query result' }).locator('.grid-row')).toHaveCount(1);
  });

  test('before the statement has started on the server', async ({ page }) => {
    await connect(page);
    await knob(page, 'setRunStartDelay(700)');
    await page.locator('.cm-content').click();
    await page.keyboard.type('select pg_sleep(30)');
    await page.keyboard.press('Meta+Enter');
    const cancel = page.getByRole('button', { name: /^Cancel/ });
    await expect(cancel).toBeVisible();
    await cancel.click();
    await expect(page.getByRole('alert')).toContainText('canceling statement due to user request', { timeout: 4000 });
    await expect(page.getByRole('button', { name: /^Run statement/ })).toBeVisible();
  });
});

test.describe('the grid answers a real keyboard and the native Copy command', () => {
  const lastCopied = (page: Page) => page.evaluate(() => (window as unknown as { __lastCopied?: string }).__lastCopied ?? null);

  test('typing into a cell editor works with real key presses, not only fill()', async ({ page }) => {
    await connect(page);
    await openOrders(page);
    await cell(page, '90410', 5).dblclick();
    const editor = cellEditor(page, 'note');
    await expect(editor).toBeFocused();
    await page.keyboard.type('Replaced by typing');
    await expect(editor).toHaveValue('Replaced by typing');
    await page.keyboard.press('Enter');
    await expect(cell(page, '90410', 5)).toHaveText('Replaced by typing');
    await expect(cell(page, '90410', 5)).toHaveClass(/edited/);
  });

  test('command-C copies the selected cell and shift-command-C the whole row', async ({ page }) => {
    await connect(page);
    await openOrders(page);
    await cell(page, '90410', 5).click();
    await page.keyboard.press('Meta+c');
    await expect.poll(() => lastCopied(page)).toBe('Arrived damaged');
    await expect(page.getByRole('status').filter({ hasText: 'Copied' })).toBeVisible();
    await page.keyboard.press('Meta+Shift+c');
    await expect.poll(async () => (await lastCopied(page))?.split('\t')[0]).toBe('90410');
    const columns = (await page.getByRole('columnheader').count()) - 1;
    expect((await lastCopied(page))!.split('\t')).toHaveLength(columns);
  });

  test('shortcuts still work when a non-Latin keyboard layout is active', async ({ page }) => {
    await connect(page);
    await openOrders(page);
    await cell(page, '90410', 5).click();
    await page.evaluate(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ឈ', code: 'KeyC', metaKey: true, bubbles: true, cancelable: true }));
    });
    await expect.poll(() => lastCopied(page)).toBe('Arrived damaged');
  });

  test('the native Copy command, which the Edit menu triggers, copies the selected cell', async ({ page }) => {
    await connect(page);
    await openOrders(page);
    await cell(page, '90410', 5).click();
    expect(await page.evaluate(() => document.queryCommandEnabled('copy'))).toBe(true);
    const outcome = await page.evaluate(() => {
      const data = new DataTransfer();
      const event = new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true });
      document.activeElement!.dispatchEvent(event);
      return { prevented: event.defaultPrevented, text: data.getData('text/plain') };
    });
    expect(outcome.prevented).toBe(true);
    expect(outcome.text).toBe('Arrived damaged');
  });

  test('F2 starts editing the selected cell, and typing a character replaces its content', async ({ page }) => {
    await connect(page);
    await openOrders(page);
    await cell(page, '90410', 5).click();
    await page.keyboard.press('F2');
    const editor = cellEditor(page, 'note');
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue('Arrived damaged');
    await page.keyboard.press('Escape');
    await expect(editor).toHaveCount(0);
    await expect(page.getByRole('grid', { name: 'public.orders' })).toBeFocused();
    await page.keyboard.type('Typed straight in');
    await expect(editor).toHaveValue('Typed straight in');
    await page.keyboard.press('Enter');
    await expect(cell(page, '90410', 5)).toHaveText('Typed straight in');
    await expect(cell(page, '90410', 5)).toHaveClass(/edited/);
  });

  test('a computed query result says why it is read-only instead of ignoring the double-click, and still copies', async ({ page }) => {
    await connect(page);
    await page.locator('.cm-content').click();
    await page.keyboard.type('select 1 as one');
    await page.keyboard.press('Meta+Enter');
    const result = page.getByRole('grid', { name: 'Query result' });
    await expect(result.locator('.grid-row')).toHaveCount(1);
    const first = result.locator('.grid-row [data-col="0"]');
    await first.dblclick();
    await expect(page.getByRole('status').filter({ hasText: 'This result is computed' })).toBeVisible();
    await page.keyboard.press('Meta+c');
    await expect.poll(() => lastCopied(page)).toBe(await first.innerText());
  });

  test('a query result that comes from one table can be edited, copied and saved', async ({ page }) => {
    await connect(page);
    await page.locator('.cm-content').click();
    await page.keyboard.type('select * from orders');
    await page.keyboard.press('Meta+Enter');
    const result = page.getByRole('grid', { name: 'Query result' });
    await expect(result.locator('.grid-row')).not.toHaveCount(0);
    await expect(page.locator('.statusbar')).toContainText('Editable: public.orders');

    const status = cell(page, '90410', 2);
    await status.click();
    await page.keyboard.press('Meta+c');
    await expect.poll(() => lastCopied(page)).toBe(await status.innerText());

    await status.dblclick();
    await result.getByLabel('status').selectOption('refunded');
    await expect(status).toHaveText('refunded');
    await expect(status).toHaveClass(/edited/);
    await expect(page.getByRole('tab', { name: /Query 1/ })).toContainText('1 edit');
    await page.keyboard.press('Meta+c');
    await expect.poll(() => lastCopied(page)).toBe('refunded');

    await cell(page, '90407', 0).click();
    await page.keyboard.press('Delete');
    await expect(page.locator('.grid-row.deleted')).toHaveCount(1);

    await page.getByRole('button', { name: /Review 2 changes/ }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Review 2 changes to orders');
    await expect(dialog).toContainText('update public.orders');
    await dialog.getByRole('button', { name: /^Save 2 changes/ }).click();
    await expect(dialog).toHaveCount(0);
    await expect(status).toHaveText('refunded');
    await expect(status).not.toHaveClass(/edited/);
    await expect(page.locator('.grid-row.deleted')).toHaveCount(0);
  });

  test('a clipboard that refuses is reported, never silent', async ({ page }) => {
    await connect(page);
    await openOrders(page);
    await page.evaluate(() => (window as unknown as { __mock: { setCopyFails(fails: boolean): void } }).__mock.setCopyFails(true));
    await cell(page, '90410', 5).click();
    await page.keyboard.press('Meta+c');
    await expect(page.getByRole('status').filter({ hasText: /^(Copied|Could not copy: )/ })).toBeVisible();
  });
});
