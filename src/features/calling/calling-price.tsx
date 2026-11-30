'use client';

import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { createClient } from '@/lib/supabase/client';
import type { Rates } from './voice-types';

/**
 * A dealership's calling price, set by the Super Admin (product decision 2026-11-28). One
 * calling credit is one rupee. A dealership pays the real cost of its calls (phone + AI
 * providers) plus GST; each field here adds an amount per minute on top. A blank field
 * means the platform default: no extra, so the real cost.
 */
export type CallingPrice = {
  ai_per_min: string;
  staff_per_min: string;
  ivr_per_min: string;
  number_rental_per_month: string;
};

export const emptyCallingPrice: CallingPrice = {
  ai_per_min: '',
  staff_per_min: '',
  ivr_per_min: '',
  number_rental_per_month: '',
};

/** The form values for a dealership's saved overrides. */
export function callingPriceFrom(custom: Partial<Rates> | null | undefined): CallingPrice {
  const text = (value: number | undefined) => (value == null ? '' : String(value));
  return {
    ai_per_min: text(custom?.ai_per_min),
    staff_per_min: text(custom?.staff_per_min),
    ivr_per_min: text(custom?.ivr_per_min),
    number_rental_per_month: text(custom?.number_rental_per_month),
  };
}

const fields: Array<{ key: keyof CallingPrice; label: string; max: number }> = [
  { key: 'ai_per_min', label: 'AI agent, extra ₹ per minute', max: 1000 },
  {
    key: 'staff_per_min',
    label: 'Web calling (staff), extra ₹ per minute',
    max: 1000,
  },
  { key: 'ivr_per_min', label: 'IVR menu, extra ₹ per minute', max: 1000 },
  {
    key: 'number_rental_per_month',
    label: 'Number rent, ₹ per month',
    max: 100000,
  },
];

const toNumber = (value: string) => (value.trim() === '' ? null : Number(value));

/** Every filled field is a number in range. */
export function callingPriceValid(price: CallingPrice) {
  return fields.every(({ key, max }) => {
    const value = toNumber(price[key]);
    return value === null || (Number.isFinite(value) && value >= 0 && value <= max);
  });
}

export function callingPriceIsSet(price: CallingPrice) {
  return fields.some(({ key }) => price[key].trim() !== '');
}

/** Saves the price for a dealership: kept in the CRM, and applied on the voice server now
 * if the dealership is already there (otherwise when it becomes active). Audited. */
export async function saveCallingPrice(organizationId: string, price: CallingPrice) {
  const { error } = await createClient().rpc('set_organization_calling_price', {
    target_organization_id: organizationId,
    target_ai_per_min: toNumber(price.ai_per_min),
    target_staff_per_min: toNumber(price.staff_per_min),
    target_ivr_per_min: toNumber(price.ivr_per_min),
    target_number_rental_per_month: toNumber(price.number_rental_per_month),
  });
  if (error) throw error;
}

export function CallingPriceFields({
  value,
  onChange,
  defaults,
  idPrefix,
}: {
  value: CallingPrice;
  onChange: (value: CallingPrice) => void;
  /** The platform default card, shown greyed in blank fields. */
  defaults?: Partial<Rates>;
  idPrefix: string;
}) {
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        One credit is ₹1. The dealership pays the real cost of each call (phone and AI) plus GST.
        Leave a field blank for the default: no extra, so the real cost.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map((field) => (
          <div key={field.key} className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-${field.key}`} className="text-sm">
              {field.label}
            </Label>
            <Input
              id={`${idPrefix}-${field.key}`}
              type="number"
              inputMode="decimal"
              min={0}
              max={field.max}
              step="0.01"
              value={value[field.key]}
              placeholder={
                defaults?.[field.key] != null
                  ? String(defaults[field.key])
                  : field.key === 'number_rental_per_month'
                    ? 'Default'
                    : '0 (real cost)'
              }
              onChange={(event) => onChange({ ...value, [field.key]: event.target.value })}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
