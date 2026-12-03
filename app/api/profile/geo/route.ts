import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

/**
 * Record which country this account is in.
 *
 * Why: money. "Send her a quote for 24000" has no currency in it, and picking
 * USD by default turned that into $24,000 — off by ~130x for a Nairobi
 * business, and a false statement about money on a screen the owner trusts.
 *
 * The country comes from the hosting platform's IP header, which is the only
 * signal available at sign-up that the browser cannot lie about (a timezone is
 * a guess; a request's edge region is observed). It is used for one thing — the
 * default currency for bare numbers — and is never shown as a location.
 *
 * Only writes when the value is currently empty, so a user who moves (or who
 * sets their own currency later) is not silently rewritten on every visit.
 */
export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Sign in first" }, { status: 401 });

  const headerCountry = (
    req.headers.get("x-vercel-ip-country") ??
    req.headers.get("cf-ipcountry") ??
    ""
  ).trim().toUpperCase();

  if (!/^[A-Z]{2}$/.test(headerCountry)) {
    // No usable header (local development, or a proxy that strips it). Say so
    // rather than writing a guess.
    return NextResponse.json({ ok: false, country: null, note: "No country header on this request." });
  }

  const { data: profile } = await supabase
    .from("profiles").select("country").eq("id", user.id).maybeSingle();

  if ((profile as any)?.country) {
    return NextResponse.json({ ok: true, country: (profile as any).country, unchanged: true });
  }

  const { error } = await supabase.from("profiles").update({ country: headerCountry }).eq("id", user.id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ ok: true, country: headerCountry });
}
