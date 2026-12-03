-- Foundly v5.1 — make a queued reply actually sendable.
--
-- The outbound queue stores a title and a body. For a social post that is
-- enough. For email it is not: the sender needs an address and a subject, and
-- until this migration the reply path was stuffing "To: x@y" into the body
-- text, which postGmail ignores — so an approved reply would have been marked
-- sent-to-nobody, or rejected, depending on the channel.
--
-- Two real columns instead:
--   recipient           the address the item goes to
--   reply_to_message_id the inbox row this answers, so the inbox can show
--                       "replied" only when the send genuinely left

alter table public.outbound_queue
  add column if not exists recipient text,
  add column if not exists reply_to_message_id uuid
    references public.inbox_messages(id) on delete set null;

create index if not exists outbound_reply_msg
  on public.outbound_queue (reply_to_message_id)
  where reply_to_message_id is not null;
