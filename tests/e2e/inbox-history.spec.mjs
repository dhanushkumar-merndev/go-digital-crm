import { test, expect as baseExpect } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 30_000 });
const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const visibleBrowser = process.env.E2E_VISIBLE_BROWSER === 'true';

test.use({
  launchOptions: {
    slowMo: Number(process.env.E2E_SLOW_MO ?? 3000),
    ...(process.env.E2E_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.E2E_CHROMIUM_EXECUTABLE }
      : {}),
    ...(visibleBrowser
      ? {
          args: [
            '--start-fullscreen',
            `--window-position=${process.env.E2E_WINDOW_POSITION ?? '0,0'}`,
            '--window-size=1920,1080',
            '--ozone-platform=x11',
            '--class=gdm-e2e',
          ],
        }
      : {}),
  },
  viewport: visibleBrowser ? null : { width: 1440, height: 1000 },
});

test('refreshes inbox messages and syncs history only for the selected chat', async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const historyRequests = [];
  const messageRequests = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    if (request.url().endsWith('/functions/v1/personal-whatsapp-sync'))
      historyRequests.push(request.postDataJSON());
    if (request.url().endsWith('/rest/v1/rpc/get_context_inbox_messages'))
      messageRequests.push(request.postDataJSON());
  });

  await test.step('Sign in as the demo Telecaller', async () => {
    await page.goto(`${baseURL}/login`);
    await page.getByRole('button', { name: /Open development role switcher/ }).click();
    await page.getByRole('button', { name: /^Telecaller \/ BDC Executive(?:\s|$)/ }).click();
    await page.waitForURL(/\/telecaller\/dashboard/, { timeout: 45_000 });
  });

  let personalChats;
  await test.step('Open the inbox and select the first personal chat', async () => {
    const loaded = page.waitForResponse(
      (response) => response.url().endsWith('/rest/v1/rpc/get_context_inbox_page') && response.ok(),
    );
    await page.goto(`${baseURL}/telecaller/messages`);
    personalChats = (await (await loaded).json()).records.filter(
      (row) => row.channel === 'WHATSAPP_PERSONAL',
    );
    expect(personalChats.length).toBeGreaterThanOrEqual(2);
    // WhatsApp fetches older messages starting from one it already knows, and the CRM only
    // offers that within 30 days (PERSONAL_WHATSAPP_SYNC_NO_ANCHOR otherwise). The chat that is
    // synced below must therefore have a message from the last 30 days.
    const recent = Date.now() - 29 * 24 * 60 * 60 * 1000;
    const syncable = personalChats.findIndex(
      (row) => row.last_message_at && Date.parse(row.last_message_at) > recent,
    );
    expect(syncable, 'A personal chat with a message from the last 30 days').toBeGreaterThanOrEqual(
      0,
    );
    // Open another chat first, then switch to the syncable one.
    const other = personalChats.find((_, index) => index !== syncable);
    personalChats = [other, personalChats[syncable]];
    const chat = personalChats[0];
    await page
      .locator('aside button')
      .filter({ hasText: chat.customer_name })
      .filter({ hasText: 'My WhatsApp' })
      .click();
    await expect(page.getByRole('button', { name: 'Sync chat', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sync text history', exact: true })).toHaveCount(
      0,
    );
  });

  await test.step('Refresh reads messages without requesting WhatsApp history', async () => {
    const before = messageRequests.length;
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect.poll(() => messageRequests.length).toBeGreaterThan(before);
    expect(historyRequests).toHaveLength(0);
  });

  await test.step('Switch chats and sync only the newly selected chat', async () => {
    const chat = personalChats[1];
    await page
      .locator('aside button')
      .filter({ hasText: chat.customer_name })
      .filter({ hasText: 'My WhatsApp' })
      .click();
    // The chat list sits inside <main> too, and one customer can have several chats, so the
    // name appears in list rows as well; the open chat's own panel renders it last.
    await expect(
      page.locator('main').getByText(chat.customer_name, { exact: true }).last(),
    ).toBeVisible();
    const sync = page.getByRole('button', { name: 'Sync chat', exact: true });
    await expect(sync).toBeEnabled();
    const response = page.waitForResponse(
      (result) =>
        result.url().endsWith('/functions/v1/personal-whatsapp-sync') &&
        result.request().method() === 'POST',
    );
    await sync.click();
    const result = await response;
    expect(historyRequests).toEqual([{ conversation_id: chat.id }]);
    expect(result.status(), 'Selected-chat history request should be accepted').toBe(202);
    await page.screenshot({
      path: testInfo.outputPath('selected-chat-history.png'),
      fullPage: true,
    });
  });
});
