import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { adminClient, getToken } from "@/lib/tokens";
import { syncGmail, inboxAddressFor } from "@/lib/milo/inbox";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * The inbox API.
 *
 *   GET                 what is unread, what is handled, and the forwarding
 *                       address so it can be shown and copied
 *   POST op=sync        pull new mail from a connected Gmail account
 *   POST op=status      mark read / archive
 *   POST op=draft_reply write a reply into the outbound queue (never sends it)
 *
 * Everything goes through the signed-in user's own session, so RLS is the
 * permission model — there is no user id in any request body to get wrong.
 */



/** Settings, in the shape the UI needs to explain what is and is not possible. */
async function settings(supabase: any, userId: string) {
  const { data: profile } = await supabase
    .from("profiles").select("inbox_address,inbox_enabled").eq("id", userId).maybeSingle();

  const gmail = await getToken(userId, "gmail");

  const domain = (process.env.INBOUND_DOMAIN || "").trim();
  const googleConfigured = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

  return {
    address: inboxAddressFor((profile as any)?.inbox_address),
    enabled: (profile as any)?.inbox_enabled !== false,
    // Why forwarding is or is not available, in words the UI can show verbatim.
    forward_ready: Boolean(inboxAddressFor((profile as any)?.inbox_address)),
    domain_set: Boolean(domain),
    gmail_connected: Boolean(gmail?.access_token),
    gmail_available: googleConfigured,
  };
}

export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Sign in first" }, { status: 401 });

  const [{ data: unread }, { data: handled }] = await Promise.all([
    supabase.from("inbox_messages").select("*").eq("user_id", user.id)
      .neq("status", "archived").order("received_at", { ascending: false }).limit(50),
    supabase.from("inbox_messages").select("*").eq("user_id", user.id)
      .eq("status", "archived").order("received_at", { ascending: false }).limit(20),
  ]);

  return NextResponse.json({
    messages: unread ?? [],
    archived: handled ?? [],
    settings: await settings(supabase, user.id),
  });
}

export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Sign in first" }, { status: 401 });

  const body = await req.json().catch(() => ({}));

  // ---- pull from Gmail ----
  if (body.op === "sync") {
    const token = await getToken(user.id, "gmail");
    if (!token?.access_token) {
      return NextResponse.json({
        error: "Gmail is not connected yet. Connect it in Connections, or use your forwarding address — that works with any email provider.",
        needs_connect: "gmail",
      }, { status: 400 });
    }
    const r = await syncGmail(user.id, token.access_token, 10);
    if (!r.ok) return NextResponse.json({ error: r.error, stored: 0 }, { status: 502 });
    return NextResponse.json({ ok: true, stored: r.stored });
  }

  // ---- mark read / archive ----
  if (body.op === "status") {
    const id = String(body.id ?? "");
    const status = String(body.status ?? "");
    if (!id || !["unread", "read", "archived", "replied"].includes(status)) {
      return NextResponse.json({ error: "id and a valid status are required" }, { status: 400 });
    }
    const { error } = await supabase.from("inbox_messages").update({ status }).eq("id", id).eq("user_id", user.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, status });
  }

  // ---- write a reply into the queue ----
  if (body.op === "draft_reply") {
    const id = String(body.id ?? "");
    const { data: msg } = await supabase.from("inbox_messages").select("*").eq("id", id).eq("user_id", user.id).maybeSingle();
    if (!msg) return NextResponse.json({ error: "Message not found" }, { status: 404 });

    const m = msg as any;
    const reply = String(body.body ?? "").trim();
    if (!reply) return NextResponse.json({ error: "The reply is empty" }, { status: 400 });

    // You cannot email someone you have no address for. Say so instead of
    // queueing a draft that is guaranteed to fail at send time.
    if (!m.from_email) {
      return NextResponse.json({
        error: "That message came in without a usable sender address, so there is nobody to reply to. You can still archive it.",
      }, { status: 400 });
    }

    // Go through the same outbound queue as everything else, so the reply
    // inherits the cool-down, the daily cap and the money/contract rule.
    const { enqueue } = await import("@/lib/milo/outbound");
    const { data: aut } = await supabase.from("milo_autonomy").select("auto_send").eq("user_id", user.id).maybeSingle();

    const subject = m.subject && /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject ?? "your message"}`;

    const q = await enqueue({
      userId: user.id,
      taskId: null,
      channel: "gmail",
      kind: "reply",
      title: subject,
      body: reply,
      recipient: m.from_email,
      replyToMessageId: m.id,
      auto: true,
      autoSend: Boolean((aut as any)?.auto_send),
    });

    if (!q.item) return NextResponse.json({ error: q.error ?? "Could not queue the reply" }, { status: 500 });

    await supabase.from("inbox_messages").update({ status: "read", reply_queue_id: q.item.id }).eq("id", id);
    return NextResponse.json({ ok: true, queued: q.item.id, note: q.note });
  }

  // ---- send a held reply now, on the owner's explicit say-so ----
  //
  // This is the only route in the inbox that can put mail in the world, and it
  // requires a click: the cool-down exists so a queued message can be seen
  // before it leaves, and this is that seeing. It still goes through the same
  // releaser, so the daily cap applies here too.
  if (body.op === "send") {
    const queueId = String(body.queue_id ?? "");
    if (!queueId) return NextResponse.json({ error: "queue_id required" }, { status: 400 });

    const { data: item } = await supabase
      .from("outbound_queue").select("*").eq("id", queueId).eq("user_id", user.id).maybeSingle();
    if (!item) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if ((item as any).status !== "held") {
      return NextResponse.json({ error: `That one is already ${(item as any).status}.` }, { status: 409 });
    }

    const { decide, deliverNow } = await import("@/lib/milo/outbound");
    const approved = await decide(queueId, user.id, "approve");
    if (!approved.ok) return NextResponse.json({ error: approved.error }, { status: 400 });

    const out = await deliverNow(queueId, user.id);
    if (!out.ok) {
      // The queue row already records the failure in the provider's own words;
      // passing it through means the UI can show what really happened.
      return NextResponse.json({ error: out.error ?? "The send failed." }, { status: 502 });
    }
    return NextResponse.json({ ok: true, sent: true });
  }

  return NextResponse.json({ error: "Unknown op" }, { status: 400 });
}
