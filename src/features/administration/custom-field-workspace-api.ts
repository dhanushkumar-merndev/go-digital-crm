import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const fieldTypes = ['TEXT', 'NUMBER', 'DATE', 'BOOLEAN', 'SELECT', 'MULTI_SELECT'] as const;
const statusFilters = ['ALL', 'ACTIVE', 'INACTIVE'] as const;
const pageSizes = [25, 50, 100] as const;

const recordSchema = z.object({
  id: z.uuid(),
  module: z.string(),
  field_key: z.string(),
  label: z.string(),
  field_type: z.enum(fieldTypes),
  options: z.array(z.unknown()),
  required: z.boolean(),
  active: z.boolean(),
  version: z.coerce.number().int().positive(),
  annual_reminder: z.boolean().default(false),
  help_text: z.string().nullable().default(null),
  sort_order: z.coerce.number().int().default(0),
  visible_role_keys: z.array(z.string()).default([]),
  editable_role_keys: z.array(z.string()).default([]),
});
const pageSchema = z.object({
  records: z.array(recordSchema),
  total: z.coerce.number().int().nonnegative(),
  active_count: z.coerce.number().int().nonnegative(),
  inactive_count: z.coerce.number().int().nonnegative(),
});
const mutationResultSchema = z.object({
  id: z.uuid(),
  version: z.coerce.number().int().positive(),
  active: z.boolean(),
  replayed: z.boolean(),
});

export type CustomFieldType = (typeof fieldTypes)[number];
export type CustomFieldStatus = (typeof statusFilters)[number];
export type CustomFieldPageSize = (typeof pageSizes)[number];
export type CustomFieldRecord = z.infer<typeof recordSchema>;
export const customFieldTypes = fieldTypes;
export const customFieldStatuses = statusFilters;
export const customFieldPageSizes = pageSizes;

export async function fetchCustomFieldPage(input: {
  search: string;
  status: CustomFieldStatus;
  page: number;
  pageSize: CustomFieldPageSize;
  signal?: AbortSignal;
}) {
  const request = createClient().rpc('get_custom_field_administration_page', {
    target_search: input.search.trim().slice(0, 100),
    target_status: input.status,
    target_page: input.page,
    target_page_size: input.pageSize,
  });
  const { data, error } = await (input.signal ? request.abortSignal(input.signal) : request);
  if (error) throw error;
  return pageSchema.parse(data);
}

export async function createCustomField(input: {
  module: string;
  fieldKey: string;
  label: string;
  fieldType: CustomFieldType;
  options: string[];
  required: boolean;
  requestId: string;
}) {
  const { data, error } = await createClient().rpc('create_custom_field_definition', {
    target_module: input.module,
    target_field_key: input.fieldKey,
    target_label: input.label,
    target_field_type: input.fieldType,
    target_options: input.options,
    target_required: input.required,
    target_request_id: input.requestId,
  });
  if (error) throw error;
  return mutationResultSchema.parse(data);
}

export async function setCustomFieldActive(input: {
  id: string;
  active: boolean;
  version: number;
  requestId: string;
}) {
  const { data, error } = await createClient().rpc('set_custom_field_active', {
    target_definition_id: input.id,
    target_active: input.active,
    expected_version: input.version,
    target_request_id: input.requestId,
  });
  if (error) throw error;
  return mutationResultSchema.parse(data);
}

export async function setCustomerDateReminder(input: {
  id: string;
  enabled: boolean;
  version: number;
}) {
  const { error } = await createClient().rpc('set_customer_date_reminder', {
    target_definition_id: input.id,
    target_enabled: input.enabled,
    expected_version: input.version,
  });
  if (error) throw error;
}

/**
 * Ready-made packs of customer fields. The keys, labels and types are fixed
 * server-side so the same field cannot end up as `dob` TEXT in one organization
 * and `birthday` DATE in another, which is what makes a birthday greeting
 * impossible to build later.
 */
export const customerFieldTemplates = [
  {
    key: 'CUSTOMER_PERSONAL',
    name: 'Personal details',
    summary: 'Date of birth, anniversary, spouse, occupation, language, best time to call',
    fieldCount: 6,
  },
  {
    key: 'CUSTOMER_FAMILY',
    name: 'Family & usage',
    summary: 'Family size, children, vehicles in household, primary use',
    fieldCount: 4,
  },
  {
    key: 'CUSTOMER_FINANCE',
    name: 'Finance',
    summary: 'Income band, preferred bank, existing loan, GST number',
    fieldCount: 4,
  },
] as const;

export type CustomerFieldTemplateKey = (typeof customerFieldTemplates)[number]['key'];

const templateResultSchema = z.object({
  template: z.string(),
  created: z.array(z.string()),
  skipped: z.array(z.string()),
  replayed: z.boolean(),
});

export async function applyCustomerFieldTemplate(input: {
  templateKey: CustomerFieldTemplateKey;
  requestId: string;
}) {
  const { data, error } = await createClient().rpc('apply_customer_field_template', {
    target_template_key: input.templateKey,
    target_request_id: input.requestId,
  });
  if (error) throw error;
  return templateResultSchema.parse(data);
}

const fieldErrors: Record<string, string> = {
  STALE_CUSTOM_FIELD_VERSION: 'Someone changed this field meanwhile. Refresh and try again.',
  INVALID_CUSTOM_FIELD_INPUT:
    'Check the label (2-120 characters), help text (up to 300), options, and that every role that can edit the field can also see it.',
  CUSTOM_FIELD_MANAGE_PERMISSION_REQUIRED:
    'Only an organization-wide administrator can change fields.',
  CUSTOM_FIELD_NOT_FOUND: 'This field no longer exists.',
};

export function customFieldErrorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  return fieldErrors[message] ?? 'The field could not be saved. Try again.';
}

/** Label, help text, options, required, and which roles see and edit the field (§54.6 §34). */
export async function updateCustomField(input: {
  id: string;
  version: number;
  label: string;
  helpText: string;
  options: string[];
  required: boolean;
  visibleRoleKeys: string[];
  editableRoleKeys: string[];
}) {
  const { error } = await createClient().rpc('update_custom_field_definition', {
    target_definition_id: input.id,
    expected_version: input.version,
    target_label: input.label.trim(),
    target_help_text: input.helpText.trim(),
    target_options: input.options,
    target_required: input.required,
    target_visible_role_keys: input.visibleRoleKeys,
    target_editable_role_keys: input.editableRoleKeys,
  });
  if (error) throw new Error(error.message);
}

/** Moves a field one place up or down among its module's fields. */
export async function moveCustomField(input: { id: string; direction: 'UP' | 'DOWN' }) {
  const { error } = await createClient().rpc('move_custom_field_definition', {
    target_definition_id: input.id,
    target_direction: input.direction,
  });
  if (error) throw new Error(error.message);
}
