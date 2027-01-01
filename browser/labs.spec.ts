import { test, expect, type Page, type Locator } from '@playwright/test';

test.beforeEach(async ({ context }) => {
  await context.route('https://fonts.**/*', route => route.abort());
});

// fill() replaces every ID. Use a real selection when the test intends
// to keep existing characters, e.g. when two tabs append to the same word.
async function editRange(editor: Locator, start: number, end: number, text: string) {
  await editor.focus();
  await editor.evaluate((el: HTMLTextAreaElement, [a, b]) => el.setSelectionRange(a, b), [start, end]);
  if (text) await editor.page().keyboard.insertText(text);
  else await editor.press('Backspace');
}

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
  await editRange(remote, 5, 5, ' 🍕');
  await editRange(local, 5, 5, ' 🍎');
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
  await editRange(peer.locator('#room-text'), 0, 0, 'One ');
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

test('three tabs retain an offline author’s edits after the author leaves', async ({ page }) => {
  await page.goto('/#tabs');
  const second = await openPeer(page);
  const author = await openPeer(second);
  const versions = page.locator('#room-versions');
  await versions.locator('summary').click();
  await expect(versions.locator('tbody tr')).toHaveCount(3);
  await author.locator('#room-toggle').click();
  await expect(versions.locator('tbody tr')).toHaveCount(2);
  await editRange(author.locator('#room-text'), 0, 0, 'A');
  await editRange(second.locator('#room-text'), 19, 19, 'B');
  await expect(page.locator('#room-text')).toHaveValue('Let’s meet at noon.B');
  await author.locator('#room-toggle').click();
  for (const tab of [page, second, author]) {
    await expect(tab.locator('#room-text')).toHaveValue('ALet’s meet at noon.B');
    await expect(tab.locator('#room-status')).toHaveText('Version counters match');
  }
  await expect(versions.locator('tbody td')).toHaveText(['0','0','0','1','1','1','1','1','1']);
  await author.locator('#room-toggle').click();
  await expect(versions.locator('thead th')).toHaveCount(3);
  await author.close();
  await expect(versions.locator('tbody td')).toHaveText(['0','0','1','1','1','1']);
  await page.setViewportSize({ width: 320, height: 700 });
  expect(await page.locator('#room').evaluate(d => d.scrollWidth - d.clientWidth)).toBe(0);
  await second.reload();
  await expect(second.locator('#room-text')).toHaveValue('ALet’s meet at noon.B');
});

test('track one character as its position shifts and a deletion reaches other replicas', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  await page.goto('/');
  const tree = page.locator('.tree-scroll');
  const positions = page.locator('#track-copies strong');
  await expect(page.locator('#track-id')).toContainText('1@alice');
  await tree.press('End');
  await expect(page.locator('#tree .tracked')).toHaveAttribute('data-index', '29');
  await tree.press('Home');
  await tree.press('ArrowRight');
  await expect(positions).toHaveText(['Pos 2','Pos 2','Pos 2']);
  await page.getByRole('button', { name: 'Go offline · Alice' }).click();
  const a = page.locator('#replicas textarea').first();
  await editRange(a, 0, 0, '!');
  await expect(positions).toHaveText(['Pos 3','Pos 2','Pos 2']);
  await editRange(a, 2, 3, '');
  await expect(positions).toHaveText(['Deleted','Pos 2','Pos 2']);
  await page.locator('[data-who="bob"]').click();
  await expect(page.locator('#track-id')).toContainText('2@alice');
  await page.locator('#heal').click();
  await expect(positions).toHaveText(['Deleted','Deleted','Deleted']);
  await page.locator('#tree [data-index="0"]').click();
  await expect(page.locator('#track-id')).toContainText('31@alice');
  await page.locator('[data-algo="naive"]').first().click();
  await expect(page.locator('#tracker')).toBeHidden();
});

