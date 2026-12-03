"use client";
import { useEffect, useMemo, useState } from "react";
import Surface from "@/components/app/Surface";

type Lead = {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  company: string | null;
  source: string | null;
  notes: string | null;
  status: "new" | "contacted" | "replied" | "won" | "lost";
  next_action: string | null;
  next_action_at: string | null;
  value_cents: number | null;
  currency: string | null;
};

const STAGES: { key: Lead["status"]; label: string }[] = [
  { key: "new", label: "New" },
  { key: "contacted", label: "Contacted" },
  { key: "replied", label: "Replied" },
  { key: "won", label: "Won" },
  { key: "lost", label: "Lost" },
];

const SYMBOLS: Record<string, string> = { kes: "KSh ", usd: "$", eur: "€", gbp: "£", ngn: "₦", zar: "R " };

/** The currency travels with the number — "KSh 24000" must not render as $24,000. */
function money(cents: number | null, currency: string | null) {
  if (!cents) return "";
  const n = (cents / 100).toLocaleString(undefined, { maximumFractionDigits: 0 });
  // No currency known → show the number alone. "$24,000" for a business that
  // quoted KSh 24,000 is a wrong fact, and a wrong fact about money is worse
  // than a missing symbol.
  if (!currency) return n;
  const c = currency.toLowerCase();
  return `${SYMBOLS[c] ?? `${c.toUpperCase()} `}${n}`;
}

/** Where a lead came from, in words. The raw column is for the database. */
function sourceLabel(src: string | null): string | null {
  if (!src) return null;
  const s = src.toLowerCase();
  if (s === "manual") return null;          // "manual" is not information
  if (s === "milo") return "added by Milo";
  if (s === "inbox") return "from your inbox";
  return src;
}

/**
 * Leads — the list Milo works.
 *
 * Phone first: one column of cards, every control at least 44px, stage changes
 * one tap. The stage chips ARE the control, so changing where a prospect stands
 * takes the same gesture as reading where they stand.
 */
