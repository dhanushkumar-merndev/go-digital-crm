// The Digital Marketing desk on screen (docs/digital-marketing/README.md).
//
//   npm run test:e2e:digital-marketing                          headless
//   E2E_VISIBLE_BROWSER=true \
//   E2E_CHROMIUM_EXECUTABLE=~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome \
//   E2E_WINDOW_POSITION=1920,0 npm run test:e2e:digital-marketing   watch it on the right monitor
//
// Local only: it signs in with the development role switcher on http://localhost:3200 as the demo
// Digital Marketing Executive and Manager of "Go Digital Demo Motors (Test Only)".
//   the Executive writes one post for Facebook and Instagram with an AI caption -> it waits -> the
//   Manager approves it on Approvals -> the Manager drags it to another day -> the Executive plans a
//   bulk email, the Manager approves it -> Lead Analytics shows what SQL counts -> Ads shows Meta and
//   Google -> the Manager's Each person, Settings and a launch date.
// Nothing real goes out: posts use a test page connection with no credentials and are scheduled
// days ahead; AI captions are answered in the browser (no Credits); the bulk email is scheduled days
// ahead. Everything the run made is removed at the end.

import { execFileSync } from 'node:child_process';
import { test, expect as baseExpect } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 30_000 });
test.use({ actionTimeout: 30_000, navigationTimeout: 60_000, screenshot: 'only-on-failure' });

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3200';
const pause = Number(process.env.E2E_STEP_PAUSE ?? (process.env.E2E_VISIBLE_BROWSER ? 1200 : 0));
const run = Date.now().toString(36).toUpperCase();
const org = 'Go Digital Demo Motors (Test Only)';
const postTitle = `E2E Diwali Nexon ${run}`;
const bulkName = `E2E year-end email ${run}`;
const testPage = `E2E test page ${run}`;
const assetName = `E2E banner ${run}`;
const launchName = `E2E launch ${run}`;
const roleLabels = {
  'digital-marketing': 'Digital Marketing Manager',
  'digital-marketing-executive': 'Digital Marketing Executive',
};

/** One SQL script against the local database; returns the last line that is JSON. */
function sql(query) {
  const out = execFileSync(
    'docker',
    [
      'exec',
      '-i',
      'gdm-local-db-1',
      'psql',
      '-X',
      '-U',
      'postgres',
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    { input: query, encoding: 'utf8' },
  ).trim();
  for (const line of out.split('\n').reverse()) {
    try {
      return JSON.parse(line);
    } catch {
      // not JSON, keep looking
    }
  }
  return null;
}

async function signInAs(page, role) {
  await page.goto(`${baseURL}/login`, { waitUntil: 'domcontentloaded' });
  const choice = page.getByRole('button', { name: new RegExp(`^${roleLabels[role]}\\b`) }).first();
  await expect(async () => {
    if (!(await choice.isVisible())) {
      await page.getByRole('button', { name: /Open development role switcher/ }).click();
    }
    await choice.click({ timeout: 3_000 });
  }).toPass({ timeout: 60_000 });
  await page.waitForURL(new RegExp(`/${role}/`), { timeout: 60_000 });
}

async function show(page, path) {
  await page.goto(`${baseURL}${path}`, { waitUntil: 'domcontentloaded' });
  if (pause) await page.waitForTimeout(pause);
}

/** Picks an option in the Select whose trigger has this accessible name. */
async function choose(page, scope, triggerName, option) {
  await scope.getByRole('combobox', { name: triggerName, exact: true }).click();
  await page.getByRole('option', { name: option }).first().click();
}

function istDate(offsetDays) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(
    new Date(Date.now() + offsetDays * 86_400_000),
  );
}

const group = () =>
  sql(`select json_build_object('id', g.id, 'status', g.status, 'view', app_private.post_group_view_status(g.id),
         'day', (g.scheduled_for at time zone 'Asia/Kolkata')::date,
         'queued', (select count(*) from public.social_posts p where p.group_id = g.id and p.status = 'PUBLISH_REQUESTED'
                    and p.next_attempt_at > now() + interval '1 day'),
         'posts', (select count(*) from public.social_posts p where p.group_id = g.id and p.status <> 'CANCELLED'))
       from public.social_post_groups g where g.title = '${postTitle}';`);

if (process.env.E2E_CHROMIUM_EXECUTABLE) {
  const visible = process.env.E2E_VISIBLE_BROWSER === 'true';
  const position = process.env.E2E_WINDOW_POSITION;
  test.use({
    launchOptions: {
      executablePath: process.env.E2E_CHROMIUM_EXECUTABLE,
      ...(visible
        ? {
            headless: false,
            args: [
              '--start-fullscreen',
              `--window-position=${position ?? '0,0'}`,
              '--window-size=1920,1080',
              ...(position ? ['--ozone-platform=x11', '--class=gdm-e2e'] : []),
            ],
          }
        : {}),
    },
    viewport: visible ? null : { width: 1600, height: 1000 },
  });
}