test('manual disconnect survives closing, switching rooms and restoring the page', async ({ page }) => {
  const first = '/#tabs/00000000-0000-4000-8000-000000000011';
  const second = '/#tabs/00000000-0000-4000-8000-000000000012';
  await page.goto(first);
  const peer = await openPeer(page);
  const editor = page.locator('#room-text');
  const remote = peer.locator('#room-text');
  const toggle = page.locator('#room-toggle');
  await editor.fill('Shared');
  await expect(remote).toHaveValue('Shared');
  await toggle.click();
  await editRange(editor, 0, 0, 'Local ');
  await editRange(remote, 6, 6, ' remote');
  await page.keyboard.press('Escape');
  await expect(page.locator('#room')).not.toBeVisible();
  await page.locator('#open-room').click();
  await expect(toggle).toHaveText('Reconnect');
  await expect(editor).toHaveValue('Local Shared');
  await page.goto(second);
  await expect(toggle).toHaveText('Disconnect');
  await page.goto(first);
  await expect(toggle).toHaveText('Reconnect');
  await page.evaluate(() => {
    for (const type of ['pagehide', 'pageshow']) {
      dispatchEvent(new PageTransitionEvent(type, { persisted: true }));
    }
  });
  await expect(toggle).toHaveText('Reconnect');
  await expect(remote).toHaveValue('Shared remote');
  await expect(editor).toHaveValue('Local Shared');
  await toggle.click();
  for (const tab of [page, peer]) {
    await expect(tab.locator('#room-text')).toHaveValue('Local Shared remote');
    await expect(tab.locator('#room-status')).toHaveText('Version counters match');
  }
});

test('restoring a connected panel repairs edits missed during page suspension', async ({ page }) => {
  await page.goto('/#tabs');
  const peer = await openPeer(page);
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await expect(peer.locator('#room-status')).toHaveText('Waiting for another tab');
  await peer.locator('#room-text').fill('Changed while suspended');
  await expect(page.locator('#room-text')).toHaveValue('Let’s meet at noon.');
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(page.locator('#room-text')).toHaveValue('Changed while suspended');
  await expect(peer.locator('#room-status')).toHaveText('Version counters match');
});

test('an unavailable transport keeps the draft local until a deliberate retry', async ({ page }) => {
  await page.addInitScript(() => {
    const transport = window.BroadcastChannel;
    Object.defineProperty(window, 'BroadcastChannel', { configurable: true, value: undefined });
    window.addEventListener('restore-channel', () => {
      Object.defineProperty(window, 'BroadcastChannel', { value: transport });
    });
  });
  await page.goto('/#tabs');
  const status = page.locator('#room-status');
  await expect(status).toContainText('unavailable');
  await page.locator('#room-text').fill('My offline draft');
  await expect(status).toContainText('unavailable');
  await page.evaluate(() => dispatchEvent(new Event('restore-channel')));
  await page.keyboard.press('Escape');
  await page.locator('#open-room').click();
  await expect(status).toContainText('unavailable');
  await page.locator('#room-toggle').click();
  const peer = await openPeer(page);
  await expect(peer.locator('#room-text')).toHaveValue('My offline draft');
});

test('track a letter across an offline phrase merge and share a precise frame', async ({ page }) => {
  await page.goto('/?trace=meeting&step=2#packet-replay');
  const status = page.locator('#replay-position');
  await expect(status).toContainText('Alice absent · Bob index 11');
  await page.locator('#replay-next').click();
  await expect(status).toContainText('Alice absent · Bob index 19');
  await page.locator('#replay-next').click();
  await expect(status).toContainText('Alice index 19 · Bob index 19');
  await expect(page.locator('#replay-states mark')).toHaveText(['a', 'a']);
  await page.locator('#replay-character').selectOption('1@alice');
  await page.goto((await page.locator('#replay-link').getAttribute('href'))!);
  await expect(page.locator('#replay-states mark')).toHaveText(['o', 'o']);
  await expect(status).toContainText('Alice index 11 · Bob index 11');
  await page.setViewportSize({ width: 320, height: 700 });
  expect(await page.evaluate(() => document.body.scrollWidth)).toBe(320);
  await page.locator('#replay-scenario').selectOption('dependency');
  await expect(page.locator('#replay-step')).toHaveValue('0');
  await expect(page.locator('#replay-character option')).toHaveCount(2);
});

