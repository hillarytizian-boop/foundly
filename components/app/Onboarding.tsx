"use client";
import { useEffect, useRef, useState } from "react";
import { GlowCloud } from "@/components/marketing/Mascot";

type Step = "choose" | "idea" | "website" | "surprise" | "opening";

/**
 * First run.
 *
 * The previous version opened on a menu of three options, which is a strange
 * thing to show someone who was just told they have an AI employee: the most
 * powerful input is a sentence, and it was the second thing you could do.
 *
 * So the screen now leads with the box. The three options remain, demoted to
 * what they actually are — shortcuts that prefill the sentence, not the only
 * doors in. The starter prompts exist because a blank input box is the most
 * common place people give up.
 *
 * Everything is one decision per screen; nothing here says "AI" and nothing
 * promises a result Milo cannot deliver.
 */

const STARTERS = [
  "I sell hand-poured candles in Nairobi and want more orders",
  "I'm starting a coffee roastery, help me find customers",
  "I do freelance design and need a site that books work",
];

export default function Onboarding({ onIdea }: { onIdea: (idea: string) => void }) {
  const [step, setStep] = useState<Step>("choose");
  const [idea, setIdea] = useState("");
  const [url, setUrl] = useState("");
  const taRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    // Only autofocus on the sentence screen; autofocusing on first paint opens
    // the keyboard over the screen before the person has read anything.
    if (step === "idea") taRef.current?.focus();
  }, [step]);

  const ready = idea.trim().length > 2;

  function submitIdea() {
    if (!ready) return;
    setStep("opening");
    setTimeout(() => onIdea(idea.trim()), 650);
  }

  if (step === "opening") {
    return (
      <div className="a-screen">
        <div className="a-splash">
          <GlowCloud className="a-cloud" />
          <p className="a-splash-note">Milo is reading that…</p>
        </div>
      </div>
    );
  }

  /* ---------- the main screen: just talk ---------- */
  if (step === "choose") {
    return (
      <div className="a-screen">
        <div className="a-center ob-center">
          <GlowCloud className="a-cloud" />
          <h1 className="a-h1">What are you building?</h1>
          <p className="ob-sub">Tell Milo in a sentence. He&apos;ll do the first piece of work now.</p>

          <form
            className="a-idea-form"
            onSubmit={(e) => { e.preventDefault(); submitIdea(); }}
          >
            <textarea
              ref={taRef}
              className="a-textarea"
              rows={3}
              value={idea}
              onChange={(e) => setIdea(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submitIdea(); }
              }}
              placeholder="e.g. a candle studio in Nairobi that sells gift sets"
              aria-label="What are you building?"
            />
            <button className={`a-continue${ready ? " ready" : ""}`} type="submit" disabled={!ready}>
              Start
            </button>
          </form>

          {/* A blank box is where people quit. Give them a sentence to steal. */}
          <div className="ob-starters">
            {STARTERS.map((s) => (
              <button key={s} className="ob-starter" onClick={() => setIdea(s)} type="button">
                {s}
              </button>
            ))}
          </div>

          <div className="ob-alt">
            <button className="ob-alt-link" onClick={() => setStep("website")} type="button">
              I already have a website
            </button>
            <span className="ob-dot" aria-hidden>·</span>
            <button className="ob-alt-link" onClick={() => setStep("surprise")} type="button">
              Pick something for me
            </button>
          </div>
        </div>
      </div>
    );
  }

  /* ---------- website ---------- */
  if (step === "website") {
    return (
      <div className="a-screen">
        <button className="a-back" onClick={() => setStep("choose")}>
          <svg width="10" height="16" viewBox="0 0 12 20" fill="none" stroke="currentColor"
            strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M10 2 2 10l8 8" />
          </svg>
          Back
        </button>
        <div className="a-center tight">
          <GlowCloud className="a-cloud" />
          <h1 className="a-h1">What&apos;s the address?</h1>
          <form
            className="a-idea-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!url.trim()) return;
              const host = url.trim().replace(/^https?:\/\//, "").replace(/\/$/, "");
              setStep("opening");
              setTimeout(() => onIdea(`I already have a website at ${host}. Help me run the business around it.`), 650);
            }}
          >
            <input
              className="a-textarea"
              style={{ minHeight: 0, height: 58 }}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="yourbusiness.com"
              aria-label="Your website address"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
            />
            <button className={`a-continue${url.trim() ? " ready" : ""}`} type="submit" disabled={!url.trim()}>
              Continue
            </button>
          </form>
          <p className="a-hint">Milo works from what you already have.</p>
        </div>
      </div>
    );
  }

  /* ---------- surprise ---------- */
  return (
    <div className="a-screen">
      <button className="a-back" onClick={() => setStep("choose")}>
        <svg width="10" height="16" viewBox="0 0 12 20" fill="none" stroke="currentColor"
          strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M10 2 2 10l8 8" />
        </svg>
        Back
      </button>
      <div className="a-center tight">
        <GlowCloud className="a-cloud" />
        <h1 className="a-h1">Pick one to start with</h1>
        <div className="a-choices">
          {[
            ["☕", "A coffee roastery", "Single-origin beans, monthly drops"],
            ["👕", "A streetwear label", "Heavyweight hoodies, limited runs"],
            ["🕯️", "A candle studio", "Hand-poured sets for Nairobi homes"],
          ].map(([emoji, name, blurb]) => (
            <button
              key={name}
              className="a-choice"
              onClick={() => {
                setStep("opening");
                setTimeout(() => onIdea(`${name.replace(/^A /, "")} — ${blurb.toLowerCase()}.`), 650);
              }}
            >
              <span className="emoji">{emoji}</span>
              <span className="lbl">
                {name}
                <span className="ob-choice-sub">{blurb}</span>
              </span>
              <Chev />
            </button>
          ))}
        </div>
        <p className="a-hint">You can change everything later.</p>
      </div>
    </div>
  );
}

function Chev() {
  return (
    <svg className="chev" width="9" height="16" viewBox="0 0 10 18" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M2 2l6 7-6 7" />
    </svg>
  );
}
