import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

// Real Omeka item forms on two temporary private items and a temporary editor, removed afterwards.
const omeka = '../..';
const runtime = `${omeka}/var/kobun-ocr-translation`;
const php = (...args: string[]) => execFileSync('ddev', ['exec', 'php', ...args], { cwd: omeka, encoding: 'utf8' });
const fixture = (...args: string[]) => php('modules/KobunOcrTranslation/tests/item-dictionary-fixture.php', ...args);
const session = (...args: string[]) => php('modules/KobunOcrTranslation/worker/ddev-module.php', ...args);
const dictionaries = (ids: number[]) => JSON.parse(fixture('show', ...ids.map(String)));
let items: number[] = [];
// Other specs share the administrator session; end it only if this spec started it.
const adminSession = `${runtime}/test-cookie.json`;
let ownsAdminSession = false;
fs.mkdirSync('var/test-results/item-dictionary', { recursive: true });

test.beforeAll(() => {
  items = JSON.parse(fixture('create')).items;
  if (!fs.existsSync(adminSession)) { session('test-session'); ownsAdminSession = true; }
  session('test-session', 'editor');
});
test.afterAll(() => {
  if (ownsAdminSession) session('end-test-session');
  session('end-test-session', 'editor');
  if (items.length) fixture('cleanup', ...items.map(String));
});
async function login(context: BrowserContext, role = '') {
  await context.addCookies(JSON.parse(fs.readFileSync(`${runtime}/test-cookie${role ? `-${role}` : ''}.json`, 'utf8')));
}
async function openBatchEdit(page: Page, all = false) {
  await page.goto('/admin/item');
  await page.evaluate(({ ids, all }) => {
    const form = document.createElement('form');
    form.method = 'post'; form.action = all ? '/admin/item/batch-edit-all' : '/admin/item/batch-edit';
    const field = (name: string, value: string) => {
      const input = document.createElement('input');
      input.type = 'hidden'; input.name = name; input.value = value; form.append(input);
    };
    if (all) field('query', JSON.stringify({ id: ids }));
    else for (const id of ids) field('resource_ids[]', String(id));
    document.body.append(form); form.submit();
  }, { ids: items, all });
  await page.waitForURL(all ? '**/admin/item/batch-edit-all' : '**/admin/item/batch-edit');
}

test('administrators choose an item dictionary in the item form and see it on the item page', async ({ page, context }) => {
  await login(context);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`/admin/item/${items[0]}/edit`);
  const select = page.locator('#kobun-ocr-word-hint-dictionary');
  await expect(select).toBeHidden();
  await page.locator('.section-nav a[href="#kobun-ocr-word-hints"]').click();
  await expect(select).toBeVisible();
  await expect(select).toHaveValue('default');
  await expect(select.locator('option')).toHaveText([/^既定/, '使わない', /^中古和文UniDic/, /^中世文語UniDic/, /^近世文語UniDic/,
    /^中世口語UniDic/, /^近世江戸口語UniDic/, /^近世上方口語UniDic/]);
  await select.selectOption('unidic-kinsei-bungo');
  await page.screenshot({ path: 'var/test-results/item-dictionary/item-form.png', fullPage: true });
  await page.locator('#page-actions button[type="submit"]').click();
  await expect(page).toHaveURL(new RegExp(`/admin/item/${items[0]}$`));
  await expect(page.locator('.meta-group').filter({ hasText: '語の手掛かりの辞書' }))
    .toContainText('近世文語UniDic 2025.12（近世の紀行文・序文などの文語資料）');
  await page.screenshot({ path: 'var/test-results/item-dictionary/item-page.png', fullPage: true });
  expect(dictionaries(items)).toEqual({ [items[0]]: 'unidic-kinsei-bungo', [items[1]]: '' });
  // The workspace links here with the section hash, which opens the section directly.
  await page.goto(`/admin/item/${items[0]}/edit#kobun-ocr-word-hints`);
  await expect(select).toBeVisible();
  await expect(select).toHaveValue('unidic-kinsei-bungo');
  await select.selectOption('default');
  await page.locator('#page-actions button[type="submit"]').click();
  await expect(page.locator('.meta-group').filter({ hasText: '語の手掛かりの辞書' })).toContainText('既定（実行環境の設定に従う）');
  expect(dictionaries([items[0]])).toEqual({ [items[0]]: '' });
  expect(errors).toEqual([]);
});

