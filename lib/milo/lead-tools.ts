// Leads and inbox as tools.
//
// These are the two jobs the product is actually sold on — "closes your deals"
// and "replies to your customers" — so they are tools Milo can reach for, not
// screens the owner has to remember to visit.
//
// The rules they encode:
//   · A lead is only useful with a next action; add_lead always sets one.
//   · Nothing is marked replied, contacted or won unless it happened.
//   · Reading the inbox is free and safe. Sending a reply is neither, so it
//     goes through the outbound queue like everything else: drafted → held →
//     owner approves or the cool-down expires. Milo never sends directly.
//   · If the inbox has no working source, say which one is missing instead of
//     inventing "you have no messages".

import { adminClient } from "@/lib/tokens";
import { enqueue, deliverNow, attemptsToday, DAILY_SEND_CAP } from "@/lib/milo/outbound";
import { inboxAddressFor } from "@/lib/milo/inbox";
import type { ToolCtx, ToolResult } from "@/lib/milo/tools";

type Emit = (e: { label: string; detail?: string }) => void;

const STATUSES: string[] = ["new", "contacted", "replied", "won", "lost"];

/**
 * "KSh 24000", "$45", "€30", "45" → amount in cents plus the currency it was
 * written in.
 *
 * Dropping the currency was a real bug: "KSh 24000" was stored as 2400000
 * cents and rendered "$24,000", which is off by roughly 130x and is a false
 * statement about money. If we cannot tell the currency we say so by leaving it
 * null and let the caller keep the account's own default, rather than quietly
 * assuming dollars.
 */
export function parseMoney(input: unknown): { cents: number | null; currency: string | null } {
  const text = String(input ?? "").trim();
  if (!text) return { cents: null, currency: null };

  const m = text.match(/(\d[\d,]*(?:\.\d{1,2})?)/);
  if (!m) return { cents: null, currency: null };

  const n = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(n) || n < 0) return { cents: null, currency: null };

  const t = text.toLowerCase();
  let currency: string | null = null;
  if (/ksh|kes|kenyan shilling/.test(t)) currency = "kes";
  else if (/\bngn\b|₦/.test(t)) currency = "ngn";
  else if (/\bzar\b|\br\d/.test(t)) currency = "zar";
  else if (/€|\beur\b/.test(t)) currency = "eur";
  else if (/£|\bgbp\b/.test(t)) currency = "gbp";
  else if (/\$|\busd\b/.test(t)) currency = "usd";

  return { cents: Math.round(n * 100), currency };
}

/** Back-compat shape for callers that only want the number. */
export function parseValue(input: unknown): number | null {
  return parseMoney(input).cents;
}

const SYMBOLS: Record<string, string> = { kes: "KSh ", usd: "$", eur: "€", gbp: "£", ngn: "₦", zar: "R " };

/**
 * The currency to assume when the owner typed a bare number.
 *
 * Guessing dollars for a Nairobi account turns "24000" into $24,000 — off by
 * ~130x. We use the business's own country, and when that is unavailable we do
 * NOT guess a symbol: the amount is shown with its bare number instead. A number
 * with no currency is incomplete; a number with the wrong currency is false.
 */
export async function accountCurrency(
  supabase: { from: (t: string) => any },
  userId: string
): Promise<string | null> {
  // The Supabase builder is thenable, not a Promise: calling .catch() on the
  // chain throws "catch is not a function". Await it, then read .data.
  let profile: any = null;
  let site: any = null;
  try {
    const r = await supabase.from("profiles").select("country").eq("id", userId).maybeSingle();
    profile = r?.data ?? null;
  } catch {
    profile = null;
  }
  try {
    const r = await supabase.from("sites").select("content").eq("user_id", userId)
      .order("created_at", { ascending: false }).limit(1).maybeSingle();
    site = r?.data ?? null;
  } catch {
    site = null;
  }

  const country = String(profile?.country ?? "").toUpperCase();
  const BY_COUNTRY: Record<string, string> = {
    KE: "kes", NG: "ngn", ZA: "zar", TZ: "tzs", UG: "ugx",
    US: "usd", GB: "gbp", CA: "cad", IN: "inr", AE: "aed",
    DE: "eur", FR: "eur", ES: "eur", IT: "eur", NL: "eur", IE: "eur", PT: "eur",
  };
  if (BY_COUNTRY[country]) return BY_COUNTRY[country];

  // Fall back to a currency the site's own copy already uses, which is the
  // strongest signal we have about where this business sells.
  const html = String(site?.content?.html ?? site?.content?.markdown ?? "");
  if (/KSh|KES/i.test(html)) return "kes";
  if (/₦|NGN/.test(html)) return "ngn";
  if (/€|EUR/.test(html)) return "eur";
  if (/£|GBP/.test(html)) return "gbp";

  return null;
}

