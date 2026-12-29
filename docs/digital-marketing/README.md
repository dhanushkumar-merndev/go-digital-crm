# Digital Marketing desk: Digital Marketing Manager and Digital Marketing Executive

Built 2026-12-21 (owner plan of 2026-12-17). The desk answers three questions every day:
**how many leads came from each source, and were they any good**, **what the ads cost for those
leads**, and **what goes out next**. Content is planned on one calendar, Publer-style: one post
written once for several platforms, bulk WhatsApp, email and SMS sends, drip starts and festival
dates side by side. The Executive writes; the Manager approves before anything reaches a page or a
customer.

## Owner decisions (2026-12-17)

- **Manager and Executive.** `digital_marketing_manager` keeps the route `/digital-marketing`;
  `digital_marketing_executive` now has its own route `/digital-marketing-executive` (it used to
  share the Manager's). Both see everything in their branches.
- **The Manager approves.** An Executive's post, bulk send, drip activation or automation goes to
  the Manager as `PENDING_APPROVAL` (`marketing_approval_requests`). The Manager approves or sends
  it back with a reason (the Executive is told, and sees the reason on the post), and publishes or
  sends directly. A Client Admin or System Administrator counts as a Manager here
  (`app_private.marketing_user_is_lead`). The Executive can take back anything still waiting.
  The Manager also owns Settings, the dealership's own dates and the form field mapping.
  Nobody on the desk connects accounts or sees credentials (AGENTS §15).
- **Google Ads numbers come from the Google Ads API**, once a day and on **Sync now**: spend,
  impressions, clicks and conversions per campaign per day
  (`googleAds:searchStream`, `integrations/src/google_ads.rs`, worker job `google-ads-sync`).
  Google retired developer tokens on 2026-09-09: access now belongs to the Google Cloud project
  that owns `GOOGLE_OAUTH_CLIENT_ID`. Enabling the Google Ads API gives **Test** access (test
  accounts only); reading real accounts needs **Explorer**, applied for on Cloud Console > Google
  Ads API > Overview > Upgrade access level. Then set `GOOGLE_ADS_API_VERSION=v26` (major only)
  on crm-api and crm-worker; `GOOGLE_ADS_DEVELOPER_TOKEN` stays empty. Until the version is set the
  run records `GOOGLE_ADS_API_VERSION_MISSING`; while the project only has Test access Google
  answers `GOOGLE_ADS_PROJECT_NOT_APPROVED`. The Ads page explains both and never shows ₹0.
- **Content planning:** month and week calendar with drag to move, one post for many platforms
  (each with its own text, character limit and preview), AI captions with hashtags and a week of
  ideas (1 Credit a run, refunded when AI fails), Indian festival dates plus the dealership's own
  launches, events and offers, and bulk sends planned on the same calendar.
- **Lead statistics, everything useful:** leads by day by source, quality by source, showroom and
  car splits, response time, and an alert when a source goes quiet.

## The flow

```text
Executive writes a post (Facebook + Instagram…) or a bulk send, picks a day
  -> Send for approval -> Manager: Approve | Not approved (reason) ; Executive: Take back
  -> approved post: queued for its time; the worker publishes it (PUBLISH_REQUESTED)
  -> approved bulk send: sends at its time, HOT first, DORMANT never (AGENTS §9.7)
  -> metrics read back; the Dashboard, Ads and My Performance show what it did
```

- A post that waits past its time goes out when approved ("late").
- An Executive who moves an approved post sends it back for approval; the Manager's moves stand.
- A customer re-rated DORMANT after the campaign was made is skipped at send time
  (`LEAD_IS_DORMANT`).
- A campaign with nothing left to try (sent, failed for good or skipped) is **Finished**.

## Pages (both roles, grouped sidebar)

| Group     | Page                                | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Analytics | **Dashboard**                       | Manager: leads today, cost per lead, ad spend, waiting for you, scheduled next 7 days, quiet sources. Executive: my drafts, waiting for the Manager, sent back to me, my posts next 7 days, leads today, quiet sources. A strip of the next 7 days; Needs action (Manager: approvals with picture and **Approve**; Executive: sent back first with **Edit**); leads by day, leads by source (last 30 days when the month is empty), spend vs CRM leads on two scales.                                                                                                                                                                                     |
| Analytics | **Leads** (`lead-analytics`)        | Tabs **Sources** (opens first) · **Trend** · **Showrooms & cars** · **Response speed** · **Connections** (`?tab=QUALITY`, `BY_DAY`, `BRANCH_MODEL`, `RESPONSE`, `ALERTS`), any period up to 400 days. Sources shows a strip when a lead connection needs attention or a source went quiet. Connections (no period): each connection and portal inbox with health in words, last read and last lead, quiet sources, their history, and form field mapping (Manager). A change names the period it compares with, or says "too few to compare" under 10 leads. Was Lead Analytics + Lead Sources until 2026-12-21; `lead-sources` redirects to Connections. |
| Analytics | **Ads**                             | Tabs **All** · **Meta** · **Google** (`?platform=`). One **Ad accounts** line (details and Sync now in a popover); spend, clicks, CTR, CRM leads and bookings, cost per lead (an empty one says why), budget used; a campaign sheet with its days and each ad as a picture card. **Sync now** shows "Reading now", then says what was read or why not.                                                                                                                                                                                                                                                                                                    |
| Content   | **Content Planner**                 | Month/week calendar (`?view=week`, `?group=` opens a post). Filters Platform · Status · Whose (the Executive starts on Mine); **New ▾** (post or bulk send); a "+" on every day; chips with the post's picture; drag to move; click a festival to plan a post for it.                                                                                                                                                                                                                                                                                                                                                                                     |
| Content   | **Approvals**                       | Waiting · Asked by me · Decided · All, with counts. Each row shows the picture, the first lines, the platforms or the audience ("523 people · HOT · Email"), and **Late** when its time has passed.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Content   | **AI Studio**                       | **Images** (results as pictures, **Use in a post**) and **Captions & ideas** (`?tab=captions`; **Use in a post**, **Plan this**). Without an image provider it says to ask the admin.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Content   | **Asset Library**                   | Pictures and videos for posts and campaigns.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Campaigns | **Bulk Campaigns**                  | Tabs Waiting · Scheduled · Sending · Finished · All; the month's sent, reached, not delivered and waiting; a sheet per send (people by status, why some were not sent). The form shows **About N people** from the same query that creates it; a one-branch person's send is always for their showroom.                                                                                                                                                                                                                                                                                                                                                   |
| Campaigns | **Drip Campaigns**, **Automations** | The Executive's button reads **Ask the Manager to switch on**; a row waiting for the Manager says so.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Campaigns | **Review Results** (`reviews`)      | Read-only: average stars, five-star, sent to Google, three stars or fewer; by showroom and by month; the latest 50. Requests are sent by Customer Relationship and Sales.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| —         | **Reports**                         | Leads by source by day, Source quality, Ad spend & cost per lead, Posts & engagement, Bulk sends, Approvals (Manager only), plus Leads and Marketing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| —         | **My Performance**                  | Posts published, engagement, approved first time, sends, AI images, waiting for the Manager; the Manager also gets **Each person**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| —         | **Settings** (Manager only)         | Tabs **Alerts & approvals** · **Dates** (your own dates first, then the next 90 days of festivals, each can be hidden) · **AI guidance** (what every AI image follows).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

Old links still work: Social Posts opens the Content Planner, Meta / Ad Campaigns and Performance
open Ads, AI Content / Image opens AI Studio (`legacy-redirects.ts`).

## Comments & Reviews (owner plan 2026-12-22)

Tabs **Needs reply** · **Negative** · **Answered by AI** · **All** (`?tab=`); a row opens the comment
(`?comment=`) with its post, the conversation, the AI draft and **Send reply**.

```text
Facebook / Instagram webhook, YouTube and Google every 15 minutes
  -> keyword rule (Facebook, Instagram): private message, optional public answer
  -> positive / neutral / negative (stars, else AI; free)
  -> the rule for that platform and feeling:
       AI answers by itself | AI writes, a person sends | no AI
  -> a reply goes out within about a minute; a failure shows its reason in words
```

- Defaults: positive is answered by AI, neutral and negative get a draft. Negative can never be
  automatic. A reply that names a price, a link or is too long is refused before it is posted.
- The first read of an account looks back 7 days; older comments are kept as "No reply needed".
- `SOCIAL_COMMENTS=off` on crm-worker stops all of it. It is off in the local stack, whose database
  holds real connections; test against fake base URLs only.
- **The admin must reconnect Meta** (comment permissions, `feed` and Instagram `comments` webhook
  fields; Meta App Review for pages outside our own app) **and YouTube** (`youtube.force-ssl`).
- Code: `202612230013_social_comments.sql`, `integrations/src/social_comments.rs`,
  `crm-worker/src/tasks/social_comments.rs`, `ai-comment-reply`, `comments-workspace.tsx`,
  `comment-rules.tsx`.

The Ads campaign sheet also lists each ad (picture, status, dates, spend, results, preview link),
read with the campaign figures (`202612230012_marketing_ad_level.sql`).

## Meta leads: are they used? (owner decision 2026-12-29)

Leads → Sources ends with a card for the leads Facebook and Instagram really gave us (typed-in leads are not
counted): how many nobody contacted yet, how many are contacted, with Sales, booked, **won** (car paid in full) or
lost, by campaign, with the value won. `get_meta_lead_results` reads leads only, for the caller's own branches. It is
for people inside the dealership: **nothing is sent to Meta**. The GM (Lead Source Performance) and the Business Owner
(Marketing) see the same card.

## Quiet-source alert

Every hour (`minute.rs`, step `marketing_alerts`, `run_marketing_source_alerts`): a source and
showroom whose 14-day average is at least the setting (3 a day by default) and that has sent
nothing for the quiet hours (24 by default) alerts the Manager and Executive, once a day
(`marketing_source_alerts`). It clears itself when a lead arrives. The same step reminds the
Manager of approvals waiting longer than the reminder hours.

## AI brand kit (2026-12-22)

Settings → **AI brand kit**, Digital Marketing Manager only; one kit per dealership.

- **Brand guideline**: a PDF (20 MB) and up to 4 sample posters are read by the dealership's own
  OpenRouter or Google AI text model (`crm-worker/src/tasks/ai_brand_guide.rs`, in the per-minute
  pass). 2 Credits, returned on failure. The proposal is compared with what is in use, edited, then
  **Use this** or **Don't use**. A PDF that is not a brand guideline is refused.
- **Logo and contact strip**: `crm-worker/src/brand_image.rs` places the real files on each finished
  picture: the light or dark logo by what is behind it, on a small plate when neither would show. Free,
  and can be switched off per request in AI Studio. A picture that cannot be stamped is kept and says so.
- **Several images** take the ideas hero car, people, close-up, bold and graphic (`IDEAS` in `ai_image.rs`).
- Every guidance change is kept in `ai_image_prompt_versions`; the last ten can be put back.
- Work left by a stopped worker for 30 minutes is queued again and its Credits returned
  (`app_private.release_stuck_ai_work`). Migration `202612230017_ai_image_brand_kit.sql`.

## Code

- Migrations `backend/db/migrations/202612210001…5_marketing_*.sql` (0005 is the UI and flow pass of 2026-12-18): foundation (tables, helpers,
  festival dates, people rules), reads (dashboard, analytics, ads, calendar, approvals,
  performance, settings), work (post groups, approvals, bulk schedule and approval, patches to the
  existing publish, bulk, drip and automation functions) and ads, alerts and reports.
- Rust: `integrations/src/google_ads.rs`, `crm-worker/src/tasks/google_ads.rs`,
  `functions/src/ai_features.rs` (`ai-caption`), `crm-worker/src/tasks/minute.rs`, `push.rs`.
- Web: `src/features/marketing/marketing-desk.tsx` routes the slugs; `marketing-desk-api.ts`,
  `lead-analytics.tsx`, `ads-workspace.tsx`, `content-planner.tsx`, `post-composer.tsx`,
  `post-group-sheet.tsx`, `marketing-approvals.tsx`, `ai-studio.tsx`, `marketing-performance.tsx`.
- Demo: `scripts/sql/demo-digital-marketing-executive-users.sql` (the Executive login for each demo
  organization), `scripts/sql/seed-demo-digital-marketing.sql` and its undo
  `unseed-demo-digital-marketing.sql`. The seed never queues a post or approves a send: the demo
  Meta connection is a real page.
- Tests: `npm run test:marketing:sql` (as the demo users, rolled back),
  `tests/api/digital-marketing-contract.test.ts`, `npm run test:e2e:digital-marketing` and
  `npm run test:e2e:digital-marketing:buttons` (a test page with no credentials, posts a week
  ahead, AI answered in the browser; everything removed afterwards).

## Not in this pass

- Creating or editing ads and budgets in Meta or Google from the CRM (read and analyse only).
- Google Analytics or website traffic; competitor ad spy.
- Posting anything a person did not choose.