test.describe('Digital Marketing: from a post to the numbers', () => {
  test.describe.configure({ mode: 'serial', timeout: 600_000 });
  const state = { startedAt: null, settings: null };

  test.beforeAll(() => {
    state.startedAt = sql(`select to_json(now());`);
    state.settings = sql(`select to_json(s) from public.marketing_settings s
      join public.organizations o on o.id = s.organization_id where o.name = '${org}';`);
    // A page connection that can never post (no credential), and a picture for Instagram.
    sql(`
      select set_config('request.jwt.claims', '{"role":"service_role"}', false);
      insert into public.connected_accounts (organization_id, provider_key, display_name, scope_mode, status, created_by)
      select o.id, 'meta', '${testPage}', 'ALL_BRANCHES', 'CONNECTED',
        (select p.id from public.profiles p join public.user_role_assignments a on a.user_id = p.id and a.active
         join public.roles r on r.id = a.role_id and r.role_key = 'client_admin'
         where p.organization_id = o.id and p.active limit 1)
      from public.organizations o where o.name = '${org}';
      with file_row as (
        insert into public.object_files (organization_id, branch_id, resource_type, resource_id, bucket, object_key,
          mime_type, size_bytes, checksum, uploaded_by, original_file_name)
        select o.id, b.id, 'marketing_asset', gen_random_uuid(), 'test', 'marketing/e2e-${run}.png', 'image/png', 1000,
          'test', (select id from public.profiles where email = 'digital-marketing-manager@demo.go-digital.invalid'),
          'e2e.png'
        from public.organizations o join public.branches b on b.organization_id = o.id and b.name = 'Bengaluru Demo Showroom'
        where o.name = '${org}' returning *)
      insert into public.marketing_assets (organization_id, branch_id, object_file_id, name, source, created_by)
      select organization_id, branch_id, id, '${assetName}', 'UPLOADED', uploaded_by from file_row;`);
  });

  test.afterAll(() => {
    if (!state.startedAt) return;
    sql(`
      begin;
      create temp table run_groups as select id from public.social_post_groups where title like 'E2E %${run}';
      create temp table run_bulk as select id from public.bulk_campaigns where name = '${bulkName}';
      create temp table run_approvals as select id from public.marketing_approval_requests
        where resource_id in (select id from run_groups union all select id from run_bulk);
      delete from public.notifications where created_at >= '${state.startedAt}'
        and (resource_id in (select id from run_groups) or resource_id in (select id from run_bulk)
             or resource_id in (select id from run_approvals));
      delete from public.marketing_events where post_group_id in (select id from run_groups)
        or bulk_campaign_id in (select id from run_bulk) or approval_id in (select id from run_approvals);
      delete from public.marketing_approval_requests where id in (select id from run_approvals);
      delete from public.social_posts where group_id in (select id from run_groups);
      delete from public.social_post_groups where id in (select id from run_groups);
      delete from public.bulk_campaign_recipients where campaign_id in (select id from run_bulk);
      delete from public.bulk_campaigns where id in (select id from run_bulk);
      delete from public.marketing_occasions where name = '${launchName}';
      delete from public.marketing_assets where name = '${assetName}';
      delete from public.object_files where object_key = 'marketing/e2e-${run}.png';
      select set_config('request.jwt.claims', '{"role":"service_role"}', true);
      delete from public.connected_accounts where display_name = '${testPage}';
      ${
        state.settings
          ? `update public.marketing_settings set quiet_source_hours = ${state.settings.quiet_source_hours},
               version = version + 1 where organization_id = '${state.settings.organization_id}';`
          : ''
      }
      commit;`);
  });

  test('F1 The Executive writes one post for Facebook and Instagram with an AI caption', async ({
    page,
  }) => {
    // AI captions answered in the browser: no Credits, no provider.
    await page.route('**/functions/v1/ai-caption', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          error: null,
          request_id: 'e2e',
          data: {
            mode: 'CAPTIONS',
            credits_charged: 1,
            captions: [
              {
                platform: 'FACEBOOK',
                options: ['Drive home the Nexon this Diwali.'],
                hashtags: ['#Nexon'],
              },
              {
                platform: 'INSTAGRAM',
                options: ['Nexon. Diwali. Home.'],
                hashtags: ['#NexonDiwali'],
              },
            ],
          },
        }),
      }),
    );
    await signInAs(page, 'digital-marketing-executive');
    await show(page, '/digital-marketing-executive/content-planner');
    // Four days ahead, so nothing is due while the test runs.
    const day = istDate(4);
    if (!(await page.locator(`[data-day="${day}"]`).count())) {
      await page.locator('main').getByRole('button', { name: 'Next', exact: true }).click();
    }
    await page.getByRole('button', { name: `New post on ${day}` }).click();
    const composer = page.getByRole('dialog', { name: 'New post' });
    await expect(composer).toBeVisible();
    await composer.getByRole('textbox', { name: 'Title' }).fill(postTitle);
    // Pictures are a grid now: pick by its name.
    await composer.getByRole('radio', { name: assetName }).click();
    await expect(composer.getByRole('radio', { name: assetName })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await composer.getByRole('button', { name: 'Facebook', exact: true }).click();
    await composer.getByRole('button', { name: 'Instagram', exact: true }).click();
    for (const platform of ['Facebook', 'Instagram']) {
      await composer.getByRole('tab', { name: platform, exact: true }).click();
      await choose(page, composer, `${platform} account`, testPage);
    }
    await composer.getByRole('button', { name: 'Write with AI' }).click();
    const ai = page.getByRole('dialog', { name: 'Write with AI' });
    await ai.getByRole('textbox', { name: 'Topic' }).fill('Diwali offer on the Nexon');
    await ai.getByRole('button', { name: 'Write · 1 Credit' }).click();
    await ai.getByRole('button', { name: 'Use' }).first().click();
    await ai.getByRole('button', { name: 'Use' }).nth(1).click();
    await page.keyboard.press('Escape');
    await expect(ai).toBeHidden();
    await composer.getByRole('tab', { name: 'Instagram', exact: true }).click();
    await expect(composer.getByRole('textbox', { name: 'Instagram text' })).toHaveValue(
      /Nexon\. Diwali\. Home\./,
    );
    await composer
      .getByRole('textbox', { name: 'Note for the Manager' })
      .fill('Offer checked with Sales');
    await composer.getByRole('button', { name: 'Send for approval' }).click();
    await expect(composer).toBeHidden();
    await expect.poll(() => group()?.status).toBe('PENDING_APPROVAL');
    expect(group().posts).toBe(2);
    expect(group().day).toBe(day);
    expect(group().queued).toBe(0);
  });

  test('F2 The Manager approves it on Approvals; it is scheduled, not sent', async ({ page }) => {
    await signInAs(page, 'digital-marketing');
    await show(page, '/digital-marketing/approvals');
    const row = page.locator('tr', { hasText: postTitle });
    await expect(row).toBeVisible();
    await expect(row.getByText('Offer checked with Sales')).toBeVisible();
    await row.getByRole('button', { name: `Approve ${postTitle}` }).click();
    await expect.poll(() => group()?.status).toBe('APPROVED');
    // Both posts wait in the queue for their day (more than a day away), and nothing went out.
    expect(group().queued).toBe(2);
    expect(group().view).toBe('SCHEDULED');
  });

  test('F3 The Manager drags the post to another day on the calendar', async ({ page }) => {
    const target = istDate(5);
    await signInAs(page, 'digital-marketing');
    await show(page, '/digital-marketing/content-planner');
    if (!(await page.locator(`[data-day="${istDate(4)}"]`).count())) {
      await page.locator('main').getByRole('button', { name: 'Next', exact: true }).click();
    }
    const chip = page.getByRole('button', { name: new RegExp(`^${postTitle}`) });
    await expect(chip).toBeVisible();
    await chip.dragTo(page.locator(`[data-day="${target}"]`).first());
    await expect.poll(() => group()?.day).toBe(target);
    expect(group().status).toBe('APPROVED');
    expect(group().queued).toBe(2);
  });

  test('F4 The Executive plans a bulk email; the Manager approves it for its time', async ({
    page,
  }) => {
    await signInAs(page, 'digital-marketing-executive');
    await show(page, '/digital-marketing-executive/bulk-campaigns');
    const dialog = page.getByRole('dialog', { name: 'New bulk send' });
    // The first press can land before the page is ready; press until the form opens.
    await expect(async () => {
      if (!(await dialog.isVisible()))
        await page.getByRole('button', { name: /New bulk send/ }).click();
      await expect(dialog).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await dialog.getByRole('textbox', { name: 'Campaign name' }).fill(bulkName);
    await dialog.getByRole('combobox', { name: 'Approved template' }).click();
    await page.getByRole('option').first().click();
    await dialog.getByRole('combobox', { name: 'Temperature' }).click();
    await page.getByRole('option', { name: 'HOT only' }).click();
    // The form counts the audience before creating it; the campaign must hold that many.
    const counted = dialog.getByText(/About [\d,]+ people/);
    await expect(counted).toBeVisible();
    await expect(async () => {
      const first = await counted.textContent();
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(await counted.textContent()).toBe(first);
    }).toPass({ timeout: 15_000 });
    const about = Number(
      (await counted.textContent())?.match(/About ([\d,]+)/)?.[1].replaceAll(',', ''),
    );
    await dialog.getByRole('button', { name: /Send for approval/ }).click();
    await expect(dialog).toBeHidden();
    expect(
      sql(`select to_json(recipient_count) from public.bulk_campaigns where name = '${bulkName}';`),
    ).toBe(about);
    const bulk = () =>
      sql(`select json_build_object('status', status, 'at', scheduled_for, 'future', coalesce(scheduled_for > now(), false))
           from public.bulk_campaigns where name = '${bulkName}';`);
    await expect.poll(() => bulk()?.status).toBe('PENDING_APPROVAL');
    // Make sure it is days ahead before anyone approves it.
    sql(
      `update public.bulk_campaigns set scheduled_for = now() + interval '3 days' where name = '${bulkName}';`,
    );

    await signInAs(page, 'digital-marketing');
    await show(page, '/digital-marketing/bulk-campaigns');
    const row = page.locator('tr', { hasText: bulkName });
    await row.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect.poll(() => bulk()?.status).toBe('QUEUED');
    expect(bulk().future).toBe(true);
  });

  test('F5 Lead Analytics shows the numbers the database counts', async ({ page }) => {
    const from = istDate(-29);
    const to = istDate(0);
    const expected = sql(`select to_json(count(*)) from public.leads l
      join public.organizations o on o.id = l.organization_id
      join public.branches b on b.id = l.branch_id and b.name = 'Bengaluru Demo Showroom'
      where o.name = '${org}' and l.deleted_at is null
        and l.created_at >= ('${from}'::date::timestamp at time zone 'Asia/Kolkata')
        and l.created_at < (('${to}'::date + 1)::timestamp at time zone 'Asia/Kolkata');`);
    await signInAs(page, 'digital-marketing-executive');
    await show(page, '/digital-marketing-executive/lead-analytics?tab=BY_DAY');
    const period = page
      .getByText('In the period', { exact: true })
      .locator('xpath=ancestor::*[contains(@class, "rounded")][1]');
    await expect(period).toContainText(String(expected));
    for (const [tab, heading] of [
      ['Sources', 'Quality by source'],
      ['Showrooms & cars', 'Leads by showroom'],
      ['Response speed', 'How fast each source is answered'],
      ['Connections', 'Lead connections'],
    ]) {
      await page.getByRole('tab', { name: tab }).click();
      await expect(page.getByText(heading).first()).toBeVisible();
    }
  });

  test('F6 Ads shows Meta and Google', async ({ page }) => {
    await signInAs(page, 'digital-marketing');
    await show(page, '/digital-marketing/ads?platform=GOOGLE_ADS');
    await expect(page.getByText('Sample · Search · Nexon').first()).toBeVisible();
    await page.getByRole('tab', { name: 'Meta' }).click();
    await expect(page.getByText('Sample · Search · Nexon')).toHaveCount(0);
  });

  test("F7 The Manager's Each person, Settings and a launch date", async ({ page }) => {
    await signInAs(page, 'digital-marketing');
    await show(page, '/digital-marketing/my-performance');
    await expect(page.getByText('Each person').first()).toBeVisible();
    await expect(page.getByText('Demo Digital Marketing Executive').first()).toBeVisible();
    // Settings and dates are their own page now (Manager only).
    await expect(page.getByRole('button', { name: 'Save settings' })).toHaveCount(0);
    await show(page, '/digital-marketing/settings');
    const hours = page.getByRole('spinbutton', { name: 'Quiet after (hours)' });
    await hours.fill('30');
    await page.getByRole('button', { name: 'Save settings' }).click();
    await expect
      .poll(() =>
        sql(`select to_json(s.quiet_source_hours) from public.marketing_settings s
        join public.organizations o on o.id = s.organization_id where o.name = '${org}';`),
      )
      .toBe(30);
    await page.getByRole('tab', { name: 'Dates' }).click();
    await page.getByRole('button', { name: 'Add a date' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a date' });
    await dialog.getByRole('textbox', { name: 'Name' }).fill(launchName);
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(launchName).first()).toBeVisible();

    await signInAs(page, 'digital-marketing-executive');
    await show(page, '/digital-marketing-executive/dashboard');
    // The Executive's own numbers, and no Settings page in their sidebar.
    await expect(page.getByText('Waiting for the Manager').first()).toBeVisible();
    await expect(page.getByText('My drafts').first()).toBeVisible();
    await expect(page.locator('aside nav a[href$="/settings"]')).toHaveCount(0);
  });
});
