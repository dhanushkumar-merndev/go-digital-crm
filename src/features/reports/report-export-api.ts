import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import type { ReportExportQuery, ReportKind } from './report-export-query';

const nullableUuid = z.uuid().nullable();
const recordSchema = z.object({
  id: z.uuid(),
  report_key: z.string(),
  file_format: z.enum(['CSV', 'XLSX', 'PDF']).catch('CSV'),
  branch_id: nullableUuid,
  requested_by: z.uuid(),
  requested_by_name: z.string().nullable(),
  status: z.enum(['QUEUED', 'PROCESSING', 'READY', 'RETRY', 'FAILED', 'EXPIRED', 'CANCELLED']),
  object_file_id: nullableUuid,
  safe_error_code: z.string().nullable(),
  expires_at: z.string().nullable(),
  completed_at: z.string().nullable(),
  created_at: z.string(),
  period_from: z.string().nullable().optional(),
  period_to: z.string().nullable().optional(),
  branch_name: z.string().nullable().optional(),
});
export type ReportExportRecord = z.infer<typeof recordSchema>;
const chartDatum = z.object({ name: z.string(), value: z.coerce.number().nonnegative() });
const pageSchema = z.object({
  organization_id: z.uuid(),
  records: z.array(recordSchema),
  total: z.coerce.number().int().nonnegative(),
  kpis: z.object({
    ready: z.coerce.number().int().nonnegative(),
    processing: z.coerce.number().int().nonnegative(),
    failed: z.coerce.number().int().nonnegative(),
    requested_30d: z.coerce.number().int().nonnegative(),
  }),
  status_chart: z.array(chartDatum),
});
export type ReportExportsPage = z.infer<typeof pageSchema>;

export async function fetchReportExports(query: ReportExportQuery, signal?: AbortSignal) {
  const request = createClient().rpc('get_report_exports_page', {
    target_search: query.search,
    target_page: query.page,
    target_page_size: query.pageSize,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return pageSchema.parse(data);
}

export async function fetchReportPermissions() {
  const supabase = createClient();
  const { data: context, error } = await supabase.rpc('get_access_context');
  if (error) throw error;
  const access = context as { destination?: string; organization_id?: string } | null;
  if (access?.destination !== 'CRM' || !access.organization_id)
    throw new Error('CRM_ACCESS_CONTEXT_UNAVAILABLE');
  const { data: canExport, error: permissionError } = await supabase.rpc('authorize_action', {
    target_organization_id: access.organization_id,
    target_permission: 'report.export',
    target_branch_id: null,
  });
  if (permissionError) throw permissionError;
  return { organizationId: access.organization_id, canExport: Boolean(canExport) };
}

const requestResult = z.object({ id: z.uuid(), status: z.string(), replayed: z.boolean() });
export type ReportFileFormat = 'CSV' | 'XLSX' | 'PDF';
export type ReportRequestOptions = { branchId?: string; from?: string; to?: string };

export async function requestReportExport(
  reportKey: ReportKind,
  format: ReportFileFormat = 'CSV',
  options: ReportRequestOptions = {},
) {
  const { data, error } = await createClient().rpc('request_report_export', {
    target_report_key: reportKey,
    target_branch_id: options.branchId || null,
    target_request_id: crypto.randomUUID(),
    target_file_format: format,
    target_from: options.from || null,
    target_to: options.to || null,
  });
  if (error) throw error;
  return requestResult.parse(data);
}
const previewSchema = z.object({
  total: z.coerce.number(),
  /** The order the server gives the columns; the file uses the same. */
  columns: z.array(z.string()).default([]),
  rows: z.array(z.record(z.string(), z.unknown())),
});
/** The first ten rows, without making a file. */
export async function previewReport(
  reportKey: ReportKind,
  options: ReportRequestOptions,
  signal?: AbortSignal,
) {
  const request = createClient().rpc('preview_report', {
    target_report_key: reportKey,
    target_branch_id: options.branchId || null,
    target_from: options.from || null,
    target_to: options.to || null,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return previewSchema.parse(data);
}
const downloadResponse = z.object({ download_url: z.url(), expires_at: z.string() });
export async function presignReportDownload(objectFileId: string) {
  const { data, error } = await createClient().functions.invoke('presign-download', {
    body: { object_file_id: objectFileId },
  });
  if (error) throw error;
  return z.object({ data: downloadResponse }).parse(data).data;
}

/** Branches the person can open (RLS), for the report branch picker. */
export async function fetchReportBranches(signal?: AbortSignal) {
  const request = createClient()
    .from('branches')
    .select('id,name')
    .eq('active', true)
    .is('deleted_at', null)
    .order('name');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return z.array(z.object({ id: z.uuid(), name: z.string() })).parse(data);
}

const reportRequestErrors: Record<string, string> = {
  ORGANIZATION_SCOPE_REQUIRED: 'Pick one of your branches for this report.',
  REPORT_BRANCH_SCOPE_DENIED: 'You cannot run reports for that branch.',
  REPORT_EXPORT_PERMISSION_REQUIRED: 'Your role cannot request this report.',
  INVALID_REPORT_PERIOD: 'The period start must be before its end.',
};

export function reportRequestErrorText(error: unknown) {
  const message = (error as { message?: string } | null)?.message ?? '';
  if (message.includes('PLAN_REPORT_LIMIT'))
    return 'All reports of your plan are used this month. Ask Go Digital Marketing for a bigger plan.';
  return reportRequestErrors[message] ?? 'The report could not be requested. Try again.';
}
