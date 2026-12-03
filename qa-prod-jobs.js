// The leads + inbox jobs, against production. Same ideas as the local suite but
// no admin access, so it uses only what a real user has.
const { chromium } = require('playwright');
const B = 'https://foundly-three.vercel.app';
const R = [];
const ok = (n, c, d = '') => R.push([c ? 'PASS' : 'FAIL', n, d]);

(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push(String(e).slice(0, 120)));

  await p.goto(B + '/sign-up', { waitUntil: 'domcontentloaded' });
  await p.fill('input[type="email"]', `prod.jobs.${Date.now()}@example.com`);
  await p.fill('input[type="password"]', 'FoundlyQA!2345');
  await p.click('button:has-text("Sign up")');
  await p.waitForTimeout(9000);
  ok('PROD signed in', p.url().includes('/workspace'), p.url().slice(0, 60));

  const add = await p.evaluate(async () => {
    const r = await fetch('/api/leads', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'add', name: 'Sarah Kimani', company: 'Petals on Ngong', next_action: 'Send the bulk price list', value: 'KSh 24000' }) });
    return { s: r.status, j: await r.json() };
  });
  ok('PROD lead saved', add.s === 200 && add.j.lead?.name === 'Sarah Kimani', String(add.s));
  ok('PROD currency kept', add.j.lead?.currency === 'kes', String(add.j.lead?.currency));

  await p.goto(B + '/workspace/leads', { waitUntil: 'networkidle' });
  await p.waitForTimeout(2200);
  const txt = await p.locator('body').textContent();
  ok('PROD leads screen shows the lead', /Sarah Kimani/.test(txt));
  ok('PROD leads screen shows KSh not $', /KSh/.test(txt) && !/\$24,000/.test(txt));
  const sw = await p.evaluate(() => document.documentElement.scrollWidth);
  ok('PROD leads fits 390', sw <= 390, String(sw));

  const small = await p.$$eval('.leads-inbox button, .leads-inbox .chip-tap', els =>
    els.map(e => Math.round(e.getBoundingClientRect().height)).filter(h => h > 0 && h < 44));
  ok('PROD leads tap targets ≥44', small.length === 0, JSON.stringify(small));

  const low = await p.evaluate(() => {
    const lum = c => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    const rgb = s => (s.match(/[\d.]+/g) || []).slice(0, 4).map(Number);
    const rel = c => 0.2126 * lum(c[0]) + 0.7152 * lum(c[1]) + 0.0722 * lum(c[2]);
    const bgOf = el => { let n = el; while (n) { const c = rgb(getComputedStyle(n).backgroundColor); if (c.length >= 3 && (c[3] === undefined || c[3] > 0.2)) return c.slice(0, 3); n = n.parentElement; } return [16, 17, 20]; };
    const bad = [];
    document.querySelectorAll('.leads-inbox *').forEach(el => {
      const t = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join(' ').trim();
      if (t.length < 2) return;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return;
      const fgRaw = rgb(cs.color); const a = fgRaw[3] === undefined ? 1 : fgRaw[3]; const bg = bgOf(el);
      const fg = [0, 1, 2].map(i => fgRaw[i] * a + bg[i] * (1 - a));
      const x = rel(fg), y = rel(bg); const ratio = (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
      if (ratio < 4.5) bad.push({ t: t.slice(0, 22), r: Math.round(ratio * 100) / 100 });
    });
    return bad;
  });
  ok('PROD leads all text ≥4.5:1', low.length === 0, JSON.stringify(low).slice(0, 200));

  await p.goto(B + '/workspace/inbox', { waitUntil: 'networkidle' });
  await p.waitForTimeout(2000);
  const it = await p.locator('body').textContent();
  ok('PROD inbox renders', /What customers sent you/.test(it));
  ok('PROD inbox says how mail gets in', /Where mail arrives/.test(it));
  ok('PROD inbox does not claim customers were silent',
    !/No messages yet/i.test(it) || /not connected|no email source|forward/i.test(it), it.slice(0, 100));
  const isw = await p.evaluate(() => document.documentElement.scrollWidth);
  ok('PROD inbox fits 390', isw <= 390, String(isw));

  const wh = await p.evaluate(async () => {
    const r = await fetch('/api/inbound/email', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ From: 'a@b.com', To: 'nobody@wrong.invalid', Subject: 's', TextBody: 'b' }) });
    return r.status;
  });
  ok('PROD inbound webhook ignores unknown recipient', wh === 202, String(wh));

  ok('PROD no page errors', errs.length === 0, errs.slice(0, 2).join(' | '));
  await b.close();
  let f = 0;
  for (const [s, n, d] of R) { if (s === 'FAIL') f++; console.log(`${s} ${n}${d ? ' :: ' + d : ''}`); }
  console.log(`\n${R.length - f}/${R.length} passed`);
  process.exit(f ? 1 : 0);
})();
