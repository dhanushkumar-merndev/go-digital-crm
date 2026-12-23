'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { fetchWorkWithoutOwner, workWithoutOwnerKey } from './handover-api';
import { HandoverDialog } from './handover-dialog';

/** Open work nobody can do: its owner is disabled or no longer in that team. Hidden when none. */
export function WorkWithoutOwnerCard({
  scopeKey,
  onDone,
}: {
  scopeKey: readonly unknown[];
  onDone: (message: string) => void;
}) {
  const [person, setPerson] = useState<{ id: string; name: string; active: boolean } | null>(null);
  const query = useQuery({
    queryKey: [...workWithoutOwnerKey, ...scopeKey],
    queryFn: ({ signal }) => fetchWorkWithoutOwner(signal),
    staleTime: 60_000,
  });
  const people = query.data?.people ?? [];
  if (!people.length && !person) return null;
  return (
    <>
      {people.length ? (
        <SectionCard
          title="Work without an owner"
          description="These people are disabled or have left the team, so nobody is following up."
          contentClassName="divide-y p-0"
        >
          {people.map((item) => (
            <div key={item.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-heading">{item.name}</p>
                <p className="text-xs text-muted-foreground">
                  {[
                    item.leads ? `${item.leads.toLocaleString('en-IN')} open leads` : null,
                    item.other ? `${item.other.toLocaleString('en-IN')} other open items` : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              </div>
              <Badge variant={item.active ? 'warning' : 'secondary'}>
                {item.active ? 'Left the team' : 'Disabled'}
              </Badge>
              <Button size="sm" variant="outline" onClick={() => setPerson(item)}>
                Hand over
              </Button>
            </div>
          ))}
        </SectionCard>
      ) : null}
      {person ? (
        <HandoverDialog
          userId={person.id}
          userName={person.name}
          onlyOutOfReach={person.active}
          onClose={() => setPerson(null)}
          onDone={(message) => {
            setPerson(null);
            onDone(message);
          }}
        />
      ) : null}
    </>
  );
}
