// Every other button on the Digital Marketing desk (the main path is digital-marketing-flow.spec.mjs).
//
//   npm run test:e2e:digital-marketing:buttons
//
// Local only, on http://localhost:3200 with the development role switcher, as the demo Digital
// Marketing Manager and Executive of "Go Digital Demo Motors (Test Only)".
// Nothing real goes out: posts use a test page connection with no credentials and sit a week
// ahead; bulk sends are sent back or taken back before their time; AI is answered in the browser.
// Everything the run made is removed at the end.

import { execFileSync } from 'node:child_process';
import { test, expect as baseExpect } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 30_000 });
test.use({ actionTimeout: 30_000, navigationTimeout: 60_000, screenshot: 'only-on-failure' });

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3200';
const run = Date.now().toString(36).toUpperCase();
const org = 'Go Digital Demo Motors (Test Only)';
const testPage = `E2E test page ${run}`;
const titles = {
  rejected: `E2E sent back ${run}`,
  takeBack: `E2E taken back ${run}`,
  cancel: `E2E cancelled ${run}`,
};
const bulkNames = { rejected: `E2E bulk sent back ${run}`, takeBack: `E2E bulk taken back ${run}` };
const occasionName = `E2E showroom date ${run}`;
const roleLabels = {
  'digital-marketing': 'Digital Marketing Manager',
  'digital-marketing-executive': 'Digital Marketing Executive',
};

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

/** Runs one statement as a demo user (an aal2 session made and removed around it). */
function asUser(email, statement) {
  return sql(`
    begin;
    select id as uid from public.profiles where email = '${email}' \\gset
    insert into auth.sessions (id, user_id, created_at, updated_at, aal)
    values ('00000000-0000-4000-8000-00000000e2e0', :'uid', now(), now(), 'aal2');
    select set_config('request.jwt.claims', json_build_object('sub', :'uid', 'role', 'authenticated',
      'aal', 'aal2', 'session_id', '00000000-0000-4000-8000-00000000e2e0')::text, true);
    select to_json((${statement}));
    delete from auth.sessions where id = '00000000-0000-4000-8000-00000000e2e0';
    commit;`);
}
const exe = 'digital-marketing-executive@demo.go-digital.invalid';
const mgr = 'digital-marketing-manager@demo.go-digital.invalid';

const groupState = (title) =>
  sql(`select json_build_object('id', id, 'status', status, 'reason', rejection_reason)
       from public.social_post_groups where title = '${title}';`);
const bulkState = (name) =>
  sql(`select json_build_object('id', id, 'status', status, 'reason', rejection_reason)
       from public.bulk_campaigns where name = '${name}';`);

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

if (process.env.E2E_CHROMIUM_EXECUTABLE) {
  test.use({
    launchOptions: { executablePath: process.env.E2E_CHROMIUM_EXECUTABLE },
    viewport: { width: 1600, height: 1000 },
  });
}

