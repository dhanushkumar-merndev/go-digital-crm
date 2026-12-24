'use client';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';

export const weekDays = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;
export type WorkingHours = Partial<
  Record<(typeof weekDays)[number], { opens: string; closes: string }>
>;

const usual = { opens: '09:00', closes: '19:00' };

/** Stored hours as the editor's shape; a day that is not there is closed. */
export function toWorkingHours(value: Record<string, unknown> | undefined): WorkingHours {
  const hours: WorkingHours = {};
  for (const day of weekDays) {
    const slot = value?.[day] as { opens?: unknown; closes?: unknown } | undefined;
    if (typeof slot?.opens === 'string' && typeof slot.closes === 'string')
      hours[day] = { opens: slot.opens, closes: slot.closes };
  }
  return hours;
}

export function workingHoursError(hours: WorkingHours) {
  const wrong = weekDays.find((day) => {
    const slot = hours[day];
    return slot && (!slot.opens || !slot.closes || slot.closes <= slot.opens);
  });
  return wrong ? `Closing time must be after opening time on ${wrong}.` : null;
}

/** Opening and closing time for each day. No day at all means the hours are not set. */
export function WorkingHoursEditor({
  value,
  onChange,
}: {
  value: WorkingHours;
  onChange: (value: WorkingHours) => void;
}) {
  const set = Object.keys(value).length > 0;
  return (
    <div className="rounded-lg border">
      <ul className="divide-y">
        {weekDays.map((day) => {
          const slot = value[day];
          const label = day[0]!.toUpperCase() + day.slice(1);
          return (
            <li
              key={day}
              className="flex min-h-12 flex-wrap items-center gap-3 px-3 py-1.5 text-sm"
            >
              <Switch
                aria-label={`${label} open`}
                checked={Boolean(slot)}
                onCheckedChange={(open) => {
                  const next = { ...value };
                  if (open) next[day] = value.monday ?? usual;
                  else delete next[day];
                  onChange(next);
                }}
              />
              <span className="w-24">{label}</span>
              {slot ? (
                <span className="flex items-center gap-2">
                  <Input
                    type="time"
                    className="h-8 w-32"
                    aria-label={`${label} opens`}
                    value={slot.opens}
                    onChange={(event) =>
                      onChange({ ...value, [day]: { ...slot, opens: event.target.value } })
                    }
                  />
                  to
                  <Input
                    type="time"
                    className="h-8 w-32"
                    aria-label={`${label} closes`}
                    value={slot.closes}
                    onChange={(event) =>
                      onChange({ ...value, [day]: { ...slot, closes: event.target.value } })
                    }
                  />
                </span>
              ) : (
                <span className="text-muted-foreground">{set ? 'Closed' : 'Not set'}</span>
              )}
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap gap-2 border-t p-3">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() =>
            onChange(Object.fromEntries(weekDays.slice(0, 6).map((day) => [day, usual])))
          }
        >
          Mon–Sat, 9 to 7
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!value.monday}
          onClick={() =>
            onChange(
              Object.fromEntries(
                weekDays.filter((day) => value[day]).map((day) => [day, value.monday!]),
              ),
            )
          }
        >
          Same time every open day
        </Button>
      </div>
    </div>
  );
}
