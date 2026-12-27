import { test, expect, type Page } from '@playwright/test';

test.beforeEach(async ({ context }) => {
  await context.route('https://fonts.**/*', route => route.abort());
});

async function openPeer(page: Page) {
  const next = page.context().waitForEvent('page');
  await page.locator('#room-link').click();
  const peer = await next;
  await expect(peer.locator('#room-status')).toHaveText('Version counters match');
  return peer;
}

test('two tabs merge offline edits and restore a fresh peer after reload', async ({ page }) => {
  await page.goto('/');
  await page.locator('#open-room').click();
  const local = page.locator('#room-text');
  await local.fill('Draft');
  const peer = await openPeer(page);
  const remote = peer.locator('#room-text');
  await expect(remote).toHaveValue('Draft');
  await peer.locator('#room-toggle').click();
  await remote.fill('Draft 🍕');
  await local.fill('Draft 🍎');
  await expect(remote).toHaveValue('Draft 🍕');
  await peer.locator('#room-toggle').click();
  await expect(local).toHaveValue(/^Draft (🍎 🍕|🍕 🍎)$/u);
  const merged = await local.inputValue();
  await expect(remote).toHaveValue(merged);
  await peer.reload();
  await expect(remote).toHaveValue(merged);
  await peer.keyboard.press('Escape');
  await expect(page.locator('#room-status')).toHaveText('Waiting for another tab');
  await page.keyboard.press('Escape');
  await expect(page.locator('#pause')).toHaveText('Pause');
});

test('incoming changes wait for a Japanese input method to commit', async ({ page, context }) => {
  await page.goto('/#tabs');
  const editor = page.locator('#room-text');
  await editor.fill('Draft');
  const peer = await openPeer(page);
  await page.bringToFront();
  await editor.press('End');
  const client = await context.newCDPSession(page);
  await client.send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
  await peer.locator('#room-text').fill('One Draft');
  await expect(editor).toHaveValue('Draftに');
  await client.send('Input.insertText', { text: '日本' });
  for (const tab of [page, peer]) await expect(tab.locator('#room-text')).toHaveValue('One Draft日本');
});

test('an experiment link reproduces all six rows and the selected batch', async ({ page }) => {
  await page.goto('/#orders/custom/3/1-1-1');
  await expect(page.locator('#results .order-row span:last-child')).toHaveText(Array(6).fill('acde'));
  await page.locator('#custom-edits select').first().selectOption({ index: 10 });
  await page.locator('#batch').press('ArrowLeft');
  const link = await page.locator('#order-link').evaluate((a: HTMLAnchorElement) => a.href);
  const results = await page.locator('#results').innerText();
  await page.goto('about:blank');
  await page.goto(link);
  await expect(page.locator('#batch')).toHaveValue('2');
  expect(await page.locator('#results').innerText()).toBe(results);
});

test('switching labs keeps one dialog and preserves the manual pause', async ({ page }) => {
  await page.goto('/');
  await page.locator('#pause').click();
  for (const [hash, id] of [['#tabs', 'room'], ['#orders', 'orders'], ['#tabs', 'room']]) {
    await page.goto('/' + hash);
    await expect(page.locator('dialog[open]')).toHaveAttribute('id', id);
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await page.locator('dialog[open]').evaluate(d => d.scrollWidth - d.clientWidth)).toBe(0);
    }
  }
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(page.locator('#pause')).toHaveText('Play');
});

test('switching invitations isolates drafts and back navigation restores them', async ({ page }) => {
  await page.goto('/#tabs/00000000-0000-4000-8000-000000000001');
  const first = await openPeer(page);
  const editor = page.locator('#room-text');
  await editor.fill('First room');
  await expect(first.locator('#room-text')).toHaveValue('First room');
  await page.goto('/#tabs/00000000-0000-4000-8000-000000000002');
  await expect(editor).toHaveValue('Let’s meet at noon.');
  await expect(first.locator('#room-status')).toHaveText('Waiting for another tab');
  await editor.fill('Second room');
  await page.goBack();
  await expect(editor).toHaveValue('First room');
  await expect(first.locator('#room-status')).toHaveText('Version counters match');
  await expect(first.locator('#room-text')).toHaveValue('First room');
  await page.goForward();
  await expect(editor).toHaveValue('Second room');
});
