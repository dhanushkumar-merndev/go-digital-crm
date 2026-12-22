'use client';

import { useQuery } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { platformLabels } from './marketing-desk-api';
import { dateOnly, useMarketingAction, whole } from './marketing-desk-shared';
import {
  commentPlatforms,
  fetchCommentRules,
  removeKeywordRule,
  replyModes,
  saveKeywordRule,
  saveReplyRule,
  sentimentLabels,
  type CommentRulesData,
  type KeywordRule,
  type ReplyMode,
  type ReplyRule,
} from './social-comments-api';

// Settings → Comment replies and Keyword messages, the Digital Marketing Manager's rules for the
// Comments & Reviews page. The database refuses an automatic reply to a negative comment.

const tableHead = 'h-9 bg-slate-50 text-xs font-semibold uppercase tracking-wide text-heading-soft';

export function CommentRules({ tab }: { tab: 'comments' | 'keywords' }) {
  const rules = useQuery({
    queryKey: ['marketing-desk', 'comment-rules'],
    queryFn: ({ signal }) => fetchCommentRules(signal),
    retry: retryRpcRead,
  });
  if (rules.isError)
    return (
      <ErrorState
        title="The rules could not be loaded"
        reference="GDM-MARKETING-COMMENT-RULES"
        onRetry={() => void rules.refetch()}
        retrying={rules.isFetching}
      />
    );
  if (!rules.data) return <Skeleton className="h-64 rounded-xl" />;
  return tab === 'comments' ? (
    <ReplyRules rules={rules.data.reply_rules} />
  ) : (
    <KeywordRules data={rules.data} />
  );
}

function ReplyRules({ rules }: { rules: ReplyRule[] }) {
  const [editing, setEditing] = useState<ReplyRule | null>(null);
  return (
    <SectionCard
      title="How comments are answered"
      description="AI reads each comment as positive, neutral or negative for free. A reply it writes costs 1 Credit. Negative ones are always sent by a person."
      flush
    >
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className={cn(tableHead, 'pl-4')}>Where</TableHead>
              <TableHead className={tableHead}>Feeling</TableHead>
              <TableHead className={tableHead}>What happens</TableHead>
              <TableHead className={tableHead}>How to reply</TableHead>
              <TableHead className={cn(tableHead, 'pr-4')} />
            </TableRow>
          </TableHeader>
          <TableBody>
            {commentPlatforms.flatMap((platform) =>
              rules
                .filter((rule) => rule.platform === platform)
                .map((rule, index) => (
                  <TableRow key={`${platform}:${rule.sentiment}`} className="hover:bg-slate-50/80">
                    <TableCell className="pl-4 font-medium text-heading">
                      {index === 0 ? platformLabels[platform] : null}
                    </TableCell>
                    <TableCell className="text-sm">{sentimentLabels[rule.sentiment]}</TableCell>
                    <TableCell>
                      <Badge
                        variant={
                          rule.mode === 'AUTO'
                            ? 'violet'
                            : rule.mode === 'DRAFT'
                              ? 'info'
                              : 'secondary'
                        }
                      >
                        {replyModes[rule.mode]}
                      </Badge>
                    </TableCell>
                    <TableCell
                      className="max-w-md truncate text-xs text-heading-soft"
                      title={rule.instructions}
                    >
                      {rule.instructions}
                      {rule.sign_off ? ` · signed “${rule.sign_off}”` : ''}
                    </TableCell>
                    <TableCell className="pr-4 text-right">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setEditing(rule)}
                        aria-label={`Edit ${platformLabels[platform]} ${sentimentLabels[rule.sentiment].toLowerCase()} replies`}
                      >
                        Edit
                      </Button>
                    </TableCell>
                  </TableRow>
                )),
            )}
          </TableBody>
        </Table>
      </div>
      {editing ? <ReplyRuleDialog rule={editing} onClose={() => setEditing(null)} /> : null}
    </SectionCard>
  );
}

