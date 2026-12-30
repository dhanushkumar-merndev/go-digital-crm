import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const count = z.coerce.number().int();
export const ticketKinds = {
  PROBLEM: 'Something does not work',
  QUESTION: 'A question',
  SETUP: 'Help with setup',
  BILLING: 'Bills and Credits',
  REQUEST: 'A new wish',
} as const;
export type TicketKind = keyof typeof ticketKinds;
export const ticketKindKeys = Object.keys(ticketKinds) as TicketKind[];
const kindSchema = z.enum(ticketKindKeys as [TicketKind, ...TicketKind[]]);
const statusSchema = z.enum(['NEW', 'OPEN', 'WAITING', 'SOLVED']);
export type TicketStatus = z.infer<typeof statusSchema>;

const messageSchema = z.object({
  id: z.uuid(),
  side: z.enum(['DEALERSHIP', 'PLATFORM', 'NOTE']),
  body: z.string(),
  created_at: z.string(),
  mine: z.boolean().nullable(),
  by: z.string(),
});
export type TicketMessage = z.infer<typeof messageSchema>;
const ticketHead = {
  id: z.uuid(),
  number: count,
  subject: z.string(),
  category: kindSchema,
  urgent: z.boolean(),
  status: statusSchema,
  created_at: z.string(),
};

const myTicketsSchema = z.object({
  sees_all: z.boolean(),
  contact: z
    .object({
      email: z.string().nullish(),
      phone: z.string().nullish(),
      hours: z.string().nullish(),
    })
    .nullish(),
  total: count,
  rows: z.array(
    z.object({
      ...ticketHead,
      last_message_at: z.string(),
      mine: z.boolean().nullable(),
      by: z.string().nullable(),
      unread: z.boolean().nullable(),
    }),
  ),
});
export type MyTickets = z.infer<typeof myTicketsSchema>;
const myTicketSchema = z.object({ ...ticketHead, messages: z.array(messageSchema) });

const platformTicketsSchema = z.object({
  counts: z.object({ REPLY: count, WAITING: count, SOLVED: count, ALL: count }),
  summary: z.object({
    needs_reply: count,
    urgent: count,
    oldest: z.string().nullable(),
    solved_30d: count,
    first_reply_minutes: z.coerce.number().nullable(),
  }),
  days: z.array(z.object({ day: z.string(), came: count, solved: count })),
  about: z.array(z.object({ category: kindSchema, count })),
  rows: z.array(
    z.object({
      ...ticketHead,
      organization_id: z.uuid(),
      dealer: z.string(),
      dealer_status: z.string(),
      by: z.string().nullable(),
      last_message_at: z.string(),
      waiting_since: z.string().nullable(),
    }),
  ),
});
export type PlatformTickets = z.infer<typeof platformTicketsSchema>;
export type TicketView = keyof PlatformTickets['counts'];
const platformTicketSchema = z.object({
  ...ticketHead,
  page_path: z.string().nullable(),
  dealer: z.object({
    id: z.uuid(),
    name: z.string(),
    status: z.string(),
    plan: z.string().nullable(),
  }),
  person: z
    .object({
      name: z.string().nullable(),
      email: z.string().nullable(),
      phone: z.string().nullable(),
      role: z.string().nullable(),
    })
    .nullable(),
  others_open: count,
  messages: z.array(messageSchema),
});
export type PlatformTicket = z.infer<typeof platformTicketSchema>;

async function call<T>(
  schema: z.ZodType<T>,
  name: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
) {
  const request = createClient().rpc(name, args);
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return schema.parse(data);
}

/** While a conversation is open the other side may be writing, so both sides look again. */
const LOOK_AGAIN_MS = 20_000;

export const useMyTickets = (page: number, enabled: boolean) =>
  useQuery({
    queryKey: ['my-support-tickets', page],
    queryFn: ({ signal }) =>
      call(myTicketsSchema, 'get_my_support_tickets', { target_page: page }, signal),
    enabled,
    staleTime: 15_000,
    retry: false,
    placeholderData: keepPreviousData,
  });
export const useMyTicket = (id: string | null) =>
  useQuery({
    queryKey: ['my-support-ticket', id],
    queryFn: ({ signal }) =>
      call(myTicketSchema, 'open_my_support_ticket', { target_ticket_id: id }, signal),
    enabled: Boolean(id),
    staleTime: 0,
    retry: false,
    refetchInterval: LOOK_AGAIN_MS,
  });
export const createTicket = (input: {
  subject: string;
  body: string;
  category: TicketKind;
  urgent: boolean;
  page: string;
  requestId: string;
}) =>
  call(z.object({ id: z.uuid(), number: count }), 'create_support_ticket', {
    target_subject: input.subject,
    target_body: input.body,
    target_category: input.category,
    target_urgent: input.urgent,
    target_page: input.page,
    target_request_id: input.requestId,
  });
export const replyMyTicket = (id: string, body: string, requestId: string) =>
  call(z.unknown(), 'reply_my_support_ticket', {
    target_ticket_id: id,
    target_body: body,
    target_request_id: requestId,
  });
export const solveMyTicket = (id: string) =>
  call(z.unknown(), 'solve_my_support_ticket', { target_ticket_id: id });

export const usePlatformTickets = (
  view: TicketView,
  search: string,
  category: TicketKind | null,
  page: number,
) =>
  useQuery({
    queryKey: ['platform-support-tickets', view, search, category, page],
    queryFn: ({ signal }) =>
      call(
        platformTicketsSchema,
        'get_platform_support_tickets',
        {
          target_view: view,
          target_search: search || null,
          target_category: category,
          target_page: page,
        },
        signal,
      ),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
export const usePlatformTicket = (id: string | null) =>
  useQuery({
    queryKey: ['platform-support-ticket', id],
    queryFn: ({ signal }) =>
      call(platformTicketSchema, 'get_platform_support_ticket', { target_ticket_id: id }, signal),
    enabled: Boolean(id),
    staleTime: 0,
    retry: false,
  });
export const replyPlatformTicket = (
  id: string,
  body: string,
  options: { note: boolean; solve: boolean },
  requestId: string,
) =>
  call(z.unknown(), 'reply_platform_support_ticket', {
    target_ticket_id: id,
    target_body: body,
    target_note: options.note,
    target_solve: options.solve,
    target_request_id: requestId,
  });
export const setPlatformTicketSolved = (id: string, solved: boolean) =>
  call(z.unknown(), 'set_platform_support_ticket_solved', {
    target_ticket_id: id,
    target_solved: solved,
  });

export const ticketErrors: Record<string, string> = {
  SUPPORT_TICKETS_NOT_ALLOWED: 'You cannot write to us from this account.',
  SUPPORT_TICKET_NOT_FOUND: 'This ticket is not yours, or it was removed.',
  TOO_MANY_SUPPORT_TICKETS: 'That is a lot of messages for now. Please try again later.',
  INVALID_SUPPORT_TICKET: 'Please give it a short title and say what happened.',
  INVALID_SUPPORT_MESSAGE: 'Please write a message first.',
};
export const ticketsNotAllowed = (error: unknown) =>
  (error as { message?: unknown } | null)?.message === 'SUPPORT_TICKETS_NOT_ALLOWED';