function money(cents: number, currency = "usd") {
  if (!cents) return "0";
  const c = (currency || "usd").toLowerCase();
  const symbol = SYMBOLS[c] ?? `${c.toUpperCase()} `;
  return `${symbol}${(cents / 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

/* ------------------------------------------------------------------------ */
/* add_lead                                                                 */
/* ------------------------------------------------------------------------ */

export const addLead = {
  def: {
    type: "function" as const,
    function: {
      name: "add_lead",
      description:
        "Put a real named prospect on the leads list. Use this the moment the owner names someone — a customer, a shop, an enquiry — instead of writing a generic 'lead generation plan'. Sets a next action so the lead does not rot.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "The person or business, as the owner described them" },
          email: { type: "string", description: "Their email, if known" },
          phone: { type: "string", description: "Their phone, if known" },
          company: { type: "string", description: "Company, if different from the name" },
          source: { type: "string", description: "Where they came from: referral, walk-in, Instagram, inbox…" },
          notes: { type: "string", description: "What they want, what was said, anything worth remembering" },
          value: { type: "string", description: "Deal size, e.g. '450' or 'KSh 2500'. Only if the owner said it." },
          next_action: { type: "string", description: "The very next thing to do, e.g. 'Send the price list'" },
        },
        required: ["name"],
      },
    },
  },
  async run(args: any, ctx: ToolCtx, emit: Emit): Promise<ToolResult> {
    const name = String(args.name ?? "").trim();
    if (!name) return { ok: false, summary: "I need a name to add a lead." };

    const email = String(args.email ?? "").trim().toLowerCase() || null;
    if (email && !/.+@.+/.test(email)) {
      return { ok: false, summary: `"${email}" is not an email address.` };
    }

    const nextAction = String(args.next_action ?? "").trim() || "Send the first message";
    // The currency travels with the amount, or the number is meaningless.
    const amount = parseMoney(args.value);
    const admin = adminClient();
    const fallbackCurrency = amount.cents && !amount.currency ? await accountCurrency(admin, ctx.userId) : null;

    const { data, error } = await admin
      .from("leads")
      .insert({
        user_id: ctx.userId,
        name: name.slice(0, 160),
        email,
        phone: String(args.phone ?? "").slice(0, 60) || null,
        company: String(args.company ?? "").slice(0, 160) || null,
        source: String(args.source ?? "Milo").slice(0, 80),
        notes: String(args.notes ?? "").slice(0, 2000) || null,
        status: "new",
        next_action: nextAction.slice(0, 240),
        value_cents: amount.cents,
        currency: amount.currency ?? fallbackCurrency ?? null,
      })
      .select()
      .single();

    if (error) {
      if (error.code === "23505") {
        return { ok: false, summary: `${name} is already on the leads list.` };
      }
      return { ok: false, summary: `I couldn't save that lead: ${error.message}` };
    }

    emit({ label: `Added ${name} to leads` });
    await admin.from("activity").insert({ user_id: ctx.userId, message: `Added ${name} to the leads list` });

    return {
      ok: true,
      summary: `Added ${name} — next: ${nextAction}`,
      link: { label: "Open leads", href: `${ctx.origin}/workspace/leads` },
      data: { lead: data, next_action: nextAction },
    };
  },
};

/* ------------------------------------------------------------------------ */
/* list_leads                                                               */
/* ------------------------------------------------------------------------ */

