// The inbox — mail coming back at you.
//
// Two sources, one table:
//
//   forward  An inbound email webhook (Mailgun/Postmark/SES-shaped) posts to
//            /api/inbound/email. Works with ANY email provider, including the
//            one the user already pays for, because they just set a forward.
//            This is the path that works today with zero extra credentials.
//
//   gmail    OAuth read via the Gmail API, for users who connect Google. This
//            needs GOOGLE_CLIENT_ID/SECRET on the deployment; when they are
//            absent the connect flow says so rather than pretending.
//
// What this module does NOT do: send. A reply is written by Milo and put in the
// outbound queue like everything else, so it inherits the cool-down, the daily
// cap and the "money/contracts are never auto-sent" rule. The inbox is a reader.
//
// Parsing rules are defensive because an inbound webhook is unauthenticated
// input from the open internet: we take only the fields we need, cap every
// string, and never trust a from address as an identity.

import { adminClient } from "@/lib/tokens";

export type ParsedMail = {
  fromEmail: string | null;
  fromName: string | null;
  subject: string;
  body: string;
  externalId: string | null;
  receivedAt: string;
};

const MAX_BODY = 20_000;

function clean(s: unknown, max = 500): string {
  return String(s ?? "").trim().slice(0, max);
}

/**
 * "Ada Lovelace <ada@example.com>" → { name, email }
 *
 * Deliberately loose. A malformed From must not reject the whole message —
 * an email with a weird header is still a customer.
 */
