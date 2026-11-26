"use client";
import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import Surface from "@/components/app/Surface";

type Task = { id: string; title: string; kind: string; status: string; created_at: string; result: any };

export default function DocsPage() {
  const [docs, setDocs] = useState<Task[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    const supabase = createClient();
    supabase.from("tasks").select("id,title,kind,status,created_at,result")
      .in("status", ["done", "needs_approval"]).order("created_at", { ascending: false }).limit(60)
      .then(({ data }) => setDocs((data as Task[]) ?? []));
  }, []);

  const open = docs.find((d) => d.id === openId);

  function download() {
    if (!open) return;
    const blob = new Blob([open.result?.markdown || ""], { type: "text/markdown" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(open.result?.title || "foundly-doc").replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.md`;
    a.click();
  }

  return (
    <Surface title="Documents" back="/workspace" wide>
      <div style={{ minWidth: 0 }}>
        <h1 className="s-h1">Everything Milo has produced</h1>
        <p className="s-lede">Plans, briefs, decks, outreach and posts — stored, readable, exportable.</p>
      </div>

      <div className="split">
        <div className="card">
          <div className="card-head"><span>Library</span><span className="go">{docs.length}</span></div>
          {docs.length === 0 ? (
            <p className="small muted card-pad" style={{ margin: 0 }}>Nothing yet. Run something in Home, Build or Run.</p>
          ) : (
            <div className="rows" style={{ maxHeight: 460, overflowY: "auto" }}>
              {docs.map((d) => (
                <button key={d.id} onClick={() => setOpenId(d.id)} className="row-item" style={{
                  width: "100%", border: 0, borderTop: "1px solid var(--s-line)", background: openId === d.id ? "rgba(255,255,255,.06)" : "transparent",
                  cursor: "pointer", font: "inherit", textAlign: "left",
                }}>
                  <div>
                    <strong style={{ fontSize: 13 }}>{d.result?.title || d.title}</strong>
                    <div className="meta">
                      {d.kind} · {new Date(d.created_at).toLocaleDateString()}
                      {d.result?.meta?.engine && (
                        <> · {d.result.meta.live ? "written by the model" : "built-in draft"}</>
                      )}
                    </div>
                  </div>
                  <span className={d.status === "done" ? "badge badge-done" : "badge badge-wait"}>
                    {d.status === "done" ? "Ready" : "Draft"}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className={`card docs-pane${open ? "" : " docs-pane-empty"}`}>
          <div className="card-head">
            <span>{open ? "Preview" : "Nothing selected"}</span>
            {open && (
              <div className="row" style={{ gap: 6 }}>
                <button className="btn btn-sm btn-ghost" onClick={() => navigator.clipboard?.writeText(open.result?.markdown || "")}>Copy</button>
                <button className="btn btn-sm" onClick={download}>Download .md</button>
              </div>
            )}
          </div>
          {/* On a phone there is no "left" — the list is the page and the
              reader replaces it. The empty placeholder only makes sense in the
              two-column layout, so it is desktop-only. */}
          <div className={`card-pad docs-reader${!open && docs.length ? " docs-reader-empty" : ""}`} style={{ minHeight: 260 }}>
            {!open ? (
              <p className="small muted docs-pick" style={{ margin: 0 }}>
                {docs.length ? "Pick a document to read it here." : "Your first document will appear here."}
              </p>
            ) : (
              <>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 2 }}>
                  <h2 style={{ fontSize: 18, margin: 0 }}>{open.result?.title}</h2>
                  {/* Honesty: say which engine actually wrote this. A template
                      fallback must never be presented as model output. */}
                  {open.result?.meta?.engine && (
                    <span className={`a-tag ${open.result.meta.live ? "engine-model" : "engine-template"}`}>
                      {open.result.meta.live ? "model" : "built-in"}
                    </span>
                  )}
                </div>
                <p className="small muted" style={{ margin: "0 0 12px" }}>{open.result?.summary}</p>
                <div className="prose">
                  {(open.result?.blocks ?? []).map((b: any, i: number) => (
                    <div key={i}><h4>{b.heading}</h4><p>{b.body}</p></div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="card card-pad" style={{ marginTop: 14 }}>
        <h3 style={{ marginBottom: 4 }}>How the agent team works</h3>
        <p className="small muted" style={{ margin: "0 0 6px" }}>
          Four agents — Strategist, Builder, Reviewer, Publisher — run in sequence. Every build passes through the
          ECC-style harness before you can publish it.
        </p>
        <div className="grid-2" style={{ gap: 10 }}>
          <div>
            <div className="meta">Guardrails (every build)</div>
            <ul className="small muted" style={{ margin: "2px 0 0", paddingLeft: 16 }}>
              <li>No credentials or keys in generated output (blocking)</li>
              <li>No guarantees, medical or financial claims, invented awards</li>
              <li>Real contact route, self-contained page, lang + charset</li>
            </ul>
          </div>
          <div>
            <div className="meta">Engines</div>
            <ul className="small muted" style={{ margin: "2px 0 0", paddingLeft: 16 }}>
              <li><strong>Fast</strong> — built-in deterministic team, instant</li>
              <li><strong>Live</strong> — NVIDIA model writes the copy (1–3 min), page assembled locally</li>
              <li>If the model is unavailable the built-in team takes over and the UI says so</li>
            </ul>
          </div>
        </div>
      </div>
    </Surface>
  );
}