export const listLeads = {
  def: {
    type: "function" as const,
    function: {
      name: "list_leads",
      description:
        "Read the leads list — who is on it, what stage they are at, what is overdue and what has been won. Use before answering any question about pipeline, follow-ups or who owes a reply.",
      parameters: {
        type: "object",
        properties: {
          status: { type: "string", description: "Filter: new, contacted, replied, won, lost. Omit for everything open." },
        },
        required: [],
      },
    },
  },
  async run(args: any, ctx: ToolCtx, emit: Emit): Promise<ToolResult> {
    const admin = adminClient();
    let q = admin.from("leads").select("*").eq("user_id", ctx.userId).order("created_at", { ascending: false }).limit(200);
    if (args.status && STATUSES.includes(String(args.status))) q = q.eq("status", String(args.status));
    else q = q.neq("status", "lost");

    const { data, error } = await q;
    if (error) return { ok: false, summary: `I couldn't read the leads list: ${error.message}` };

    const leads = (data ?? []) as any[];
    if (!leads.length) {
      return {
        ok: true,
        summary: "The leads list is empty.",
        data: { leads: [], empty: true },
      };
    }

    const now = Date.now();
    const overdue = leads.filter((l) => l.next_action_at && new Date(l.next_action_at).getTime() < now);
    const won = leads.filter((l) => l.status === "won");
    const total = won.reduce((s, l) => s + (l.value_cents ?? 0), 0);

    emit({ label: `Read ${leads.length} leads` });

    return {
      ok: true,
      summary:
        `${leads.length} lead${leads.length === 1 ? "" : "s"}` +
        (overdue.length ? `, ${overdue.length} overdue` : "") +
        (won.length ? `, ${won.length} won worth ${money(total, won[0]?.currency)}` : ""),
      link: { label: "Open leads", href: `${ctx.origin}/workspace/leads` },
      data: {
        leads: leads.map((l) => ({
          id: l.id, name: l.name, email: l.email, company: l.company,
          status: l.status, next_action: l.next_action, next_action_at: l.next_action_at,
          value_cents: l.value_cents, notes: l.notes, source: l.source,
        })),
        overdue: overdue.map((l) => ({ id: l.id, name: l.name, next_action: l.next_action })),
        won_value_cents: total,
      },
    };
  },
};

/* ------------------------------------------------------------------------ */
/* update_lead                                                              */
/* ------------------------------------------------------------------------ */

export const updateLead = {
  def: {
    type: "function" as const,
    function: {
      name: "update_lead",
      description:
        "Move a lead along: mark them contacted, replied, won or lost, record what happened in notes, or set the next action. Match by name or id. Only mark won when the owner says the deal closed — never because a conversation went well.",
      parameters: {
        type: "object",
        properties: {
          lead: { type: "string", description: "The lead's name (or its id) as it appears on the list" },
          status: { type: "string", description: "new, contacted, replied, won or lost" },
          notes: { type: "string", description: "Append a line about what happened" },
          next_action: { type: "string", description: "What to do next" },
          value: { type: "string", description: "Deal size, if it changed" },
        },
        required: ["lead"],
      },
    },
  },
  async run(args: any, ctx: ToolCtx, emit: Emit): Promise<ToolResult> {
    const needle = String(args.lead ?? "").trim();
    if (!needle) return { ok: false, summary: "Which lead?" };

    const admin = adminClient();
    const { data: rows } = await admin.from("leads").select("*").eq("user_id", ctx.userId).limit(500);
    const leads = (rows ?? []) as any[];

    const byId = leads.find((l) => l.id === needle);
    const matches = byId
      ? [byId]
      : leads.filter((l) => String(l.name).toLowerCase().includes(needle.toLowerCase()));

    if (!matches.length) {
      return {
        ok: false,
        summary: `I can't find "${needle}" on the leads list. Add them first?`,
        data: { leads: leads.map((l) => l.name) },
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        summary: `That matches ${matches.length} leads: ${matches.map((l) => l.name).join(", ")}. Which one?`,
        data: { matches: matches.map((l) => ({ id: l.id, name: l.name })) },
      };
    }

    const lead = matches[0];
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };

    if (args.status !== undefined) {
      if (!STATUSES.includes(String(args.status))) {
        return { ok: false, summary: `"${args.status}" is not a stage. Use new, contacted, replied, won or lost.` };
      }
      patch.status = args.status;
      if (["contacted", "replied"].includes(String(args.status))) {
        patch.last_contact_at = new Date().toISOString();
      }
    }

    if (args.notes) {
      // Append rather than overwrite: notes are a history, and silently
      // replacing what the owner wrote earlier is how context gets destroyed.
      const stamp = new Date().toISOString().slice(0, 10);
      patch.notes = [lead.notes, `${stamp}: ${String(args.notes).trim()}`].filter(Boolean).join("\n").slice(0, 2000);
    }

    if (args.next_action !== undefined) patch.next_action = String(args.next_action).slice(0, 240) || null;
    if (args.value !== undefined) {
      const amount = parseMoney(args.value);
      patch.value_cents = amount.cents;
      if (amount.currency) patch.currency = amount.currency;
    }

    const { error } = await admin.from("leads").update(patch).eq("id", lead.id).eq("user_id", ctx.userId);
    if (error) return { ok: false, summary: `I couldn't update that lead: ${error.message}` };

    emit({ label: `Updated ${lead.name}` });
    return {
      ok: true,
      summary: `${lead.name}${patch.status ? ` → ${patch.status}` : " updated"}`,
      link: { label: "Open leads", href: `${ctx.origin}/workspace/leads` },
    };
  },
};