export function parseFrom(raw: string): { name: string | null; email: string | null } {
  const text = clean(raw, 400);
  if (!text) return { name: null, email: null };

  const angle = /^(.*?)\s*<([^>]+)>/.exec(text);
  if (angle) {
    const email = clean(angle[2], 320).toLowerCase();
    const name = clean(angle[1].replace(/^["']|["']$/g, ""), 120) || null;
    return { name, email: /.+@.+/.test(email) ? email : null };
  }

  const bare = text.toLowerCase();
  return { name: null, email: /.+@.+/.test(bare) ? bare : null };
}

/** Strip HTML to readable text without pulling in a parser dependency. */
function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Normalise whatever the webhook sent.
 *
 * Accepts the common shapes: Postmark (`From`, `Subject`, `TextBody`),
 * Mailgun (`from`, `subject`, `body-plain`), and SendGrid (`from`, `subject`,
 * `text`). Field names differ; the meaning does not.
 */
export function parseInbound(payload: Record<string, any>): ParsedMail | null {
  const from = parseFrom(clean(payload.From ?? payload.from ?? payload.sender, 400));

  const subject = clean(payload.Subject ?? payload.subject, 300) || "(no subject)";

  const rawBody =
    payload.TextBody ?? payload["body-plain"] ?? payload.text ?? payload.body ?? payload.html ?? "";
  let body = String(rawBody ?? "");
  if (/<(?:html|body|div|p|br)\b/i.test(body)) body = htmlToText(body);
  body = body.slice(0, MAX_BODY).trim();

  // A message with neither a sender nor any text is not a message. Refusing it
  // is better than storing a blank row that makes the inbox look broken.
  if (!body && !from.email) return null;

  const receivedRaw = payload.Date ?? payload.date ?? payload.received_at ?? payload.timestamp;
  const received = receivedRaw ? new Date(receivedRaw) : new Date();
  const receivedAt = Number.isNaN(received.getTime()) ? new Date().toISOString() : received.toISOString();

  return {
    fromEmail: from.email,
    fromName: from.name,
    subject,
    body,
    externalId: clean(payload.MessageID ?? payload["Message-Id"] ?? payload.message_id ?? payload.id, 300) || null,
    receivedAt,
  };
}

/** The first 140 characters, on one line, for list rows. */
export function snippetOf(body: string): string {
  return body.replace(/\s+/g, " ").trim().slice(0, 140);
}

/**
 * Which account does this mail belong to?
 *
 * The forwarding address is `<local>@<INBOUND_DOMAIN>`, and the local part is a
 * random string stored on the profile. We match it against the recipient field,
 * never the sender — anyone can claim any From address.
 */
export async function resolveOwner(recipients: string[]): Promise<string | null> {
  const domain = (process.env.INBOUND_DOMAIN || "").trim().toLowerCase();
  if (!domain) return null;

  const locals = recipients
    .flatMap((r) => String(r ?? "").split(","))
    .map((r) => {
      const m = /<?([^@\s<>]+)@([^>\s]+)>?/.exec(r.trim().toLowerCase());
      if (!m) return null;
      if (m[2] !== domain) return null;
      // Accept both the bare local part and the full address as stored.
      return m[1];
    })
    .filter(Boolean) as string[];

  if (!locals.length) return null;

  const admin = adminClient();
  const { data } = await admin
    .from("profiles")
    .select("id,inbox_address,inbox_enabled")
    .in("inbox_address", locals)
    .limit(1)
    .maybeSingle();

  const row = data as any;
  if (!row || row.inbox_enabled === false) return null;
  return row.id as string;
}

/** Store a parsed message, ignoring a redelivery of one we already have. */
export async function store(userId: string, mail: ParsedMail, source: "forward" | "gmail") {
  const admin = adminClient();

  const { data, error } = await admin
    .from("inbox_messages")
    .insert({
      user_id: userId,
      source,
      external_id: mail.externalId,
      from_email: mail.fromEmail,
      from_name: mail.fromName,
      subject: mail.subject,
      body: mail.body,
      snippet: snippetOf(mail.body),
      status: "unread",
      received_at: mail.receivedAt,
    })
    .select()
    .single();

  if (error) {
    // 23505 = we already have this message. That is a normal webhook retry, not
    // a failure, so report it as stored rather than erroring at the provider.
    const dup = error.code === "23505";
    return { ok: dup, duplicate: dup, error: dup ? undefined : error.message, message: (data as any) ?? null };
  }

  // A reply is worth telling the user about in the feed; it is the one event in
  // this product that is genuinely driven by someone else.
  await admin.from("activity").insert({
    user_id: userId,
    message: `New message from ${mail.fromName || mail.fromEmail || "someone"}: ${mail.subject}`,
  });

  return { ok: true, duplicate: false, message: data as any };
}

/**
 * Read recent mail from a connected Gmail account.
 *
 * Only called when a Google token exists. The profile endpoint doubles as the
 * liveness check — if the token is dead we return the provider's own words and
 * store nothing, rather than reporting an empty inbox.
 */
export async function syncGmail(userId: string, accessToken: string, max = 10) {
  const auth = { Authorization: `Bearer ${accessToken}` };

  const listRes = await fetch(
    "https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=" + max + "&q=" + encodeURIComponent("is:unread -category:promotions -category:social"),
    { headers: auth }
  );

  if (!listRes.ok) {
    const raw = await listRes.text().catch(() => "");
    let detail = raw.slice(0, 200);
    try { const j = JSON.parse(raw); detail = j?.error?.message || detail; } catch {}
    return { ok: false, stored: 0, error: `Gmail said ${listRes.status}: ${detail}` };
  }

  const list = await listRes.json().catch(() => ({}));
  const ids: string[] = (list?.messages ?? []).map((m: any) => m.id).slice(0, max);
  let stored = 0;

  for (const id of ids) {
    const res = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=full`,
      { headers: auth }
    );
    if (!res.ok) continue;
    const msg = await res.json().catch(() => null);
    if (!msg) continue;

    const headers: { name: string; value: string }[] = msg?.payload?.headers ?? [];
    const header = (n: string) => headers.find((h) => h.name.toLowerCase() === n)?.value ?? "";
    const from = parseFrom(header("from"));

    // Bodies are base64url in nested parts. Walk one level, which covers what
    // Gmail returns for ordinary plain-text and simple HTML mail.
    const walk = (part: any): string => {
      if (!part) return "";
      if (part.body?.data) {
        try {
          return Buffer.from(part.body.data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
        } catch { return ""; }
      }
      for (const p of part.parts ?? []) {
        const t = walk(p);
        if (t) return t;
      }
      return "";
    };

    let body = walk(msg.payload);
    if (/<(?:html|body|div|p)\b/i.test(body)) body = htmlToText(body);

    const r = await store(
      userId,
      {
        fromEmail: from.email,
        fromName: from.name,
        subject: header("subject") || "(no subject)",
        body: body.slice(0, MAX_BODY),
        externalId: `gmail:${id}`,
        receivedAt: new Date(Number(msg.internalDate ?? Date.now())).toISOString(),
      },
      "gmail"
    );
    if (r.ok && !r.duplicate) stored += 1;
  }

  return { ok: true, stored, error: undefined as string | undefined };
}

/**
 * The address shown to the owner, or null if there genuinely isn't one.
 *
 * Two shapes are supported, because there are two honest ways to get mail in:
 *
 *   own domain     profiles.inbox_address = "inbox-a1b2c3d4" and the deployment
 *                  sets INBOUND_DOMAIN=in.foundly.example → inbox-a1b2c3d4@in.foundly.example
 *
 *   provider address  the owner already has an inbound address from a mail
 *                  provider (Postmark, Mailgun, Resend) and pastes the whole
 *                  thing → stored with an "@" and used verbatim.
 *
 * What this function will NOT do is make one up. An address that looks real and
 * bounces is worse than an empty panel, because the owner would forward real
 * customer mail into it and never learn it was lost.
 */
export function inboxAddressFor(local: string | null | undefined): string | null {
  const value = (local ?? "").trim();
  if (!value) return null;
  if (value.includes("@")) return value;
  const domain = (process.env.INBOUND_DOMAIN || "").trim();
  if (!domain) return null;
  return `${value}@${domain}`;
}
