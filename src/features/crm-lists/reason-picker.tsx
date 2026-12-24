'use client';

import { useState } from 'react';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useCrmLists, type CrmListKey } from './crm-lists-api';

const own = '\u0000own';

/**
 * One reason from the dealership's list. "Other" and "Write my own" open a text box, and what is
 * typed there is saved. A reason that is no longer on the list stays selectable on its record.
 */
export function ReasonPicker({
  id,
  list,
  value,
  onChange,
  maxLength = 240,
}: {
  id: string;
  list: CrmListKey;
  value: string;
  onChange: (value: string) => void;
  maxLength?: number;
}) {
  const { options } = useCrmLists().lists[list];
  const [writing, setWriting] = useState(false);
  const [kept] = useState(value);
  const choices = kept && !options.includes(kept) ? [kept, ...options] : options;
  return (
    <div className="grid gap-2">
      <Select
        value={writing ? own : value}
        onValueChange={(next) => {
          const typed = next === own || next.toLowerCase() === 'other';
          setWriting(typed);
          onChange(next === own ? '' : next);
        }}
      >
        <SelectTrigger id={id} className="[&>span]:truncate">
          <SelectValue placeholder="Choose a reason" />
        </SelectTrigger>
        <SelectContent>
          {choices.map((option) => (
            <SelectItem key={option} value={option}>
              {option}
            </SelectItem>
          ))}
          <SelectItem value={own}>Write my own…</SelectItem>
        </SelectContent>
      </Select>
      {writing ? (
        <Input
          aria-label="Write the reason"
          placeholder="Write the reason"
          autoFocus
          value={value}
          maxLength={maxLength}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : null}
    </div>
  );
}