test.describe('Digital Marketing: every other button', () => {
  test.describe.configure({ mode: 'serial', timeout: 300_000 });
  const state = { ready: false, settings: null };

  test.beforeAll(() => {
    state.settings = sql(`select to_json(s) from public.marketing_settings s
      join public.organizations o on o.id = s.organization_id where o.name = '${org}';`);
    const account = sql(`
      select set_config('request.jwt.claims', '{"role":"service_role"}', false);
      insert into public.connected_accounts (organization_id, provider_key, display_name, scope_mode, status, created_by)
      select o.id, 'meta', '${testPage}', 'ALL_BRANCHES', 'CONNECTED',
        (select p.id from public.profiles p join public.user_role_assignments a on a.user_id = p.id and a.active
         join public.roles r on r.id = a.role_id and r.role_key = 'client_admin'
         where p.organization_id = o.id and p.active limit 1)
      from public.organizations o where o.name = '${org}' returning to_json(id);`);
    const branch = sql(`select to_json(b.id) from public.branches b join public.organizations o
      on o.id = b.organization_id where o.name = '${org}' and b.name = 'Bengaluru Demo Showroom';`);
    // Three posts waiting for the Manager, a week ahead (India 10 am).
    for (const [index, title] of Object.values(titles).entries()) {
      asUser(
        exe,
        `public.save_post_group(null, null, jsonb_build_object('title', '${title}', 'branch_id', '${branch}',
          'scheduled_for', ((current_date + ${7 + index})::timestamp + time '10:00') at time zone 'Asia/Kolkata',
          'posts', jsonb_build_array(jsonb_build_object('platform', 'FACEBOOK',
            'content', 'Test post ${run}', 'connected_account_id', '${account}'))),
          'SUBMIT', gen_random_uuid())`,
      );
    }
    // Two bulk emails waiting for the Manager, a week ahead, to HOT leads only.
    for (const name of Object.values(bulkNames)) {
      asUser(
        exe,
        `public.create_bulk_campaign('${name}', 'EMAIL',
          (select t.id from public.templates t join public.organizations o on o.id = t.organization_id
           where o.name = '${org}' and t.channel = 'EMAIL' and upper(t.status) = 'APPROVED'
             and t.deleted_at is null order by t.created_at limit 1),
          '{}'::jsonb, null, '${branch}', '{"temperature": ["HOT"]}'::jsonb, gen_random_uuid(),
          now() + interval '7 days')`,
      );
    }
    asUser(
      mgr,
      `public.save_marketing_occasion(null, null, jsonb_build_object('date', current_date + 20,
        'name', '${occasionName}', 'kind', 'EVENT', 'branch_id', '${branch}'), false)`,
    );
    state.ready = true;
  });

  test.afterAll(() => {
    if (!state.ready) return;
    sql(`
      begin;
      create temp table run_groups as select id from public.social_post_groups where title like 'E2E %${run}';
      create temp table run_bulk as select id from public.bulk_campaigns where name like 'E2E %${run}';
      create temp table run_approvals as select id from public.marketing_approval_requests
        where resource_id in (select id from run_groups union all select id from run_bulk);
      delete from public.notifications
        where resource_id in (select id from run_groups union all select id from run_bulk
                              union all select id from run_approvals);
      delete from public.marketing_events where post_group_id in (select id from run_groups)
        or bulk_campaign_id in (select id from run_bulk) or approval_id in (select id from run_approvals);
      delete from public.marketing_approval_requests where id in (select id from run_approvals);
      delete from public.social_posts where group_id in (select id from run_groups);
      delete from public.social_post_groups where id in (select id from run_groups);
      delete from public.bulk_campaign_recipients where campaign_id in (select id from run_bulk);
      delete from public.bulk_campaigns where id in (select id from run_bulk);
      delete from public.marketing_occasions where name = '${occasionName}';
      select set_config('request.jwt.claims', '{"role":"service_role"}', true);
      delete from public.connected_accounts where display_name = '${testPage}';
      ${
        state.settings
          ? `update public.marketing_settings set show_festivals = ${state.settings.show_festivals},
               version = version + 1 where organization_id = '${state.settings.organization_id}';`
          : ''
      }
      commit;`);
  });

  test('B1 The Manager sends a post back with a reason; the Executive sees why', async ({
    page,
  }) => {
    const group = groupState(titles.rejected);
    await signInAs(page, 'digital-marketing');
    await page.goto(`${baseURL}/digital-marketing/content-planner?group=${group.id}`);
    const sheet = page.getByRole('dialog').filter({ hasText: titles.rejected });
    await sheet.getByRole('button', { name: 'Not approved' }).click();
    const reason = page.getByRole('dialog', { name: `Not approve · ${titles.rejected}` });
    await reason.getByRole('textbox').fill('Use the new Nexon picture');
    await reason.getByRole('button', { name: 'Send back' }).click();
    await expect.poll(() => groupState(titles.rejected)?.status).toBe('REJECTED');
    expect(groupState(titles.rejected).reason).toBe('Use the new Nexon picture');

    await signInAs(page, 'digital-marketing-executive');
    await page.goto(`${baseURL}/digital-marketing-executive/content-planner?group=${group.id}`);
    const mine = page.getByRole('dialog').filter({ hasText: titles.rejected });
    await expect(mine.getByText('Use the new Nexon picture').first()).toBeVisible();
    await page.keyboard.press('Escape');
    await page.goto(`${baseURL}/digital-marketing-executive/dashboard`);
    await expect(page.getByText('Sent back to me').first()).toBeVisible();
    await expect(page.getByText(titles.rejected).first()).toBeVisible();
    await page.goto(`${baseURL}/digital-marketing-executive/content-planner?group=${group.id}`);
    // The Executive edits it and sends it again.
    await mine.getByRole('button', { name: 'Edit' }).click();
    const composer = page.getByRole('dialog', { name: `Edit · ${titles.rejected}` });
    await composer
      .getByRole('textbox', { name: 'Facebook text' })
      .fill(`Test post ${run}, new picture`);
    await composer.getByRole('button', { name: 'Send for approval' }).click();
    await expect.poll(() => groupState(titles.rejected)?.status).toBe('PENDING_APPROVAL');
  });

  test('B2 The Executive takes a waiting post back on Approvals', async ({ page }) => {
    await signInAs(page, 'digital-marketing-executive');
    await page.goto(`${baseURL}/digital-marketing-executive/approvals`);
    await expect(page.getByRole('button', { name: /^Approve / })).toHaveCount(0);
    const row = page.locator('tr', { hasText: titles.takeBack });
    await row.getByRole('button', { name: 'Take back' }).click();
    await expect.poll(() => groupState(titles.takeBack)?.status).toBe('DRAFT');
  });

  test('B3 The Manager cancels a post with a reason', async ({ page }) => {
    const group = groupState(titles.cancel);
    await signInAs(page, 'digital-marketing');
    await page.goto(`${baseURL}/digital-marketing/content-planner?group=${group.id}`);
    const sheet = page.getByRole('dialog').filter({ hasText: titles.cancel });
    await sheet.getByRole('button', { name: 'Cancel post' }).click();
    const reason = page.getByRole('dialog', { name: `Cancel · ${titles.cancel}` });
    await reason.getByRole('textbox').fill('Offer withdrawn');
    await reason.getByRole('button', { name: 'Cancel post' }).click();
    await expect.poll(() => groupState(titles.cancel)?.status).toBe('CANCELLED');
  });

  test('B4 Bulk: the Manager sends one back; the Executive takes the other back', async ({
    page,
  }) => {
    await signInAs(page, 'digital-marketing');
    await page.goto(`${baseURL}/digital-marketing/bulk-campaigns`);
    const waiting = page.locator('tr', { hasText: bulkNames.rejected });
    await waiting.getByRole('button', { name: 'Not approved' }).click();
    const reason = page.getByRole('dialog').filter({ hasText: 'Reason' });
    await reason.getByRole('textbox').fill('Wait for the January offer');
    await reason.getByRole('button', { name: 'Send back' }).click();
    await expect.poll(() => bulkState(bulkNames.rejected)?.status).toBe('REJECTED');

    await signInAs(page, 'digital-marketing-executive');
    await page.goto(`${baseURL}/digital-marketing-executive/bulk-campaigns`);
    await expect(page.locator('tr', { hasText: bulkNames.rejected })).toContainText(
      'Wait for the January offer',
    );
    await page
      .locator('tr', { hasText: bulkNames.takeBack })
      .getByRole('button', { name: 'Take back' })
      .click();
    await expect.poll(() => bulkState(bulkNames.takeBack)?.status).toBe('CANCELLED');
    const open = sql(`select to_json(count(*)) from public.bulk_campaign_recipients r
      join public.bulk_campaigns b on b.id = r.campaign_id
      where b.name like 'E2E bulk % ${run}' and r.status in ('QUEUED', 'SENDING');`);
    expect(open).toBe(0);
  });

  test('B5 AI Studio writes captions and a week of ideas (answered in the browser)', async ({
    page,
  }) => {
    await page.route('**/functions/v1/ai-caption', async (route) => {
      const body = route.request().postDataJSON();
      const data =
        body?.mode === 'IDEAS'
          ? {
              mode: 'IDEAS',
              credits_charged: 1,
              ideas: [
                {
                  day: 'Monday',
                  title: 'Owner stories',
                  caption: 'Meet the Raos and their Harrier.',
                },
                {
                  day: 'Friday',
                  title: 'Weekend drive',
                  caption: 'Book a test drive this weekend.',
                },
              ],
            }
          : {
              mode: 'CAPTIONS',
              credits_charged: 1,
              captions: [
                { platform: 'FACEBOOK', options: ['Nexon, ready for you.'], hashtags: ['#Nexon'] },
              ],
            };
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, error: null, request_id: 'e2e', data }),
      });
    });
    await signInAs(page, 'digital-marketing-executive');
    await page.goto(`${baseURL}/digital-marketing-executive/ai-studio?tab=captions`);
    await page.getByRole('textbox', { name: 'Topic' }).fill('Nexon year-end');
    await page.getByRole('button', { name: 'Write · 1 Credit' }).click();
    await expect(page.getByText('Nexon, ready for you.').first()).toBeVisible();
    await page.getByRole('tab', { name: 'Ideas for the week' }).click();
    await page.getByRole('button', { name: 'Write · 1 Credit' }).click();
    await expect(page.getByText('Owner stories').first()).toBeVisible();
    await expect(page.getByText('Book a test drive this weekend.').first()).toBeVisible();
  });

  test('B6 Settings: festivals off and on; a dealership date removed', async ({ page }) => {
    await signInAs(page, 'digital-marketing');
    await page.goto(`${baseURL}/digital-marketing/settings`);
    const festivals = page.getByRole('switch', { name: 'Festivals on the calendar' });
    const before = await festivals.isChecked();
    await festivals.click();
    await page.getByRole('button', { name: 'Save settings' }).click();
    const enabled = () =>
      sql(`select to_json(s.show_festivals) from public.marketing_settings s
           join public.organizations o on o.id = s.organization_id where o.name = '${org}';`);
    await expect.poll(enabled).toBe(!before);
    await page.reload();
    await page.getByRole('switch', { name: 'Festivals on the calendar' }).click();
    await page.getByRole('button', { name: 'Save settings' }).click();
    await expect.poll(enabled).toBe(before);

    await page.getByRole('tab', { name: 'Dates' }).click();
    await page.getByRole('button', { name: `Remove ${occasionName}` }).click();
    const confirm = page.getByRole('alertdialog');
    if (await confirm.isVisible().catch(() => false)) {
      await confirm.getByRole('button', { name: /Remove/ }).click();
    }
    await expect
      .poll(() =>
        sql(`select to_json(count(*)) from public.marketing_occasions
             where name = '${occasionName}' and deleted_at is null;`),
      )
      .toBe(0);
  });
});
