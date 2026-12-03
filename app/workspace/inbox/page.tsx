"use client";
import { useEffect, useState } from "react";
import Surface from "@/components/app/Surface";

type Msg = {
  id: string;
  from_email: string | null;
  from_name: string | null;
  subject: string | null;
  body: string | null;
  snippet: string | null;
  status: "unread" | "read" | "replied" | "archived";
  received_at: string;
  source: string;
  reply_queue_id: string | null;
};

type Settings = {
  address: string | null;
  enabled: boolean;
  forward_ready: boolean;
  domain_set: boolean;
  gmail_connected: boolean;
  gmail_available: boolean;
};

/**
 * The inbox.
 *
 * The one rule this screen is built around: never say "no messages" when the
 * truth is "nothing is wired up". Those look identical in an empty list and
 * mean opposite things — one says your customers have nothing to say, the other
 * says you have not been listening. So the setup panel is part of the page, and
 * it leads when there is nothing else to show.
 *
 * Replying never sends from here without a click, and the reply goes into the
 * same outbound queue as everything else, so the cool-down and the send cap
 * apply exactly as they do everywhere else.
 */
export default function InboxPage() {
  const [messages, setMessages] = useState<Msg[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  async function load() {
    const r = await fetch("/api/inbox").then((r) => r.json()).catch(() => ({ error: "Could not reach the server." }));
    if (r.error) setErr(r.error);
    setMessages(r.messages ?? []);
    setSettings(r.settings ?? null);
    setLoading(false);
  }

  useEffect(() => { load(); }, []);

  const open = messages.find((m) => m.id === openId) ?? null;

  async function post(body: any) {
    setBusy(true);
    setErr(null);
    setNote(null);
    const r = await fetch("/api/inbox", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => r.json()).catch(() => ({ error: "Could not reach the server." }));
    setBusy(false);
    if (r.error) { setErr(r.error); return r; }
    if (r.note) setNote(r.note);
    return r;
  }

  async function draft(e: React.FormEvent) {
    e.preventDefault();
    if (!open || !reply.trim()) return;
    const r = await post({ op: "draft_reply", id: open.id, body: reply });
    if (r.ok) {
      setReply("");
      setNote("Draft saved to the outbound queue. Nothing has been sent — approve it there, or it goes out after the cool-down if auto-send is on.");
      load();
    }
  }

  async function sync() {
    const r = await post({ op: "sync" });
    if (r.ok) {
      setNote(r.stored ? `Pulled ${r.stored} new message${r.stored === 1 ? "" : "s"}.` : "No new mail in Gmail.");
      load();
    }
  }

  async function archive(id: string) {
    await post({ op: "status", id, status: "archived" });
    if (openId === id) setOpenId(null);
    load();
  }

  function copyAddress() {
    if (!settings?.address) return;
    navigator.clipboard?.writeText(settings.address).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }).catch(() => setErr("Could not copy — select the address and copy it manually."));
  }

  const wired = Boolean(settings?.forward_ready || settings?.gmail_connected);
  const unread = messages.filter((m) => m.status === "unread").length;

  return (
    <Surface title="Inbox" back="/workspace" wide>
      <div className="leads-inbox" style={{ display: "grid", gap: 10, minWidth: 0 }}>
        <div style={{ minWidth: 0 }}>
          <h1 className="s-h1">What customers sent you</h1>
          <p className="s-lede">
            Read it here, and let Milo draft the answer. Nothing goes out until you say so.
          </p>
        </div>

        {/* ---- where mail gets in ---- */}
        <div className="card">
          <div className="card-head"><span>Where mail arrives</span><span className="go">{wired ? "on" : "not set up"}</span></div>

          {settings?.address ? (
            <div style={{ display: "grid", gap: 8, padding: "12px 16px 15px" }}>
              <p className="muted" style={{ fontSize: 13, margin: 0, lineHeight: 1.6 }}>
                Forward your customer email to this address — it works with any provider, including the one you already use. No password, no extra app.
              </p>
              <div
                className="inp"
                style={{ fontFamily: "ui-monospace, monospace", fontSize: 13.5, display: "flex", alignItems: "center", minHeight: 44, wordBreak: "break-all" }}
              >
                {settings.address}
              </div>
              <div className="row-wrap">
                <button className="btn chip-tap" onClick={copyAddress}>{copied ? "Copied" : "Copy address"}</button>
                {settings.gmail_available ? (
                  settings.gmail_connected ? (
                    <button className="btn btn-ghost chip-tap" disabled={busy} onClick={sync}>Pull new mail</button>
                  ) : (
                    <a className="btn btn-ghost chip-tap" href="/workspace/integrations">Connect Gmail instead</a>
                  )
                ) : null}
              </div>
            </div>
          ) : (
            <p className="muted" style={{ fontSize: 13, margin: 0, lineHeight: 1.6, padding: "12px 16px 15px" }}>
              This deployment has no inbound email domain configured, so there is no forwarding address to give you.
              {settings?.gmail_available
                ? " Gmail can be connected instead — that pulls mail directly."
                : " Gmail is not configured on this deployment either, so nothing can arrive yet. We will not invent an address that silently drops your customers' mail."}
            </p>
          )}

          {settings && !settings.gmail_available && !settings.gmail_connected && (
            <p className="muted" style={{ fontSize: 12, margin: "0 16px 14px" }}>
              {settings.address
                ? "Forwarding costs nothing and needs no Google keys. Gmail reading does."
                : "Neither route needs a password, and neither is set up here yet."}
            </p>
          )}
        </div>

        {err && <div className="card card-pad" style={{ borderColor: "rgba(210,67,67,.3)", color: "var(--bad)", fontSize: 13 }}>{err}</div>}
        {note && <div className="card card-pad" style={{ fontSize: 13, color: "var(--ink-2)", lineHeight: 1.55 }}>{note}</div>}

        {open ? (
          /* ---- reading one ---- */
          <div className="card card-pad" style={{ display: "grid", gap: 10 }}>
            <div className="spread">
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 660, fontSize: 15.5 }}>{open.subject || "(no subject)"}</div>
                <div className="muted" style={{ fontSize: 12.5, marginTop: 2, wordBreak: "break-all" }}>
                  {open.from_name ? `${open.from_name} · ` : ""}{open.from_email ?? "no sender address"}
                </div>
              </div>
              <button className="chip chip-tap" onClick={() => setOpenId(null)}>Back</button>
            </div>

            <div className="msg-body">{open.body || open.snippet || "(this message had no readable body)"}</div>

            <form onSubmit={draft} style={{ display: "grid", gap: 8 }}>
              <textarea
                className="inp"
                rows={5}
                placeholder="Write the reply — or ask Milo to draft it for you in the chat."
                value={reply}
                onChange={(e) => setReply(e.target.value)}
              />
              <div className="row-wrap">
                <button className="btn chip-tap" disabled={busy || !reply.trim()}>{busy ? "Saving…" : "Draft the reply"}</button>
                <button type="button" className="btn btn-ghost chip-tap" disabled={busy} onClick={() => archive(open.id)}>Archive</button>
              </div>
              <p className="muted" style={{ fontSize: 12, margin: 0, lineHeight: 1.55 }}>
                Drafting does not send. The reply goes to the outbound queue, where you approve it — or it goes out after the cool-down if auto-send is on. Either way there is a window to stop it.
              </p>
            </form>
          </div>
        ) : loading ? (
          <p className="muted" style={{ fontSize: 13 }}>Loading…</p>
        ) : messages.length === 0 ? (
          <div className="card">
            <div className="card-head"><span>{wired ? "No messages yet" : "Nothing can arrive yet"}</span></div>
            <p className="muted" style={{ fontSize: 13, margin: 0, lineHeight: 1.6, padding: "12px 16px 15px" }}>
              {wired
                ? "The inbox is wired up and empty. The moment a customer writes to your forwarding address, it appears here."
                : // No address to point at, so do not tell them to use one. The
                  // panel above already explains what is missing; repeating it
                  // in different words just makes the page feel broken.
                  "This list is empty because nothing is connected — not because nobody wrote to you."}
            </p>
          </div>
        ) : (
          <div style={{ display: "grid", gap: 8 }}>
            {unread > 0 && (
              <div className="muted" style={{ fontSize: 12.5, fontWeight: 620 }}>{unread} unread</div>
            )}
            {messages.map((m) => (
              <button
                key={m.id}
                onClick={() => { setOpenId(m.id); setReply(""); setNote(null); if (m.status === "unread") post({ op: "status", id: m.id, status: "read" }).then(load); }}
                className={`card card-pad chip-tap${m.status === "unread" ? " msg-unread" : ""}`}
                style={{ textAlign: "left", display: "grid", gap: 4, minHeight: 64, width: "100%" }}
              >
                <div className="spread">
                  <span style={{ fontWeight: m.status === "unread" ? 660 : 560, fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {m.from_name || m.from_email || "Unknown sender"}
                  </span>
                  <span className="muted" style={{ fontSize: 11.5, flexShrink: 0 }}>
                    {m.status === "replied" ? "replied" : new Date(m.received_at).toLocaleDateString()}
                  </span>
                </div>
                <div style={{ fontSize: 13, color: "var(--ink-2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {m.subject || "(no subject)"}
                </div>
                <div className="muted" style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {m.snippet}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </Surface>
  );
}
