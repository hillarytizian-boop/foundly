import { NextResponse } from "next/server";
import { parseInbound, resolveOwner, store } from "@/lib/milo/inbox";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Inbound email webhook — the path that works with any mail provider.
 *
 * The user is given an address like `inbox-a1b2c3d4e5f6@<INBOUND_DOMAIN>` and
 * sets a forward on their existing inbox. Whatever provider they already pay
 * for (Gmail, Zoho, Fastmail, a host) posts here, and Foundly never needs
 * their mailbox password for this to work.
 *
 * SECURITY
 * The URL carries no secret of its own: the recipient address IS the routing
 * key, and its local part is 12 random hex characters, so it cannot be guessed
 * and mail cannot be pushed into somebody else's inbox. Optionally, when
 * INBOUND_WEBHOOK_SECRET is set, it is also required — that stops anyone who
 * guesses an address from spraying junk into the account.
 *
 * An unauthenticated endpoint returning 500 makes providers retry and
 * eventually disable the webhook, so every path below answers deliberately.
 */
export async function POST(req: Request) {
  const url = new URL(req.url);

  const expected = process.env.INBOUND_WEBHOOK_SECRET?.trim();
  if (expected) {
    const given =
      req.headers.get("x-inbound-secret") ??
      req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
      url.searchParams.get("secret") ??
      "";
    if (given !== expected) {
      return NextResponse.json({ error: "Bad secret" }, { status: 401 });
    }
  }

  const ctype = req.headers.get("content-type") ?? "";
  let payload: Record<string, any> = {};

  try {
    if (ctype.includes("application/json")) {
      payload = await req.json();
    } else {
      // form-encoded, which is what Mailgun sends
      const fd = await req.formData();
      payload = Object.fromEntries([...fd.entries()].map(([k, v]) => [k, typeof v === "string" ? v : ""]));
    }
  } catch {
    return NextResponse.json({ error: "Could not read the body" }, { status: 400 });
  }

  // Recipient fields differ per provider. Try all the shapes before giving up.
  const recipients = [
    payload.To, payload.to, payload.recipient, payload.Recipient, payload["envelope-to"],
    payload.OriginalRecipient, payload["X-Original-To"], payload.OriginalTo,
  ]
    .filter(Boolean)
    .flatMap((r: unknown) => String(r).split(","));

  // A provider that puts the address in the URL saves us guessing.
  for (const key of ["to", "recipient"]) {
    const v = url.searchParams.get(key);
    if (v) recipients.push(v);
  }

  if (!recipients.length) {
    return NextResponse.json({ error: "No recipient address in the payload" }, { status: 400 });
  }

  const ownerId = await resolveOwner(recipients);
  if (!ownerId) {
    // Not an error the provider should retry: this address simply is not one of
    // ours, or the account turned the inbox off.
    return NextResponse.json({ ok: true, ignored: "no matching inbox address" }, { status: 202 });
  }

  const mail = parseInbound(payload);
  if (!mail) {
    return NextResponse.json({ ok: true, ignored: "not a readable message" }, { status: 202 });
  }

  const result = await store(ownerId, mail, "forward");
  if (!result.ok) {
    // This one IS worth retrying — the database failed, not the content.
    return NextResponse.json({ error: result.error ?? "Could not store the message" }, { status: 500 });
  }

  return NextResponse.json({ ok: true, duplicate: result.duplicate });
}

/** Providers poke the URL when you save it. Answering 200 keeps them happy. */
export async function GET() {
  return NextResponse.json({
    ok: true,
    note: "Inbound email endpoint. Point your provider's forward or inbound parse here.",
  });
}
