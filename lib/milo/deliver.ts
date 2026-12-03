// Delivery: turn a queued outbound item into something that actually left.
//
// This is the only place a queued item becomes "sent". It reuses the exact same
// publisher the manual Publish button uses (`publishTo`), so an auto-sent post
// and a hand-sent post are indistinguishable in the publication log — if the
// provider rejects one, it rejects both with the same words, surfaced verbatim.

import { adminClient, getToken } from "@/lib/tokens";
import { publishTo } from "@/lib/social";
import type { QueueItem } from "@/lib/milo/outbound";

export type DeliverResult = { ok: boolean; url?: string; externalId?: string; error?: string };

/** Which queue `kind`s map to which provider behaviours. */
function publishArgs(item: QueueItem) {
  // Email needs an address; it lives on the row, not in the body text. (Before
  // this, "To: someone@example.com" was prepended to the body and postGmail
  // ignored it, so an approved reply could never reach anyone.)
  const to = item.recipient?.trim() || undefined;
  switch (item.kind) {
    case "reply":
    case "outreach_email":
      // The title carries the subject the owner approved.
      return { body: item.body ?? "", extra: { to, subject: item.title ?? undefined } };
    case "social_post":
      return { body: item.body ?? "", extra: {} };
    default:
      return { body: item.body ?? "", extra: {} };
  }
}

export async function deliver(item: QueueItem): Promise<DeliverResult> {
  const admin = adminClient();

  const tokenRow = await getToken(item.user_id, item.channel);
  if (!tokenRow?.access_token) {
    return {
      ok: false,
      error: `${item.channel} is not connected for this account any more, so nothing was sent. Reconnect it in Connections.`,
    };
  }

  const { body, extra } = publishArgs(item);
  if (!body.trim()) return { ok: false, error: "There was nothing to send." };
  if (item.channel === "gmail" && !extra.to) {
    return { ok: false, error: "That email has no recipient address, so nothing was sent." };
  }

  const result = await publishTo(item.channel, tokenRow.access_token, body, extra as any);

  // Log it the same way a manual publish is logged, so there is one history.
  await admin.from("social_publications").insert({
    user_id: item.user_id,
    slug: item.channel,
    body,
    status: result.ok ? "sent" : "failed",
    external_id: result.externalId ?? null,
    external_url: result.url ?? null,
    error: result.error ?? null,
  });

  // Only now, with a send that genuinely left, does a reply become a reply.
  // Flipping `replied` at draft time would tell the owner a customer had been
  // answered when nothing had gone out.
  if (result.ok && item.reply_to_message_id) {
    await admin
      .from("inbox_messages")
      .update({ status: "replied", replied_at: new Date().toISOString() })
      .eq("id", item.reply_to_message_id);

    // A lead linked to that message advances too — but never past `won` and
    // never against the owner's own marking, so a stray email cannot resurrect
    // a lost deal.
    await admin
      .from("leads")
      .update({ status: "replied", last_contact_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("user_id", item.user_id)
      .eq("inbox_message_id", item.reply_to_message_id)
      .in("status", ["new", "contacted"]);
  }

  await admin.from("activity").insert({
    user_id: item.user_id,
    message: result.ok
      ? `Milo sent "${item.title ?? item.kind}" to ${item.channel}`
      : `Send to ${item.channel} failed: ${result.error}`,
  });

  return { ok: result.ok, url: result.url, externalId: result.externalId, error: result.error };
}