test('a real peer repairs a skipped edit through a heartbeat and confirms receipt', async ({ page }) => {
  await page.goto('/#tabs');
  await page.locator('#room-loss summary').click();
  const skip = page.locator('#room-drop');
  const result = page.locator('#room-recovery');
  await expect(skip).toBeDisabled();
  const peer = await openPeer(page);
  await page.bringToFront();
  await skip.click();
  await expect(page.locator('#room-text')).toBeFocused();
  await page.locator('#room-text').press('End');
  await page.keyboard.type('!');
  await expect(peer.locator('#room-text')).toHaveValue('Let’s meet at noon.!');
  await expect(result).toContainText('Skipped operation 1. A tab reported 0. Sent 1 operation');
  await expect(result).toContainText('confirmed through operation 1.');
  await expect(page.locator('#room-status')).toHaveText('Version counters match');
  await page.setViewportSize({ width: 320, height: 700 });
  expect(await page.locator('#room').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await skip.click();
  await page.locator('#room-toggle').click();
  await expect(skip).toBeDisabled();
  await expect(result).toContainText('Connect two tabs');
  await peer.close();
});

test('frozen binary replay can follow a peer without editing the live document', async ({ page }) => {
  await page.goto('/#tabs');
  const peer = await openPeer(page);
  await page.locator('#room-history summary').click();
  await expect(page.locator('#review-text')).toHaveText('Let’s meet at noon.');
  await peer.locator('#room-text').fill('東京 🍎');
  await expect(page.locator('#review-refresh')).toBeEnabled();
  await expect(page.locator('#review-text')).toHaveText('Let’s meet at noon.');
  await page.locator('#review-refresh').click();
  await expect(page.locator('#review-text')).toHaveText('東京 🍎');
  await expect(page.locator('#review-label')).toContainText('Tab ');
  await page.locator('#review-step').press('Home');
  await expect(page.locator('#review-text')).toHaveText('Let’s meet at noon.');
  await expect(page.locator('#room-text')).toHaveValue('東京 🍎');
  await expect(peer.locator('#room-text')).toHaveValue('東京 🍎');
  await page.evaluate(() => location.hash = '#tabs/' + crypto.randomUUID());
  await expect(page.locator('#review-step')).toBeDisabled();
  await expect(page.locator('#review-status')).toContainText('Type in the editor');
});

test('step through a partition and repair it without starting the clock', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  await page.goto('/');
  await page.locator('#pause').click();
  await page.locator('#reset').click();
  await page.locator('.adjust').click();
  for (const id of ['loss', 'dup']) await page.locator('#' + id).press('Home');
  const queue = page.locator('#queue-count');
  const next = page.locator('#next-packet');
  const report = page.locator('#packet-note');
  const replicas = page.locator('#replicas textarea');
  await page.getByRole('button', { name: 'Go offline · Alice' }).click();
  await replicas.first().fill('written while paused');
  await expect(queue).toHaveText('2 packets queued');
  await next.click();
  await expect(report).toContainText('Blocked by a cut link');
  await expect(queue).toHaveText('1 packet queued');
  await next.press('Enter');
  await expect(queue).toHaveText('0 packets queued');
  await expect(replicas.nth(1)).toHaveValue('Three replicas, one document. ');
  await page.locator('#heal').click();
  await page.locator('#send-counters').click();
  await expect(queue).toHaveText('6 packets queued');
  await expect(next).toBeFocused();
  let repairs = 0;
  // A delayed report can trigger an extra reply from either newly repaired peer.
  for (let i = 0; i < 6 + repairs && i < 10; i++) {
    const prior = await report.textContent();
    await next.press('Enter');
    await expect(report).not.toHaveText(prior!);
    if ((await report.textContent())!.includes('Repair queued')) repairs++;
  }
  expect(repairs).toBeGreaterThanOrEqual(2);
  expect(repairs).toBeLessThanOrEqual(4);
  await expect(page.locator('#packet-history li')).toHaveCount(8 + repairs);
  await expect(queue).toHaveText('0 packets queued');
  for (const copy of await replicas.all()) await expect(copy).toHaveValue('written while paused');
  await expect(page.locator('#status')).toContainText('Converged');
  await expect(page.locator('#pause')).toHaveText('Play');
  expect(await page.evaluate(() => document.body.scrollWidth)).toBe(320);
});