/* ------------------------------------------------------------------------ */
/* read_inbox                                                               */
/* ------------------------------------------------------------------------ */

export const readInbox = {
  def: {
    type: "function" as const,
    function: {
      name: "read_inbox",
      description:
        "Read what has come in from customers — the actual messages, sender, subject and body. Use this whenever the owner asks 'anything from customers?', 'who emailed me?', or before drafting a reply. Also reports whether an email source is connected, so 'empty' is never confused with 'not connected'.",
      parameters: {
        type: "object",
        properties: {
          only: { type: "string", description: "'unread' (default), 'all', or a status name" },
          limit: { type: "number", description: "How many to read, default 10" },
        },
        required: [],
      },
    },
  },
  async run(args: any, ctx: ToolCtx, emit: Emit): Promise<ToolResult> {
    const admin = adminClient();
    const only = String(args.only ?? "unread");
    const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 25);

    let q = admin.from("inbox_messages").select("*").eq("user_id", ctx.userId)
      .order("received_at", { ascending: false }).limit(limit);
    if (only === "unread") q = q.eq("status", "unread");
    else if (["read", "replied", "archived"].includes(only)) q = q.eq("status", only);

    const [{ data, error }, { data: profile }, { data: token }, { data: integ }] = await Promise.all([
      q,
      admin.from("profiles").select("inbox_address,inbox_enabled").eq("id", ctx.userId).maybeSingle(),
      admin.from("integration_tokens").select("slug").eq("user_id", ctx.userId).eq("slug", "gmail").maybeSingle(),
      admin.from("integrations").select("slug,status").eq("user_id", ctx.userId).eq("slug", "gmail").maybeSingle(),
    ]);

    if (error) return { ok: false, summary: `I couldn't read the inbox: ${error.message}` };

    const messages = (data ?? []) as any[];
    const address = inboxAddressFor((profile as any)?.inbox_address);
    const gmailLive = Boolean(token) || (integ as any)?.status === "connected";

    // Nothing connected is a different fact from nothing received, and telling
    // them apart is the whole point of this branch.
    if (!messages.length && !gmailLive) {
      return {
        ok: true,
        summary: address
          ? `No messages yet. Forward customer mail to ${address} and it lands here.`
          : "No messages yet, and no email source is set up — so nothing could arrive.",
        data: {
          messages: [], wired: false, gmail_connected: false, address,
          how_to_wire: address
            ? `Set a forward in your email for customer mail, sending it to ${address}.`
            : "The inbox has no forwarding address on this account yet.",
        },
      };
    }

    emit({ label: `Read ${messages.length} message${messages.length === 1 ? "" : "s"}` });

    return {
      ok: true,
      summary: messages.length
        ? `${messages.length} message${messages.length === 1 ? "" : "s"} — newest: "${messages[0].subject}" from ${messages[0].from_name || messages[0].from_email || "someone"}`
        : "No messages waiting.",
      link: { label: "Open inbox", href: `${ctx.origin}/workspace/inbox` },
      data: {
        messages: messages.map((m) => ({
          id: m.id, from: m.from_name || m.from_email, from_email: m.from_email,
          subject: m.subject, body: (m.body ?? "").slice(0, 4000), received_at: m.received_at,
          status: m.status, source: m.source,
        })),
        wired: true, gmail_connected: gmailLive, address,
      },
    };
  },
};

/* ------------------------------------------------------------------------ */
/* draft_reply                                                              */
/* ------------------------------------------------------------------------ */

