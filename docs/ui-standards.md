# Web UI standards (the Telecaller look)

The Telecaller pages are the reference. The owner approved this look, and it was rolled out to the
Super Admin and Inventory pages on 2026-12-07–08. Build every new page with these parts from the
start, so a page is never built once and then restyled. AGENTS.md §5 and §52 still apply; this file
only names the concrete components.

## Page frame

| Need                          | Use                                                                             | Rule                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Page title, subtitle, buttons | `PageShell` + `PageHeader` (`components/shared/page-header.tsx`)                | **Refresh is always the rightmost control.** Put any date picker just before it.                           |
| Dashboard refresh             | `DashboardRefreshControl` (`features/dashboards/dashboard-refresh-control.tsx`) | Shows "Last synced HH:MM · 3/3" and enforces 3 refreshes a minute. Pass `refresh={false}` to `PageHeader`. |
| Date range for a page         | `PerformanceDateRangeSelector`                                                  | Presets (Today … Last month, All time) plus a custom From / To.                                            |
| Date range filter in a list   | `DateRangeField` (opens `DateRangeDialog`)                                      | Never `<Input type="date">`.                                                                               |
| One date in a form            | `DatePickerInput` (`components/ui/date-picker-input.tsx`)                       | Add a separate time input when a time is needed.                                                           |

## Surfaces

- **Cards are flat:** `border-slate-200/90`, no shadow, radius `0.75rem`, white on the cool grey canvas.
- **Text colours:** `text-heading` for titles and KPI numbers, `text-heading-soft` for labels, table headers and cells, `--label` for filter labels.
- **KPIs:** `KpiGrid`, with columns that divide evenly (4 or 6, never 7). Use `FilterMetricCard` when clicking a KPI filters the list below it.
- **Charts:** `EChart` only. Lines are for trends over time; use bar for comparisons, donut for shares and funnel for stages, and don't default to lines. For a small donut, use `hideLegend` and write the legend beside it with counts and percentages.
- **Images:** `CatalogThumbnail`, with URLs from `useCatalogCoverUrls` / `useObjectImageUrls` / `resolveEntityImageUrl` (`lib/media-urls.ts`). Fall back to `fallbackVehicleImage`. Any other stored picture: `StoredPicture`, which shows a plain mark when it cannot load.

## Lists

- Wrap filters and table in `.sales-consultant-list-card`: labelled `h-8` filter controls, uppercase `bg-slate-50` header row.
- Tabs over a list use `UnderlineTabs` (blue underline, a count chip on every tab, Clear filters and Export in `rightSlot`). Use **one** tab strip; put rarer statuses in a Status select.
- The table must fit the screen: no `min-w-[…]` forcing a horizontal scroll. Truncate long text with a `title` tooltip, and merge related columns (for example, Activity = last activity over created date).
- Page size (25 / 50 / 100) lives in `TablePagination` at the bottom, not in the filter bar.
- Status is a `StatusBadge`. When a row needs attention, say why in a line of text under the badge, not with an unexplained dot.

## Dialogs and side panels

- **Forms:** `FormDialog` + `FormDialogSection` + `FormDialogField`.
  - The header stays fixed, the body scrolls, and Cancel / Submit are pinned at the bottom.
  - Required fields carry `*`, optional ones say "(optional)".
- **Detail or preview:** `Sheet`, which opens on the **right** by default.
  - Same frame: fixed header, scrolling body, pinned action footer.
- **Confirming something destructive:** `AlertDialog`.
- **Field layout inside a section:** text areas and checkboxes take the whole row. Use
  `FormDialogCheckbox`, which puts the explanation under the label; never put a checkbox beside a
  text area. Errors show inside the dialog above the footer, not as a toast.

## Page order

Header (actions on the right, Refresh last) → **one** `UnderlineTabs` row straight under the
header, with counts and no buttons in it → KPI row → filter card → table → `TablePagination`.
When a page shows a second workspace (Stock Transfer's list, Stock Allocation's queue), the page
owns that tab row and passes the selected tab down, so there is still only one row.

## Refusals and errors

A refusal says what happened and offers the fix in the same place (`ErrorWithFix`): e.g. a demo
car with booked drives lists those drives with **Move to another car** / **Send back to wait**.
Never show a raw error code; map it to a sentence that says what to do next. A side task that
fails (a photo upload) must not lose the main form: save without it and say so in an amber toast.

## Copy

Say exactly what a number is ("Failed sign-ins (24h)", "Cars on the way · 3 orders"). Give units and periods. Don't leave a bare count without a label.

No coloured left edge on cards or rows (owner decision 2026-12-28). Show urgency with the number's
colour, an icon or a badge.