test('the repair link starts with exactly two blocked copies of one edit', async ({ page }) => {
  await page.goto('/?lab=repair');
  const copies = page.locator('#replicas textarea');
  await expect(page.locator('#queue-count')).toHaveText('2 packets queued');
  await expect(copies.first()).toHaveValue('Let’s meet outside at noon.');
  await expect(copies.last()).toHaveValue('Let’s meet at noon.');
  for (let i = 0; i < 2; i++) await page.locator('#next-packet').click();
  await expect(page.locator('#packet-note')).toBeFocused();
  await page.locator('#heal').click();
  await page.locator('#send-counters').click();
  for (let i = 0; i < 8; i++) await page.locator('#next-packet').click();
  await expect(page.locator('#status')).toContainText('Converged');
  await expect(page.locator('#packet-note')).toContainText('All three copies agree.');
  await expect(copies.last()).toHaveValue('Let’s meet outside at noon.');
});

test('resume leaves the repair exercise and starts the live network', async ({ page }) => {
  await page.goto('/?lab=repair');
  await page.locator('[data-scenario="sameSpot"]').click();
  const resume = page.getByRole('button', { name: 'Resume live demo' });
  await expect(resume).toBeVisible({ timeout: 30000 });
  await resume.click();
  await expect(page.locator('#pause')).toHaveText('Pause');
  await expect(page.locator('#packet-tools')).toBeHidden();
  for (const copy of await page.locator('#replicas textarea').all()) {
    await expect(copy).toHaveValue('Three replicas, one document. ');
  }
  await page.locator('#replicas textarea').first().fill('Live again');
  await expect(page.locator('#replicas textarea').last()).toHaveValue('Live again');
});

test('a late repair arrives after Carol has already filled the gap', async ({ page }) => {
  await page.goto('/?lab=race');
  const next = page.locator('#next-packet');
  await next.click();
  await next.click();
  await page.locator('#heal').click();
  await page.locator('#send-counters').click();
  for (let i = 0; i < 9; i++) await next.click();
  await expect(page.locator('#packet-note')).toContainText('Already applied. No duplicate text. All three copies agree.');
  await page.locator('#packet-history summary').click();
  const rows = page.locator('#packet-history li');
  await expect(rows).toHaveCount(11);
  await expect(rows.nth(9)).toContainText('#11 · Carol → Bob · 8 operations. Text updated.');
  await expect(rows.last()).toContainText('#9 · Alice → Bob');
  await expect(page.locator('#replicas textarea').nth(1)).toHaveValue('Let’s meet outside at noon.');
  await page.locator('#reset').click();
  await expect(rows).toHaveCount(0);
  await expect(page.locator('#packet-history')).toBeHidden();
});

test('offline deletion targets the intended repeated letter in each tab', async ({ page }) => {
  await page.goto('/#tabs');
  const local = page.locator('#room-text');
  await local.fill('book');
  const peer = await openPeer(page);
  const other = peer.locator('#room-text');
  await expect(other).toHaveValue('book');
  await peer.locator('#room-toggle').click();
  // Both copies become "bok", but they removed different o's.
  await page.bringToFront();
  await local.focus();
  await local.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 1));
  await local.press('Delete');
  await peer.bringToFront();
  await other.focus();
  await other.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(3, 3));
  await other.press('Backspace');
  for (const copy of [local, other]) await expect(copy).toHaveValue('bok');
  await peer.locator('#room-toggle').click();
  await expect(page.locator('#room-status')).toHaveText('Version counters match');
  for (const copy of [local, other]) await expect(copy).toHaveValue('bk', { timeout: 3000 });
});

test('letter picks follow the original IDs through a moved prefix and offline deletes', async ({ page }) => {
  await page.goto('/#tabs');
  const peer = await openPeer(page);
  for (const tab of [page, peer]) await tab.locator('#room-letters summary').click();
  await editRange(page.locator('#room-text'), 0, 0, '🍊 ');
  await expect(peer.locator('.letter-picks button').first()).toContainText('position 19');
  await peer.locator('#room-toggle').click();
  for (const [i, tab] of [page, peer].entries()) {
    await tab.bringToFront();
    await tab.locator('.letter-picks button').nth(i).click();
    await expect(tab.locator('#room-text')).toBeFocused();
    await tab.keyboard.press('Backspace');
    await expect(tab.locator('#room-text')).toHaveValue('🍊 Let’s meet at non.');
    await expect(tab.locator('.letter-picks button').nth(i)).toBeDisabled();
    await expect(tab.locator('.letter-picks button').nth(1-i)).toBeEnabled();
  }
  await peer.locator('#room-toggle').click();
  for (const tab of [page, peer]) {
    await expect(tab.locator('#room-text')).toHaveValue('🍊 Let’s meet at nn.');
    await expect(tab.locator('#letter-result')).toContainText('Both original IDs were deleted.');
  }
  await page.locator('#room-text').fill('🍊 Let’s meet at noon.');
  await expect(peer.locator('#room-text')).toHaveValue('🍊 Let’s meet at noon.');
  await expect(peer.locator('.letter-picks button:disabled')).toHaveCount(2);
});