test('batch edit sets the dictionary of several items, keeps it when left unchanged and can reset it', async ({ page, context }) => {
  await login(context);
  const batch = async (value: string | null) => {
    await openBatchEdit(page);
    const select = page.locator('#kobun-ocr-word-hint-dictionary');
    await expect(select).toHaveValue('');
    await expect(select.locator('option').first()).toHaveText('[変更しない]');
    if (value !== null) await select.selectOption(value);
    await page.locator('input[name="batch_update"]').click();
    await page.waitForURL(url => /\/admin\/item\/?$/.test(url.pathname));
  };
  await batch('unidic-kinsei-edo');
  expect(dictionaries(items)).toEqual({ [items[0]]: 'unidic-kinsei-edo', [items[1]]: 'unidic-kinsei-edo' });
  await batch(null);
  expect(dictionaries(items)).toEqual({ [items[0]]: 'unidic-kinsei-edo', [items[1]]: 'unidic-kinsei-edo' });
  await batch('default');
  expect(dictionaries(items)).toEqual({ [items[0]]: '', [items[1]]: '' });
});

test('editing all items of a search runs as a background job with the administrator\'s rights', async ({ page, context }) => {
  await login(context);
  await openBatchEdit(page, true);
  await expect(page.locator('.sidebar')).toContainText('2');
  await page.locator('#kobun-ocr-word-hint-dictionary').selectOption('unidic-chusei-kougo');
  await page.locator('input[name="batch_update"]').click();
  await page.waitForURL(url => /\/admin\/item\/?$/.test(url.pathname));
  await expect.poll(() => dictionaries(items), { timeout: 60_000, intervals: [1000] })
    .toEqual({ [items[0]]: 'unidic-chusei-kougo', [items[1]]: 'unidic-chusei-kougo' });
  fixture('set', String(items[0]), 'default');
  fixture('set', String(items[1]), 'default');
});

test('the add form offers the setting with the default selected', async ({ page, context }) => {
  await login(context);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/admin/item/add#kobun-ocr-word-hints');
  await expect(page.locator('#kobun-ocr-word-hint-dictionary')).toBeVisible();
  await expect(page.locator('#kobun-ocr-word-hint-dictionary')).toHaveValue('default');
  expect(errors).toEqual([]);
});

test('other roles see no dictionary setting, and saving their edits keeps it', async ({ page, context }) => {
  fixture('set', String(items[0]), 'none');
  await login(context, 'editor');
  await page.goto(`/admin/item/${items[0]}/edit`);
  await expect(page.locator('#page-actions button[type="submit"]')).toBeVisible();
  await expect(page.locator('.section-nav a[href="#kobun-ocr-word-hints"]')).toHaveCount(0);
  await expect(page.locator('#kobun-ocr-word-hint-dictionary')).toHaveCount(0);
  await page.locator('#page-actions button[type="submit"]').click();
  await expect(page).toHaveURL(new RegExp(`/admin/item/${items[0]}$`));
  await expect(page.locator('.meta-group').filter({ hasText: '語の手掛かりの辞書' })).toHaveCount(0);
  await openBatchEdit(page);
  await expect(page.locator('input[name="batch_update"]')).toBeVisible();
  await expect(page.locator('#kobun-ocr-word-hint-dictionary')).toHaveCount(0);
  expect(dictionaries([items[0]])).toEqual({ [items[0]]: 'none' });
});