export const draftReply = {
  def: {
    type: "function" as const,
    function: {
      name: "draft_reply",
      description:
        "Write a reply to a customer message and put it in the outbound queue. This does NOT send — the owner approves it, or it goes out after the cool-down if auto-send is on. Write in the owner's voice, answer what they actually asked, and never promise money, discounts or dates the owner has not agreed to.",
      parameters: {
        type: "object",
        properties: {
          message_id: { type: "string", description: "The inbox message id from read_inbox" },
          body: { type: "string", description: "The reply text, ready to send as-is" },
        },
        required: ["message_id", "body"],
      },
    },
  },
  async run(args: any, ctx: ToolCtx, emit: Emit): Promise<ToolResult> {
    const id = String(args.message_id ?? "").trim();
    const body = String(args.body ?? "").trim();
    if (!id || !body) return { ok: false, summary: "I need the message and the reply text." };

    const admin = adminClient();
    const { data } = await admin.from("inbox_messages").select("*").eq("id", id).eq("user_id", ctx.userId).maybeSingle();
    const m = data as any;
    if (!m) return { ok: false, summary: "That message isn't in your inbox." };
    if (!m.from_email) {
      return { ok: false, summary: "That message has no usable sender address, so there is nobody to reply to." };
    }

    const { data: aut } = await admin.from("milo_autonomy").select("auto_send").eq("user_id", ctx.userId).maybeSingle();

    const subject = /^re:/i.test(m.subject ?? "") ? m.subject : `Re: ${m.subject ?? "your message"}`;

    const q = await enqueue({
      userId: ctx.userId,
      taskId: null,
      channel: "gmail",
      kind: "reply",
      title: subject,
      body,
      recipient: m.from_email,
      replyToMessageId: m.id,
      auto: true,
      autoSend: Boolean((aut as any)?.auto_send),
    });

    if (!q.item) return { ok: false, summary: q.error ?? "I couldn't queue that reply." };

    await admin.from("inbox_messages").update({ status: "read", reply_queue_id: q.item.id }).eq("id", id);

    emit({ label: `Drafted a reply to ${m.from_name || m.from_email}` });

    return {
      ok: true,
      summary: `Reply drafted. ${q.note}`,
      link: { label: "Review the reply", href: `${ctx.origin}/workspace/outbound` },
      data: { queue_id: q.item.id, to: m.from_email, subject, sent: false },
    };
  },
};

/* ------------------------------------------------------------------------ */
/* send_reply                                                               */
/* ------------------------------------------------------------------------ */

export const sendReply = {
  def: {
    type: "function" as const,
    function: {
      name: "send_reply",
      description:
        "Actually send a reply the owner has just approved out loud ('send it'). Requires a real connected mailbox — if Gmail is not connected this fails and says so. Never call this on your own initiative after drafting; only when the owner has now said to send.",
      parameters: {
        type: "object",
        properties: {
          queue_id: { type: "string", description: "The queue_id returned by draft_reply" },
        },
        required: ["queue_id"],
      },
    },
  },
  async run(args: any, ctx: ToolCtx, emit: Emit): Promise<ToolResult> {
    const queueId = String(args.queue_id ?? "").trim();
    if (!queueId) return { ok: false, summary: "Which draft should I send?" };

    const admin = adminClient();
    const { data: token } = await admin
      .from("integration_tokens").select("access_token").eq("user_id", ctx.userId).eq("slug", "gmail").maybeSingle();

    if (!token?.access_token) {
      // No mailbox means no sending. Say the true reason and offer the paths
      // that do work, rather than reporting a failed send the owner can't fix.
      return {
        ok: false,
        summary:
          "No mailbox is connected, so I can't send email. Connect Gmail in Connections, or copy the draft and send it from your own email — the reply is saved in Documents either way.",
        data: { needs_connect: "gmail", sent: false },
      };
    }

    const used = await attemptsToday(ctx.userId);
    if (used >= DAILY_SEND_CAP) {
      return { ok: false, summary: `That is the ${DAILY_SEND_CAP}-send daily limit. Nothing was sent.`, data: { sent: false } };
    }

    emit({ label: "Sending the reply" });
    const out = await deliverNow(queueId, ctx.userId);
    if (!out.ok) return { ok: false, summary: `It didn't send: ${out.error}`, data: { sent: false } };

    return {
      ok: true,
      summary: "Sent.",
      data: { sent: true },
    };
  },
};

/* ------------------------------------------------------------------------ */
/* connect_inbox — how to get mail flowing                                  */
/* ------------------------------------------------------------------------ */