test('Back returns to the original private draft created from the generic tabs link', async ({ page }) => {
  await page.goto('/#tabs');
  const editor = page.locator('#room-text');
  await page.locator('#room-toggle').click();
  await editor.fill('Private draft');
  const invitation = await page.locator('#room-link').getAttribute('href');
  expect(new URL(invitation!, page.url()).hash).toBe(new URL(page.url()).hash);
  await page.evaluate(() => location.hash = '#tabs/' + crypto.randomUUID());
  await expect(editor).toHaveValue('Let’s meet at noon.');
  await page.goBack();
  await expect(editor).toHaveValue('Private draft');
  await expect(page.locator('#room-toggle')).toHaveText('Reconnect');
});

test('two offline deletions of the same letters have different local histories but one result', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/#tabs');
  const peer = await openPeer(page);
  await peer.locator('#room-toggle').click();
  for (const tab of [page, peer]) {
    await tab.bringToFront();
    await editRange(tab.locator('#room-text'), 15, 17, '');
  }
  await peer.locator('#room-toggle').click();
  for (const tab of [page, peer]) {
    await tab.bringToFront();
    await expect(tab.locator('#room-status')).toHaveText('Version counters match');
    await tab.locator('#room-history summary').click();
    const detail = tab.locator('#overlap-detail');
    await expect(detail).toContainText('1 of 2 · "o" · 16@starter');
    await expect(tab.locator('#review-effect')).toContainText('No text changed');
    await tab.locator('#before-delete').click();
    const highlight = tab.locator('#review-text mark');
    await expect(highlight).toHaveText('o');
    expect(await highlight.evaluate(el => el.previousSibling?.textContent)).toBe('Let’s meet at n');
    await tab.locator('#first-delete').click();
    await expect(highlight).toHaveCount(0);
    await expect(tab.locator('#review-label')).toContainText('Step 2 of 3 · You');
    await expect(tab.locator('#review-effect')).toContainText('Removed 2 visible');
    await expect(tab.locator('#review-text')).toHaveText('Let’s meet at nn.');
    await tab.locator('#repeat-delete').press('Enter');
    await expect(tab.locator('#review-label')).toContainText('Step 3 of 3 · Tab ');
    await expect(tab.locator('#review-text')).toHaveText('Let’s meet at nn.');
    await tab.locator('#next-overlap').click();
    await expect(detail).toContainText('2 of 2 · "o" · 17@starter');
    await tab.locator('#before-delete').click();
    expect(await highlight.evaluate(el => el.previousSibling?.textContent)).toBe('Let’s meet at no');
    expect(await tab.locator('#room').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(tab.locator('#room-text')).toHaveValue('Let’s meet at nn.');
  }
  await peer.close();
});

for (const width of [390, 1440]) {
  test(`replacing both o's with one new o survives deletion of the first original at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/#tabs');
    const local = page.locator('#room-text');
    await local.fill('book');
    const peer = await openPeer(page);
    const other = peer.locator('#room-text');
    await expect(other).toHaveValue('book');
    await peer.locator('#room-toggle').click();
    await other.focus();
    await other.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 1));
    await other.press('Delete');
    await page.bringToFront();
    await local.focus();
    await local.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 3));
    await local.press('o');
    for (const copy of [local, other]) await expect(copy).toHaveValue('bok');
    await peer.locator('#room-toggle').click();
    await expect(page.locator('#room-status')).toHaveText('Version counters match');
    for (const copy of [local, other]) expect(await copy.inputValue()).toBe('bok');
  });
}
