// The jobs, not the documents.
//
// The old leads.find produced a plan about where leads might be. This suite
// asserts the opposite: when the owner names a prospect in chat, a row exists
// afterwards, and the document about leads opens with that row.

const { chromium } = require('playwright');
const B = 'http://127.0.0.1:3421';
const R = [];
const ok = (n, c, d = '') => R.push([c ? 'PASS' : 'FAIL', n, d]);

(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('PAGEERROR ' + String(e).slice(0, 140)));

  const email = `jobs.${Date.now()}@example.com`;
  await p.goto(B + '/sign-up', { waitUntil: 'networkidle' });
  await p.fill('input[type="email"]', email);
  await p.fill('input[type="password"]', 'FoundlyQA!2345');
  await p.click('button:has-text("Sign up")');
  await p.waitForTimeout(8000);
  ok('signed up', p.url().includes('/workspace'));

  await p.waitForFunction(() => document.querySelector('textarea[aria-label="What are you building?"]') || document.querySelector('.a-composer textarea'), null, { timeout: 30000 });
  if (await p.$('textarea[aria-label="What are you building?"]')) {
    await p.fill('textarea[aria-label="What are you building?"]', 'a candle studio in Nairobi selling gift sets');
    await p.click('button:has-text("Start")');
    await p.waitForFunction(() => document.querySelectorAll('.a-bubble').length >= 2, null, { timeout: 120000 });
    await p.waitForTimeout(3000);
  }

  /** One chat turn, returned as the transcript text produced by it. */
  async function turn(text, timeout = 180000) {
    await p.waitForFunction(() => {
      const bt = document.querySelector('button[aria-label="Send"]');
      return !document.querySelector('.a-work') && bt && !bt.disabled;
    }, null, { timeout: 90000 }).catch(() => {});
    const before = (await p.$$('.a-bubble')).length;
    await p.fill('textarea[aria-label="Message Milo"]', text);
    await p.click('button[aria-label="Send"]');
    await p.waitForFunction((n) => document.querySelectorAll('.a-bubble').length >= n + 2, before, { timeout });
    await p.waitForFunction(() => !document.querySelector('.a-work'), null, { timeout: 60000 }).catch(() => {});
    await p.waitForTimeout(2500);
    const all = await p.$$eval('.a-bubble', els => els.map(e => e.innerText));
    return all.slice(before).join('\n');
  }

  const leads = async () => p.evaluate(async () => (await fetch('/api/leads')).json());

  // ---- naming a prospect must create a row ----
  const t1 = await turn('Add Sarah from Petals on Ngong Road to my leads — she asked about 40 gift boxes for December, around KSh 24000. The next thing to do is send her the bulk price list.');
  const l1 = await leads();
  ok('naming a prospect creates a lead row', (l1.leads ?? []).length >= 1, JSON.stringify(l1.leads?.map(x => x.name)));
  const sarah = (l1.leads ?? []).find(l => /sarah|petals/i.test(`${l.name} ${l.company ?? ''}`));
  ok('the lead carries her name', Boolean(sarah), JSON.stringify(l1.leads?.map(x => x.name)));
  ok('the lead carries a next action', Boolean(sarah?.next_action) && /price list|bulk|send/i.test(sarah?.next_action ?? ''), sarah?.next_action);
  ok('Milo did not answer with a strategy document instead', !/build the list by hand|qualifying signals/i.test(t1), t1.slice(0, 160));

  // ---- asking about pipeline must read the real rows ----
  const t2 = await turn('Who is on my leads list and what should I do next?');
  ok('pipeline answer names the real lead', /sarah|petals/i.test(t2), t2.slice(0, 200));

  // ---- the leads document opens with the real pipeline ----
  const doc = await p.evaluate(async () => {
    const r = await fetch('/api/tasks/run', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'leads.find', inputs: { idea: 'handmade candles in Nairobi', icp: 'boutique gift shops with 1-3 locations' } }),
    });
    return { status: r.status, body: await r.json() };
  });
  ok('leads.find ran', doc.status === 200, JSON.stringify(doc.body).slice(0, 160));

  // executeTask returns the artifact inline, which is exactly what the
  // Documents screen will render.
  const blocks = doc.body?.artifact?.blocks ?? [];
  ok('leads document has blocks', blocks.length > 0, String(blocks.length));
  ok('leads document opens with the live list', /On your list right now/i.test(blocks[0]?.heading ?? ''), blocks[0]?.heading);
  ok('leads document names the real lead', /sarah|petals/i.test(blocks[0]?.body ?? ''), (blocks[0]?.body ?? '').slice(0, 200));
  ok('leads document still says how to find more', blocks.length > 1, String(blocks.length));

  // ---- inbox: asked about mail with nothing wired ----
  const t3 = await turn('Has anything come in from customers?');
  // The model's exact words vary; what must not vary is whether it names the
  // missing connection. "No messages" alone is the failure this whole feature
  // exists to prevent.
  ok('inbox answer explains nothing is connected',
    /not connected|not set up|not wired|forward|inbound|email source|Gmail|address/i.test(t3), t3.slice(0, 260));
  ok('inbox answer does not blame the customers',
    !/no (?:one has|customers? have) (?:written|emailed|messaged)/i.test(t3), t3.slice(0, 200));

  ok('no page errors', errs.length === 0, errs.slice(0, 2).join(' | '));

  await b.close();
  let fails = 0;
  for (const [s, n, d] of R) { if (s === 'FAIL') fails++; console.log(`${s}  ${n}${d ? '  :: ' + d : ''}`); }
  console.log(`\n${R.length - fails}/${R.length} passed`);
  process.exit(fails ? 1 : 0);
})();
