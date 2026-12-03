// Leads + inbox: the pipeline has to be real rows, and the inbox has to tell the
// truth about whether it is even connected.
//
// Port 3421, real Supabase, real sign-up. What this checks that a unit test
// cannot: that the four-way loop (API → database → RLS → UI) actually closes,
// and that the reply path never claims a send that did not happen.

const { chromium } = require('playwright');
const B = 'http://127.0.0.1:3421';
const R = [];
const ok = (n, c, d = '') => R.push([c ? 'PASS' : 'FAIL', n, d]);

// Plain REST instead of the SDK: Node 20 has no native WebSocket, and the
// realtime client throws on construction. We only need two HTTP calls.
function svc(url, key) {
  const H = { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', Prefer: 'return=representation' };
  return {
    async select(table, query) {
      const r = await fetch(`${url}/rest/v1/${table}?${query}`, { headers: H });
      return r.json();
    },
    async insert(table, row) {
      const r = await fetch(`${url}/rest/v1/${table}`, { method: 'POST', headers: H, body: JSON.stringify(row) });
      return { ok: r.ok, status: r.status, data: await r.json().catch(() => null) };
    },
  };
}

(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('PAGEERROR ' + String(e).slice(0, 130)));
  p.on('console', m => {
    if (m.type() !== 'error') return;
    // Requests we deliberately made fail: the removed Selling page (404), the
    // duplicate lead (409) and the invalid email (400). Anything else is real.
    if (/Failed to load resource/.test(m.text())) return;
    errs.push('CONSOLE ' + m.text().slice(0, 130));
  });

  const email = `qa.leads.${Date.now()}@example.com`;
  await p.goto(B + '/sign-up', { waitUntil: 'networkidle' });
  await p.fill('input[type="email"]', email);
  await p.fill('input[type="password"]', 'FoundlyQA!2345');
  await p.click('button:has-text("Sign up")');
  await p.waitForTimeout(8000);
  ok('signed in', p.url().includes('/workspace'));

  // ---- Selling is gone ----
  await p.goto(B + '/workspace/selling', { waitUntil: 'domcontentloaded' });
  const sellingBody = await p.innerText('body').catch(() => '');
  ok('selling page removed (404)', /404|not found/i.test(sellingBody) && !/Stripe/i.test(sellingBody), sellingBody.slice(0, 60));

  // ---- leads API ----
  const add = await p.evaluate(async () => {
    const r = await fetch('/api/leads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'add', name: 'Sarah Kimani', company: 'Petals on Ngong', email: 'sarah@petals.example', next_action: 'Send the bulk price list', value: 'KSh 24000', notes: 'Asked about 40 gift boxes for December.' }) });
    return { status: r.status, body: await r.json() };
  });
  ok('add lead persists', add.status === 200 && add.body.lead?.name === 'Sarah Kimani', JSON.stringify(add.body).slice(0, 140));
  ok('value parsed from "KSh 24000"', add.body.lead?.value_cents === 2400000, String(add.body.lead?.value_cents));
  ok('next action set', add.body.lead?.next_action === 'Send the bulk price list');

  const dup = await p.evaluate(async () => {
    const r = await fetch('/api/leads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'add', name: 'Sarah again', email: 'SARAH@petals.example' }) });
    return { status: r.status, body: await r.json() };
  });
  ok('duplicate email refused (409)', dup.status === 409, dup.body?.error);

  const bad = await p.evaluate(async () => {
    const r = await fetch('/api/leads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'add', name: 'No email person', email: 'not-an-email' }) });
    return { status: r.status, body: await r.json() };
  });
  ok('invalid email refused', bad.status === 400, bad.body?.error);

  const list = await p.evaluate(async () => (await fetch('/api/leads')).json());
  ok('list returns the row', list.leads?.length === 1 && list.leads[0].name === 'Sarah Kimani', String(list.leads?.length));
  ok('stats count open', list.stats?.total === 1);

  // ---- the Leads screen renders it, while it is still open ----
  await p.goto(B + '/workspace/leads', { waitUntil: 'networkidle' });
  await p.waitForTimeout(1800);
  const leadsText = await p.innerText('body');
  ok('leads screen shows the name', /Sarah Kimani/.test(leadsText), leadsText.slice(0, 100));
  ok('leads screen shows the next action', /Send the bulk price list/.test(leadsText));

  // tap targets: every interactive chip/button at least 44px tall
  const small = await p.$$eval('.leads-inbox button, .leads-inbox .chip-tap', els =>
    els.map(e => ({ h: Math.round(e.getBoundingClientRect().height), t: (e.textContent || '').trim().slice(0, 20) }))
       .filter(x => x.h > 0 && x.h < 44));
  ok('tap targets ≥ 44px', small.length === 0, JSON.stringify(small).slice(0, 160));

  // no horizontal scroll at 390px
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  ok('no horizontal overflow at 390px', overflow <= 1, `${overflow}px`);

  const moved = await p.evaluate(async (id) => {
    const r = await fetch('/api/leads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'update', id, status: 'won' }) });
    return await r.json();
  }, add.body.lead.id);
  ok('status moves to won', moved.lead?.status === 'won', moved.lead?.status);

  const after = await p.evaluate(async () => (await fetch('/api/leads')).json());
  ok('won value counted', after.stats?.won_value_cents === 2400000, String(after.stats?.won_value_cents));

  // ---- inbox: honest when nothing is wired ----
  const inbox = await p.evaluate(async () => (await fetch('/api/inbox')).json());
  ok('inbox API answers', Array.isArray(inbox.messages), JSON.stringify(inbox).slice(0, 100));

  await p.goto(B + '/workspace/inbox', { waitUntil: 'networkidle' });
  await p.waitForTimeout(1200);
  const inboxText = await p.innerText('body');
  const wired = inbox.settings?.forward_ready || inbox.settings?.gmail_connected;
  ok('inbox states its wiring status', /Where mail arrives/.test(inboxText));
  if (!wired) {
    ok('unwired inbox does NOT say "no messages"', !/No messages yet/i.test(inboxText), inboxText.slice(0, 120));
    ok('unwired inbox explains what is missing', /no inbound email domain|not configured|no forwarding address/i.test(inboxText));
  } else {
    ok('wired inbox shows an address', /@/.test(inbox.settings?.address ?? ''), inbox.settings?.address);
  }

  // ---- inbound webhook: refuses what it cannot route ----
  const wh = await p.evaluate(async () => {
    const r = await fetch('/api/inbound/email', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ From: 'customer@example.com', To: 'nobody@wrong-domain.invalid', Subject: 'hi', TextBody: 'hello' }) });
    return { status: r.status, body: await r.json() };
  });
  ok('webhook ignores unknown recipient (202)', wh.status === 202, JSON.stringify(wh.body).slice(0, 100));

  const whEmpty = await p.evaluate(async () => {
    const r = await fetch('/api/inbound/email', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
    return { status: r.status, body: await r.json() };
  });
  ok('webhook rejects a payload with no recipient (400)', whEmpty.status === 400, JSON.stringify(whEmpty.body).slice(0, 80));

  // ---- inbox RLS: another account cannot read these rows ----
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (url && key) {
    const sb = svc(url, key);
    const profiles = await sb.select('profiles', `select=id&email=eq.${encodeURIComponent(email)}`);
    const me = profiles?.[0]?.id;
    ok('found the signed-up profile', Boolean(me), String(me));

    // Plant a message as if it had arrived by forward.
    const ins = await sb.insert('inbox_messages', {
      user_id: me, source: 'forward', external_id: 'qa-' + Date.now(),
      from_email: 'customer@example.com', from_name: 'A Customer',
      subject: 'Do you deliver to Kilimani?', body: 'Hi — do you deliver to Kilimani on Saturdays?', snippet: 'Hi — do you deliver to Kilimani?',
    });
    ok('admin can plant a message', ins.ok, JSON.stringify(ins.data).slice(0, 120));

    const seen = await p.evaluate(async () => (await fetch('/api/inbox')).json());
    ok('planted message reaches the user inbox', seen.messages?.some(m => /Kilimani/.test(m.subject ?? '')), String(seen.messages?.length));

    // A reply with no mailbox behind it must fail, and say why — not pretend.
    const draftRes = await p.evaluate(async (id) => {
      const r = await fetch('/api/inbox', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'draft_reply', id, body: 'Yes, Saturdays until 2pm.' }) });
      return { status: r.status, body: await r.json() };
    }, seen.messages[0].id);
    ok('draft goes to the queue, not out', draftRes.body?.ok === true && draftRes.body?.sent === undefined, JSON.stringify(draftRes.body).slice(0, 140));
    ok('draft says nothing was sent', /nothing has been sent/i.test(draftRes.body?.note ?? ''), draftRes.body?.note);

    // Approving without Gmail must fail honestly.
    const sendTry = await p.evaluate(async (qid) => {
      const r = await fetch('/api/inbox', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'send', queue_id: qid }) });
      return { status: r.status, body: await r.json() };
    }, draftRes.body.queued);
    ok('send without a mailbox fails loudly', sendTry.status >= 400 && /not connected|no mailbox|couldn't|didn't/i.test(JSON.stringify(sendTry.body)), JSON.stringify(sendTry.body).slice(0, 160));

    const msgAfter = await sb.select('inbox_messages', `select=status&id=eq.${seen.messages[0].id}`);
    ok('a failed send does NOT mark it replied', msgAfter?.[0]?.status !== 'replied', msgAfter?.[0]?.status);

    // RLS: a second user's session sees none of it.
    const ctx2 = await b.newContext({ viewport: { width: 390, height: 844 } });
    const p2 = await ctx2.newPage();
    await p2.goto(B + '/sign-up', { waitUntil: 'networkidle' });
    await p2.fill('input[type="email"]', `qa.other.${Date.now()}@example.com`);
    await p2.fill('input[type="password"]', 'FoundlyQA!2345');
    await p2.click('button:has-text("Sign up")');
    await p2.waitForTimeout(7000);
    const other = await p2.evaluate(async () => (await fetch('/api/inbox')).json());
    ok('other account sees an empty inbox (RLS)', (other.messages ?? []).length === 0, String((other.messages ?? []).length));
    const otherLeads = await p2.evaluate(async () => (await fetch('/api/leads')).json());
    ok('other account sees no leads (RLS)', (otherLeads.leads ?? []).length === 0, String((otherLeads.leads ?? []).length));
    await ctx2.close();
  }

  ok('no page errors', errs.length === 0, errs.slice(0, 3).join(' | '));

  await b.close();
  let fails = 0;
  for (const [s, n, d] of R) { if (s === 'FAIL') fails++; console.log(`${s}  ${n}${d ? '  :: ' + d : ''}`); }
  console.log(`\n${R.length - fails}/${R.length} passed`);
  process.exit(fails ? 1 : 0);
})();
