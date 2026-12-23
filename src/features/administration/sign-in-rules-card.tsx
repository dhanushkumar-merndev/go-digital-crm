'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { platformErrorText, ReasonDialog } from '@/features/platform/reason-dialog';
import { formatDateTime } from '@/lib/format';
import {
  fetchSignInRules,
  idleOptions,
  saveSignInRules,
  signInRulesKey,
  staffSessionOptions,
  type SignInRules,
} from './sign-in-rules-api';

const errors = {
  SIGN_IN_RULES_CHANGED: 'Someone else changed these rules. Close this and look at them again.',
  ALL_BRANCHES_REQUIRED: 'Only an all-branches admin can change the sign-in rules.',
  INVALID_SIGN_IN_ROLE: 'One of the roles changed. Reload the page and try again.',
};

function Choice({
  id,
  label,
  hint,
  value,
  options,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  value: number;
  options: Record<string, string>;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  return (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={String(value)}
        disabled={disabled}
        onValueChange={(next) => onChange(Number(next))}
      >
        <SelectTrigger id={id} className="[&>span]:truncate">
          <SelectValue>{options[value]}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {Object.entries(options)
            .sort(([a], [b]) => Number(a) - Number(b))
            .map(([key, text]) => (
              <SelectItem key={key} value={key}>
                {text}
              </SelectItem>
            ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

function RulesForm({ rules }: { rules: SignInRules }) {
  const client = useQueryClient();
  const savedRoles = rules.roles.filter((role) => role.required && !role.always);
  const [idle, setIdle] = useState(rules.idle_minutes);
  const [hours, setHours] = useState(rules.staff_session_hours);
  const [chosen, setChosen] = useState(() => savedRoles.map((role) => role.key));
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const optional = rules.roles.filter((role) => !role.always);
  const always = rules.roles.filter((role) => role.always);
  const added = optional.filter((role) => chosen.includes(role.key) && !role.required);
  const toSetUp = added.reduce((sum, role) => sum + role.without_code, 0);
  const changed =
    idle !== rules.idle_minutes ||
    hours !== rules.staff_session_hours ||
    chosen.length !== savedRoles.length ||
    added.length > 0;
  return (
    <div className="grid gap-5">
      <div className="grid gap-4 md:grid-cols-2">
        <Choice
          id="idle-sign-out"
          label="Sign out when idle"
          hint="On the website, for everyone. There is a 1-minute warning, and nobody is signed out during a call."
          value={idle}
          options={idleOptions}
          disabled={!rules.can_edit}
          onChange={setIdle}
        />
        <Choice
          id="staff-session"
          label="Longest sign-in for staff"
          hint="Website and mobile app. The Owner, admins and GM always sign in again after 3 hours."
          value={hours}
          options={staffSessionOptions}
          disabled={!rules.can_edit}
          onChange={setHours}
        />
      </div>
      <fieldset disabled={!rules.can_edit}>
        <legend className="text-sm font-medium">Ask for an authenticator code</legend>
        <p className="mt-1 text-xs text-muted-foreground">
          Always asked: {always.map((role) => role.name).join(', ')}. Choose the other roles that
          need it too.
        </p>
        {rules.code_enforced ? null : (
          <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            Codes are switched off for everyone right now, so nobody is asked. Your choices here are
            kept and apply when Go Digital Marketing switches codes on again.
          </p>
        )}
        <div className="mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {optional.map((role) => (
            <label
              key={role.key}
              className="flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 text-sm"
            >
              <Checkbox
                className="mt-0.5"
                checked={chosen.includes(role.key)}
                disabled={!rules.can_edit}
                onCheckedChange={(on) =>
                  setChosen(
                    on === true ? [...chosen, role.key] : chosen.filter((key) => key !== role.key),
                  )
                }
              />
              <span>
                <span className="font-medium text-heading">{role.name}</span>
                <span className="block text-xs text-muted-foreground">
                  {role.people === 0
                    ? 'Nobody has this role'
                    : `${role.people - role.without_code} of ${role.people} already set up`}
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
        <p className="text-xs text-muted-foreground">
          {rules.can_edit
            ? rules.updated_at
              ? `Last changed ${formatDateTime(rules.updated_at)}${rules.updated_by_name ? ` by ${rules.updated_by_name}` : ''}`
              : 'Not changed yet'
            : 'View only. An all-branches admin can change these.'}
        </p>
        {rules.can_edit ? (
          <Button
            disabled={!changed}
            onClick={() => {
              setError(null);
              setConfirming(true);
            }}
          >
            Save sign-in rules
          </Button>
        ) : null}
      </div>
      <ReasonDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Change the sign-in rules?"
        description={
          <>
            Sign out when idle: {idleOptions[idle].toLowerCase()}. Longest sign-in for staff:{' '}
            {staffSessionOptions[hours]}.
            {hours < rules.staff_session_hours
              ? ' Staff who signed in longer ago than that must sign in again.'
              : ''}
            {added.length && rules.code_enforced
              ? ` ${added.map((role) => role.name).join(', ')}: the code is asked the next time they open a page. ${
                  toSetUp === 1 ? '1 person must' : `${toSetUp} people must`
                } first set up an authenticator app, on the website.`
              : ''}
          </>
        }
        confirmLabel="Save rules"
        error={error}
        onConfirm={async (reason) => {
          try {
            await saveSignInRules({
              idleMinutes: idle,
              staffHours: hours,
              mfaRoleKeys: chosen,
              reason,
              version: rules.version,
            });
            setConfirming(false);
            toast.add({
              type: 'success',
              title: 'Sign-in rules saved',
              description: 'They apply from the next page each person opens.',
            });
          } catch (failure) {
            setError(platformErrorText(failure, errors));
          }
          void client.invalidateQueries({ queryKey: signInRulesKey });
        }}
      />
    </div>
  );
}

/** Idle sign-out, session length and who needs an authenticator code (Security). */
export function SignInRulesCard({ scopeKey }: { scopeKey: readonly unknown[] }) {
  const query = useQuery({
    queryKey: [...signInRulesKey, ...scopeKey],
    queryFn: ({ signal }) => fetchSignInRules(signal),
    staleTime: 60_000,
  });
  if (query.isPending) return <Skeleton className="h-64 w-full" />;
  if (query.isError)
    return (
      <ErrorState
        title="Sign-in rules could not be loaded"
        description="Try again in a moment."
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  return (
    <SectionCard
      className="h-auto"
      title="Sign-in rules"
      description="How long people stay signed in, and who needs an authenticator code."
    >
      {/* A new version starts the form again from what was saved. */}
      <RulesForm key={query.data.version} rules={query.data} />
    </SectionCard>
  );
}