export default function LeadsPage() {
  const [leads, setLeads] = useState<Lead[]>([]);
  const [stats, setStats] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<"open" | Lead["status"]>("open");
  const [err, setErr] = useState<string | null>(null);

  // add form
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [notes, setNotes] = useState("");
  const [nextAction, setNextAction] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);

  async function load() {
    const r = await fetch("/api/leads").then((r) => r.json()).catch(() => ({ error: "Could not reach the server." }));
    if (r.error) setErr(r.error);
    setLeads(r.leads ?? []);
    setStats(r.stats ?? null);
    setLoading(false);
  }

  useEffect(() => { load(); }, []);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const r = await fetch("/api/leads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "add", name, email, notes, next_action: nextAction, value }),
    }).then((r) => r.json()).catch(() => ({ error: "Could not reach the server." }));

    setBusy(false);
    if (r.error) { setErr(r.error); return; }
    setName(""); setEmail(""); setNotes(""); setNextAction(""); setValue("");
    setAdding(false);
    load();
  }

  async function move(id: string, status: Lead["status"]) {
    // Optimistic: the row moves under the thumb immediately, then we reconcile.
    setLeads((ls) => ls.map((l) => (l.id === id ? { ...l, status } : l)));
    const r = await fetch("/api/leads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "update", id, status }),
    }).then((r) => r.json()).catch(() => ({ error: "Could not reach the server." }));
    if (r.error) { setErr(r.error); load(); return; }
    load();
  }

  const shown = useMemo(() => {
    const order = (l: Lead) => {
      const due = l.next_action_at ? new Date(l.next_action_at).getTime() : Infinity;
      return Number.isFinite(due) && due < Date.now() ? -1e15 + due : due;
    };
    const base =
      filter === "open"
        ? leads.filter((l) => l.status !== "won" && l.status !== "lost")
        : leads.filter((l) => l.status === filter);
    return [...base].sort((a, b) => order(a) - order(b));
  }, [leads, filter]);

  const overdueCount = leads.filter(
    (l) => l.next_action_at && new Date(l.next_action_at).getTime() < Date.now() && l.status !== "won" && l.status !== "lost"
  ).length;

  return (
    <Surface title="Leads" back="/workspace" wide>
      <div className="leads-inbox" style={{ display: "grid", gap: 10, minWidth: 0 }}>
      <div style={{ minWidth: 0 }}>
        <h1 className="s-h1">Who you might sell to</h1>
        <p className="s-lede">
          Real people, with the next thing to do about each. Milo adds them when you mention them, and chases them on its own schedule.
        </p>
      </div>

      {/* Numbers that mean something: open, overdue, and only won value. */}
      <div className="tiles">
        <div className="card stat">
          <div className="stat-k">Open</div>
          <div className="stat-v">{stats ? (stats.total ?? 0) - (stats.won ?? 0) - (stats.lost ?? 0) : "—"}</div>
        </div>
        <div className="card stat">
          <div className="stat-k">Overdue</div>
          <div className="stat-v" style={{ color: overdueCount ? "var(--bad)" : undefined }}>{overdueCount}</div>
        </div>
        <div className="card stat">
          <div className="stat-k">Won</div>
          <div className="stat-v">{stats?.won ?? "—"}{stats?.won_value_cents ? <span style={{ fontSize: 12, color: "var(--ink-3)", marginLeft: 6 }}>{money(stats.won_value_cents, stats.currency)}</span> : null}</div>
        </div>
      </div>

      {err && <div className="card card-pad" style={{ borderColor: "rgba(210,67,67,.3)", color: "var(--bad)", fontSize: 13 }}>{err}</div>}

      <div className="row-wrap">
        {(["open", ...STAGES.map((s) => s.key)] as const).map((k) => (
          <button
            key={k}
            onClick={() => setFilter(k as any)}
            className={`chip chip-tap${filter === k ? " chip-dark" : ""}`}
          >
            {k === "open" ? "Open" : STAGES.find((s) => s.key === k)?.label}
          </button>
        ))}
      </div>

      {!adding ? (
        <button className="btn chip-tap" style={{ width: "100%" }} onClick={() => setAdding(true)}>
          Add someone
        </button>
      ) : (
        <form className="card card-pad" onSubmit={add} style={{ display: "grid", gap: 8 }}>
          <input className="inp" placeholder="Name — or just 'the shop on Ngong Road'" value={name} onChange={(e) => setName(e.target.value)} autoFocus required />
          <input className="inp" placeholder="Email (optional)" value={email} onChange={(e) => setEmail(e.target.value)} />
          <input className="inp" placeholder="Next thing to do — e.g. send the price list" value={nextAction} onChange={(e) => setNextAction(e.target.value)} />
          <input className="inp" placeholder="Deal size (optional)" value={value} onChange={(e) => setValue(e.target.value)} />
          <textarea className="inp" placeholder="What they want, what was said" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
          <div className="row-wrap">
            <button className="btn chip-tap" disabled={busy || !name.trim()}>{busy ? "Saving…" : "Save lead"}</button>
            <button type="button" className="btn btn-ghost chip-tap" onClick={() => setAdding(false)}>Cancel</button>
          </div>
        </form>
      )}

      {loading ? (
        <p className="muted" style={{ fontSize: 13 }}>Loading…</p>
      ) : shown.length === 0 ? (
        <div className="card">
          <div className="card-head"><span>{filter === "open" ? "No open leads" : "Nobody here"}</span></div>
          <p className="muted" style={{ fontSize: 13, margin: 0, lineHeight: 1.6, padding: "12px 16px 15px" }}>
            {leads.length === 0
              ? "Tell Milo a name in the chat and it lands here — “add Sarah from the flower shop, she asked about bulk orders.” One real name is worth more than a lead-gen plan."
              : "Nobody at this stage right now."}
          </p>
        </div>
      ) : (
        <div style={{ display: "grid", gap: 8 }}>
          {shown.map((l) => {
            const late = l.next_action_at && new Date(l.next_action_at).getTime() < Date.now();
            return (
              <div key={l.id} className="card card-pad" style={{ display: "grid", gap: 8 }}>
                {/* Stacked, not side by side: at 390px a long name and a
                    right-hand value column fight for the same pixels and both
                    lose. Status and value go on their own line. */}
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 660, fontSize: 15.5, lineHeight: 1.35 }}>{l.name}</div>
                  {l.company && l.company !== l.name && (
                    <div className="muted" style={{ fontSize: 13, marginTop: 1 }}>{l.company}</div>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 12.5, color: "var(--ink-2)" }}>
                  <span className="chip" style={{ padding: "3px 9px", textTransform: "capitalize", fontSize: 11.5, fontWeight: 660 }}>
                    {l.status}
                  </span>
                  {l.value_cents ? <span style={{ fontWeight: 660 }}>{money(l.value_cents, l.currency)}</span> : null}
                  {(() => {
                    const bits = [l.email, l.phone, sourceLabel(l.source)].filter(Boolean);
                    return bits.length ? (
                      <span className="muted" style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                        {bits.join(" · ")}
                      </span>
                    ) : null;
                  })()}
                </div>

                {/* The next action is the whole point of a card, so it is the
                    most legible line on it — not the faintest. */}
                <div style={{ fontSize: 14, color: late ? "var(--bad)" : "var(--ink)", lineHeight: 1.55, fontWeight: late ? 640 : 560 }}>
                  {l.next_action || "No next action yet — this one will go cold."}
                  {late && <span style={{ fontWeight: 700 }}> · overdue</span>}
                </div>

                {l.notes && <div className="muted" style={{ fontSize: 12.5, lineHeight: 1.5, whiteSpace: "pre-wrap" }}>{l.notes}</div>}

                {/* One tap to move a deal. 44px minimum, all stages present. */}
                <div className="row-wrap">
                  {STAGES.filter((s) => s.key !== l.status).map((s) => (
                    <button key={s.key} className="chip chip-tap" onClick={() => move(l.id, s.key)}>
                      {s.label}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
      </div>
    </Surface>
  );
}