export const connectInbox = {
  def: {
    type: "function" as const,
    function: {
      name: "connect_inbox",
      description:
        "Explain or set up HOW mail gets in: returns the account's forwarding address (works with any provider) and whether Gmail is connected. Use only when the owner asks how to wire email up — read_inbox already reports the connection state when they ask what arrived.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  async run(_args: any, ctx: ToolCtx, emit: Emit): Promise<ToolResult> {
    const admin = adminClient();
    const [{ data: profile }, { data: token }] = await Promise.all([
      admin.from("profiles").select("inbox_address").eq("id", ctx.userId).maybeSingle(),
      admin.from("integration_tokens").select("slug").eq("user_id", ctx.userId).eq("slug", "gmail").maybeSingle(),
    ]);

    const address = inboxAddressFor((profile as any)?.inbox_address);
    const gmail = Boolean(token);

    emit({ label: address ? "Found the forwarding address" : "Checked how mail gets in" });

    /**
     * Always ok: true.
     *
     * This tool's job is to find out how mail can arrive. "There is no inbound
     * domain on this deployment" is the ANSWER, not a failure — reporting it as
     * a failed step made the chat say "2 failed" after Milo had in fact answered
     * the question correctly, which is the opposite of the reassurance an owner
     * needs when they are wondering why their inbox is quiet.
     */
    if (!address) {
      return {
        ok: true,
        summary: gmail
          ? "Gmail is connected, so mail can be pulled directly. No forwarding address is configured on this deployment."
          : "No forwarding address is configured on this deployment, and Gmail is not connected — so no mail can arrive yet. Nothing is lost; nothing has been set up to receive it.",
        data: { address: null, gmail_connected: gmail, wired: gmail },
      };
    }

    return {
      ok: true,
      summary: `Forward customer mail to ${address} — that works with any email provider.${gmail ? " Gmail is also connected, so mail can be pulled directly." : ""}`,
      link: { label: "Open inbox", href: `${ctx.origin}/workspace/inbox` },
      data: { address, gmail_connected: gmail, wired: true },
    };
  },
};

export const LEAD_INBOX_TOOLS = [addLead, listLeads, updateLead, readInbox, draftReply, sendReply, connectInbox];

/* ------------------------------------------------------------------------ */
/* The leads document                                                       */
/* ------------------------------------------------------------------------ */

/**
 * The block that makes a "find leads" document an actual list.
 *
 * The old leads.find output was a plan about where leads might be: segments,
 * qualifying signals, "build the list by hand". True, and useless — the owner
 * already knew they needed leads. This replaces it with the rows they actually
 * have, plus the ones that need chasing, so the document and the Leads screen
 * can never disagree.
 *
 * When the list is empty it says so and asks for a name, because an empty table
 * dressed up as strategy is the thing that made the old version hollow.
 */
export async function leadsDigest(
  supabase: { from: (t: string) => any },
  userId: string
): Promise<{ heading: string; body: string }> {
  const { data } = await supabase
    .from("leads")
    .select("name,company,status,next_action,next_action_at,value_cents,currency,source,last_contact_at,created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(100);

  const leads = (data ?? []) as any[];
  if (!leads.length) {
    return {
      heading: "On your list right now",
      body:
        "Nobody yet. That is not a reason to write a strategy — it is a reason to name one person.\n\n" +
        "Tell me who you already know about: the shop that asked about bulk orders, the person who DM'd you, the office manager from last month. " +
        "Say a name and I'll put them on the list with the next thing to do. Ten real names beats a thousand scraped ones.",
    };
  }

  const open = leads.filter((l) => l.status !== "won" && l.status !== "lost");
  const now = Date.now();
  const overdue = open.filter((l) => l.next_action_at && new Date(l.next_action_at).getTime() < now);
  const won = leads.filter((l) => l.status === "won");
  const value = won.reduce((s, l) => s + (l.value_cents ?? 0), 0);

  const line = (l: any) =>
    `· ${l.name}${l.company && l.company !== l.name ? ` (${l.company})` : ""} — ${l.status}` +
    (l.next_action ? ` · next: ${l.next_action}` : " · no next action") +
    (l.next_action_at && new Date(l.next_action_at).getTime() < now ? " · OVERDUE" : "");

  const parts: string[] = [];
  parts.push(`${leads.length} on the list — ${open.length} open, ${won.length} won${value ? ` worth ${money(value, won[0]?.currency)}` : ""}.`);
  parts.push("");
  parts.push("Everyone, newest first:");
  parts.push(leads.slice(0, 40).map(line).join("\n"));
  if (overdue.length) {
    parts.push("");
    parts.push(`Needs attention now (${overdue.length}):`);
    parts.push(overdue.slice(0, 15).map(line).join("\n"));
  }
  parts.push("");
  parts.push("Open the Leads screen to change a stage or set the next action — this document is a snapshot, the list is live.");

  return { heading: "On your list right now", body: parts.join("\n") };
}