function ReplyRuleDialog({ rule, onClose }: { rule: ReplyRule; onClose: () => void }) {
  const [mode, setMode] = useState<ReplyMode>(rule.mode);
  const [instructions, setInstructions] = useState(rule.instructions);
  const [signOff, setSignOff] = useState(rule.sign_off ?? '');
  const save = useMarketingAction(saveReplyRule, 'Reply rule saved', onClose);
  const modes = (Object.keys(replyModes) as ReplyMode[]).filter(
    (value) => value !== 'AUTO' || rule.sentiment !== 'NEGATIVE',
  );
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`${platformLabels[rule.platform]} · ${sentimentLabels[rule.sentiment]}`}
      description={
        rule.sentiment === 'NEGATIVE'
          ? 'A person always sends the answer to an unhappy customer.'
          : 'AI never gives prices, discounts or delivery dates in a reply.'
      }
      size="md"
      submitLabel="Save"
      pending={save.isPending}
      submitDisabled={instructions.trim().length < 5}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          ...rule,
          mode,
          instructions: instructions.trim(),
          sign_off: signOff.trim() || null,
        });
      }}
    >
      <FormDialogSection title="Reply">
        <FormDialogField label="What happens" required className="col-span-full">
          <Select value={mode} onValueChange={(value) => setMode(value as ReplyMode)}>
            <SelectTrigger className="w-full bg-white" aria-label="What happens">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {modes.map((value) => (
                <SelectItem key={value} value={value}>
                  {replyModes[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField
          label="How to reply"
          required
          hint="Tell AI what to say and what to avoid. You can give a phone number."
          className="col-span-full"
        >
          <Textarea
            value={instructions}
            rows={5}
            maxLength={1000}
            onChange={(event) => setInstructions(event.target.value)}
            aria-label="How to reply"
          />
        </FormDialogField>
        <FormDialogField
          label="Sign off"
          optional
          hint="Added on its own line at the end."
          className="col-span-full"
        >
          <Input
            value={signOff}
            maxLength={80}
            placeholder="Team Go Digital Motors"
            onChange={(event) => setSignOff(event.target.value)}
            aria-label="Sign off"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function KeywordRules({ data }: { data: CommentRulesData }) {
  const [editing, setEditing] = useState<KeywordRule | 'new' | null>(null);
  const [removing, setRemoving] = useState<KeywordRule | null>(null);
  const save = useMarketingAction(saveKeywordRule, (input) =>
    input.rule.active ? 'Switched on' : 'Switched off',
  );
  const remove = useMarketingAction(removeKeywordRule, 'Rule removed', () => setRemoving(null));
  return (
    <SectionCard
      title="Keyword messages"
      description="Someone comments a word on Facebook or Instagram and gets a private message. Once for each person on a post."
      flush
      action={
        <Button size="sm" variant="outline" onClick={() => setEditing('new')}>
          <Plus className="size-3.5" />
          Add a rule
        </Button>
      }
    >
      {data.keyword_rules.length === 0 ? (
        <EmptyState
          bare
          title="No keyword messages yet"
          description="For example: comment PRICE and we send the price list link."
        />
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className={cn(tableHead, 'pl-4')}>Rule</TableHead>
                <TableHead className={tableHead}>Words</TableHead>
                <TableHead className={tableHead}>Posts</TableHead>
                <TableHead className={cn(tableHead, 'text-right')}>Sent</TableHead>
                <TableHead className={tableHead}>On</TableHead>
                <TableHead className={cn(tableHead, 'pr-4')} />
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.keyword_rules.map((rule) => (
                <TableRow key={rule.id} className="hover:bg-slate-50/80">
                  <TableCell className="max-w-72 pl-4">
                    <span className="block truncate font-medium text-heading">{rule.name}</span>
                    <span
                      className="block truncate text-xs text-muted-foreground"
                      title={rule.dm_text}
                    >
                      {rule.dm_text}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span className="flex max-w-64 flex-wrap gap-1">
                      {rule.keywords.map((word) => (
                        <Badge key={word} variant="secondary">
                          {word}
                        </Badge>
                      ))}
                    </span>
                  </TableCell>
                  <TableCell className="text-xs">
                    {rule.post_scope === 'ALL'
                      ? 'Every post'
                      : `${rule.post_ids.length} chosen post${rule.post_ids.length === 1 ? '' : 's'}`}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{whole(rule.sent)}</TableCell>
                  <TableCell>
                    <Switch
                      checked={rule.active}
                      disabled={save.isPending}
                      onCheckedChange={(active) =>
                        save.mutate({
                          id: rule.id,
                          version: rule.version,
                          rule: { ...rule, active },
                        })
                      }
                      aria-label={`${rule.name} on`}
                    />
                  </TableCell>
                  <TableCell className="whitespace-nowrap pr-4 text-right">
                    <Button size="sm" variant="ghost" onClick={() => setEditing(rule)}>
                      Edit
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={`Remove ${rule.name}`}
                      onClick={() => setRemoving(rule)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {editing ? (
        <KeywordRuleDialog
          rule={editing === 'new' ? null : editing}
          posts={data.posts}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {removing ? (
        <FormDialog
          open
          onOpenChange={(open) => !open && setRemoving(null)}
          title={`Remove ${removing.name}?`}
          description="People who comment these words no longer get the message. Messages already sent stay."
          size="sm"
          destructive
          submitLabel="Remove"
          pendingLabel="Removing…"
          pending={remove.isPending}
          onSubmit={(event) => {
            event.preventDefault();
            remove.mutate({ id: removing.id, version: removing.version });
          }}
        >
          {null}
        </FormDialog>
      ) : null}
    </SectionCard>
  );
}

function KeywordRuleDialog({
  rule,
  posts,
  onClose,
}: {
  rule: KeywordRule | null;
  posts: CommentRulesData['posts'];
  onClose: () => void;
}) {
  const [name, setName] = useState(rule?.name ?? '');
  const [words, setWords] = useState(rule?.keywords.join(', ') ?? '');
  const [scope, setScope] = useState<KeywordRule['post_scope']>(rule?.post_scope ?? 'ALL');
  const [postIds, setPostIds] = useState<string[]>(rule?.post_ids ?? []);
  const [message, setMessage] = useState(rule?.dm_text ?? 'Hi {{name}}, thank you for asking. ');
  const [publicReply, setPublicReply] = useState(rule?.public_reply ?? '');
  const save = useMarketingAction(saveKeywordRule, rule ? 'Rule saved' : 'Rule added', onClose);
  const keywords = words
    .split(',')
    .map((word) => word.trim())
    .filter(Boolean);
  const ready =
    name.trim().length >= 2 &&
    keywords.length > 0 &&
    keywords.length <= 20 &&
    message.trim().length >= 2 &&
    (scope === 'ALL' || postIds.length > 0);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={rule ? `Edit · ${rule.name}` : 'Add a keyword message'}
      description="Works on Facebook and Instagram, on comments up to 7 days old."
      size="lg"
      submitLabel="Save"
      pending={save.isPending}
      submitDisabled={!ready}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          id: rule?.id ?? null,
          version: rule?.version ?? null,
          rule: {
            name: name.trim(),
            keywords,
            post_scope: scope,
            post_ids: scope === 'CHOSEN' ? postIds : [],
            dm_text: message.trim(),
            public_reply: publicReply.trim() || null,
            active: rule?.active ?? true,
          },
        });
      }}
    >
      <FormDialogSection title="When someone comments">
        <FormDialogField label="Name" required hint="Only your team sees it.">
          <Input
            value={name}
            maxLength={80}
            placeholder="Price list"
            onChange={(event) => setName(event.target.value)}
            aria-label="Name"
          />
        </FormDialogField>
        <FormDialogField
          label="Words"
          required
          hint="Separate with commas. Capitals do not matter."
        >
          <Input
            value={words}
            maxLength={400}
            placeholder="price, cost, rate"
            onChange={(event) => setWords(event.target.value)}
            aria-label="Words"
          />
        </FormDialogField>
        <FormDialogField label="On" required className="col-span-full">
          <Select
            value={scope}
            onValueChange={(value) => setScope(value as KeywordRule['post_scope'])}
          >
            <SelectTrigger className="w-full bg-white" aria-label="Posts">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">Every post</SelectItem>
              <SelectItem value="CHOSEN">Posts I choose</SelectItem>
            </SelectContent>
          </Select>
        </FormDialogField>
        {scope === 'CHOSEN' ? (
          posts.length === 0 ? (
            <p className="col-span-full text-xs text-muted-foreground">
              No Facebook or Instagram post has gone out from the Content Planner yet.
            </p>
          ) : (
            <ul className="col-span-full max-h-48 divide-y divide-slate-100 overflow-y-auto rounded-lg border">
              {posts.map((post) => (
                <li key={post.id}>
                  <label className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-slate-50">
                    <Checkbox
                      checked={postIds.includes(post.id)}
                      onCheckedChange={(checked) =>
                        setPostIds((current) =>
                          checked
                            ? [...current, post.id]
                            : current.filter((value) => value !== post.id),
                        )
                      }
                    />
                    <span className="min-w-0 flex-1 truncate">{post.title}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {[
                        platformLabels[post.platform],
                        post.published_at ? dateOnly(post.published_at) : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )
        ) : null}
      </FormDialogSection>
      <FormDialogSection title="They get">
        <FormDialogField
          label="Private message"
          required
          hint="{{name}} becomes their first name. You can add a link."
          className="col-span-full"
        >
          <Textarea
            value={message}
            rows={4}
            maxLength={900}
            onChange={(event) => setMessage(event.target.value)}
            aria-label="Private message"
          />
        </FormDialogField>
        <FormDialogField
          label="Answer under the comment"
          optional
          hint="Everyone can see it."
          className="col-span-full"
        >
          <Input
            value={publicReply}
            maxLength={500}
            placeholder="We have sent you a message"
            onChange={(event) => setPublicReply(event.target.value)}
            aria-label="Answer under the comment"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
