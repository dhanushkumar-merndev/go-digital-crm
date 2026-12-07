import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import type { PlatformReportKey } from './platform-contracts';

export { platformReportCatalog, platformReportKeys, reportCsv } from './platform-contracts';
export type { PlatformReportKey } from './platform-contracts';

const cellSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const reportSchema = z.object({
  report: z.string(),
  from: z.string(),
  to: z.string(),
  generated_at: z.string(),
  columns: z.array(z.object({ key: z.string(), label: z.string() })),
  chart: z
    .object({
      kind: z.enum(['bar', 'line']),
      label: z.string(),
      value: z.string(),
      secondary: z.string().optional(),
    })
    .nullable(),
  rows: z.array(z.record(z.string(), cellSchema)),
});

export type PlatformReport = z.infer<typeof reportSchema>;

/** The whole report: every row, never a page of it. */
export async function fetchPlatformReport(input: {
  report: PlatformReportKey;
  from: string;
  to: string;
  signal?: AbortSignal;
}) {
  const request = createClient().rpc('get_platform_report', {
    target_report: input.report,
    target_from: input.from,
    target_to: input.to,
  });
  const { data, error } = await (input.signal ? request.abortSignal(input.signal) : request);
  if (error) throw error;
  return reportSchema.parse(data);
}
