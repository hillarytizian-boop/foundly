import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { parseMoney, accountCurrency } from "@/lib/milo/lead-tools";

export const dynamic = "force-dynamic";

/**
 * Leads — people you might sell to, and the next thing to do about each.
 *
 * The design decision worth stating: every lead carries `next_action` and
 * `next_action_at`, and the list sorts overdue-first. A prospect list without a
 * next action is a list of names that rots, and "Milo closes your deals" is
 * only true if something chases them.
 *
 * Duplicate protection lives in the database (unique on user_id + lower(email)),
 * so adding the same person twice is a friendly message, not a second row.
 */

const STATUSES = ["new", "contacted", "replied", "won", "lost"] as const;

/**
 * Amount + currency for a typed value.
 *
 * With a symbol ("KSh 24000") we store what was written. With a bare number we
 * ask the account what currency it does business in, and if that is unknown we
 * store null — because showing "24000" plainly is honest, and showing "$24,000"
 * for a Nairobi business is not.
 */
async function valueFields(
  supabase: any,
  userId: string,
  value: unknown
): Promise<{ value_cents: number | null; currency: string | null }> {
  const amount = parseMoney(value);
  if (amount.cents === null) return { value_cents: null, currency: null };
  if (amount.currency) return { value_cents: amount.cents, currency: amount.currency };
  return { value_cents: amount.cents, currency: await accountCurrency(supabase, userId) };
}
type Status = (typeof STATUSES)[number];

// parseMoney is shared with the agent's tools, so the screen and the chat can
// never disagree about what "KSh 24000" means.

export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Sign in first" }, { status: 401 });

  const { data, error } = await supabase
    .from("leads")
    .select("*")
    .eq("user_id", user.id)
    .order("created_at", { ascending: false })
    .limit(300);

  if (error) return NextResponse.json({ error: error.message, leads: [] }, { status: 500 });

  const leads = (data ?? []) as any[];

  // The numbers a small business actually wants, computed here so the UI does
  // not have to guess and so two screens cannot disagree.
  const by = (s: Status) => leads.filter((l) => l.status === s).length;
  const won = leads.filter((l) => l.status === "won");
  const open = leads.filter((l) => l.status !== "won" && l.status !== "lost");
  const now = Date.now();
  const overdue = open.filter((l) => l.next_action_at && new Date(l.next_action_at).getTime() < now);

  return NextResponse.json({
    leads,
    stats: {
      total: leads.length,
      new: by("new"),
      contacted: by("contacted"),
      replied: by("replied"),
      won: won.length,
      lost: by("lost"),
      overdue: overdue.length,
      // Only count value on won leads: a pipeline total of hopes is a lie.
      won_value_cents: won.reduce((s, l) => s + (l.value_cents ?? 0), 0),
      currency: won[0]?.currency ?? leads[0]?.currency ?? "usd",
    },
  });
}

export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Sign in first" }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const op = String(body.op ?? "add");

  // ---- add ----
  if (op === "add") {
    const name = String(body.name ?? "").trim();
    if (!name) {
      return NextResponse.json({ error: "I need at least a name — even just 'the woman at the flower shop'." }, { status: 400 });
    }

    const email = String(body.email ?? "").trim().toLowerCase() || null;
    if (email && !/.+@.+/.test(email)) {
      return NextResponse.json({ error: `"${email}" does not look like an email address.` }, { status: 400 });
    }

    const { data, error } = await supabase.from("leads").insert({
      user_id: user.id,
      name: name.slice(0, 160),
      email,
      phone: String(body.phone ?? "").slice(0, 60) || null,
      company: String(body.company ?? "").slice(0, 160) || null,
      source: String(body.source ?? "manual").slice(0, 80),
      notes: String(body.notes ?? "").slice(0, 2000) || null,
      status: "new",
      next_action: String(body.next_action ?? "Send the first message").slice(0, 240),
      ...(await valueFields(supabase, user.id, body.value)),
    }).select().single();

    if (error) {
      if (error.code === "23505") {
        return NextResponse.json({ error: "You already have that person on the list." }, { status: 409 });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    await supabase.from("activity").insert({
      user_id: user.id, message: `Added ${name} to the leads list`,
    });

    return NextResponse.json({ ok: true, lead: data });
  }

  // ---- update status / next action ----
  if (op === "update") {
    const id = String(body.id ?? "");
    if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (body.status !== undefined) {
      if (!STATUSES.includes(String(body.status) as Status)) {
        return NextResponse.json({ error: "Unknown status" }, { status: 400 });
      }
      patch.status = body.status;
      // Marking contacted/replied is what "last contact" means; keep it honest
      // by only setting it when the status actually implies contact.
      if (["contacted", "replied"].includes(String(body.status))) {
        patch.last_contact_at = new Date().toISOString();
      }
    }
    if (body.next_action !== undefined) patch.next_action = String(body.next_action).slice(0, 240) || null;
    if (body.next_action_at !== undefined) patch.next_action_at = body.next_action_at || null;
    if (body.notes !== undefined) patch.notes = String(body.notes).slice(0, 2000) || null;
    if (body.value !== undefined) Object.assign(patch, await valueFields(supabase, user.id, body.value));

    const { data, error } = await supabase.from("leads").update(patch).eq("id", id).eq("user_id", user.id).select().single();
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, lead: data });
  }

  // ---- delete ----
  if (op === "delete") {
    const id = String(body.id ?? "");
    if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });
    await supabase.from("leads").delete().eq("id", id).eq("user_id", user.id);
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: "Unknown op" }, { status: 400 });
}
