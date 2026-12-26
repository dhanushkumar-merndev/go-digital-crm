'use client';

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { builtInOutcomes, useCallOutcomesQuery, type CallOutcome } from './call-outcomes-api';

/** The outcome that is chosen: the picked one while it is on the list, else the first. */
export function useCallOutcome(picked: string | null): CallOutcome {
  const options = useCallOutcomesQuery().data?.options ?? builtInOutcomes;
  return options.find((option) => option.label === picked) ?? options[0]!;
}

export function CallOutcomeSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (label: string) => void;
}) {
  const options = useCallOutcomesQuery().data?.options ?? builtInOutcomes;
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label="Outcome" className="[&>span]:truncate">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.label} value={option.label}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
