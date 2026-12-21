import { createHmac, timingSafeEqual } from 'node:crypto';
import express from 'express';
import * as G from './github.mjs';
import * as O from './orchestrator.mjs';

const app = express();
app.use(express.json());
const PORT = process.env.PORT || 10000;
const cookieName = 'hwlab';
const mac = (v) => createHmac('sha256', process.env.LAB_SECRET || 'unset').update(v).digest('hex');
const token = () => mac(`lab-session:${process.env.LAB_ACCESS_CODE ?? ''}`);
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const cookieOk = (req) => {
  const m = /(?:^|; )hwlab=([a-f0-9]+)/.exec(req.headers.cookie ?? '');
  return !!process.env.LAB_ACCESS_CODE && !!m && same(m[1], token());
};
const guard = (req, res, next) => (cookieOk(req) ? next() : res.status(401).json({ error: 'access code required' }));

app.get('/health', (_req, res) => res.json({ ok: true }));
app.post('/lab/api/login', (req, res) => {
  const code = String(req.body?.code ?? '');
  if (!process.env.LAB_ACCESS_CODE) return res.status(503).json({ error: 'LAB_ACCESS_CODE is not set on this service' });
  if (!same(mac(code), mac(process.env.LAB_ACCESS_CODE))) return res.status(401).json({ error: 'Wrong access code.' });
  res.setHeader('set-cookie', `${cookieName}=${token()}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=86400`);
  res.json({ ok: true });
});
app.get('/lab/api/me', (req, res) => res.json({ ok: cookieOk(req), configured: !!process.env.LAB_ACCESS_CODE, github: !!process.env.GH_TOKEN, secret: !!process.env.LAB_SECRET }));

app.get('/lab/api/product', guard, async (_req, res) => {
  const url = (process.env.PRODUCT_URL || 'https://hollowwatch.onrender.com').replace(/\/$/, '');
  const up = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(4000) }).then((r) => r.ok).catch(() => false);
  res.json({ awake: up, url });
});
app.get('/lab/api/bugs', guard, (_req, res) => res.json(O.bugList()));
app.post('/lab/api/run', guard, (req, res) => {
  try {
    res.json({ runIds: O.start(req.body ?? {}) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.get('/lab/api/run/:id', guard, (req, res) => {
  const r = O.runs.get(req.params.id);
  r ? res.json(O.view(r)) : res.status(404).json({ error: 'unknown run' });
});
app.get('/lab/api/run/:id/events', guard, (req, res) => {
  const r = O.runs.get(req.params.id);
  if (!r) return res.status(404).end();
  res.set({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const send = (v) => res.write(`data: ${JSON.stringify(v)}\n\n`);
  send(O.view(r));
  const set = O.listeners.get(r.id) ?? new Set();
  O.listeners.set(r.id, set);
  set.add(send);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => {
    clearInterval(ping);
    set.delete(send);
  });
});
app.post('/lab/api/run/:id/reveal', guard, (req, res) => {
  const out = O.reveal(req.params.id);
  out ? res.json(out) : res.status(409).json({ error: 'not frozen yet' });
});
app.post('/lab/api/run/:id/cancel', guard, (req, res) => res.json({ ok: O.cancel(req.params.id) }));
app.get('/lab/api/runs', guard, (_req, res) => res.json([...O.runs.values()].map(O.view).sort((a, b) => b.queuedAt - a.queuedAt).slice(0, 30)));
app.get('/lab/api/history', guard, async (_req, res) => {
  try {
    const h = await G.history();
    const month = new Date().toISOString().slice(0, 7);
    const minutes = Math.round(h.filter((x) => (x.startedAt ?? '').startsWith(month)).reduce((s, x) => s + (x.durationS ?? 0), 0) / 60);
    res.json({ history: h.reverse(), minutesThisMonth: minutes, budget: 2000 });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
// Public read-only report: the stored report.json, read from the lab-reports branch.
app.get('/r/:runId', async (req, res) => {
  if (!/^[\w-]+$/.test(req.params.runId)) return res.status(400).send('bad id');
  const f = await G.readFile(`lab/reports/${req.params.runId}/report.json`).catch(() => null);
  if (!f) {
    const run = await G.readFile(`lab/reports/${req.params.runId}/run.json`).catch(() => null);
    if (!run) return res.status(404).send('No stored report for this run.');
    const j = JSON.parse(run.text);
    return res.send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Run ${esc(j.runId)}</title><link rel="stylesheet" href="/lab.css"><main class="wrap"><h1>HOLLOW WATCH · RUN ${esc(j.runId)}</h1><p class="mono">${esc(j.state)} · ${esc(j.draw ?? '')}</p><p class="fail">${esc(j.error)}</p>${j.workflowUrl ? `<p><a href="${esc(j.workflowUrl)}">GitHub Actions run</a></p>` : ''}</main>`);
  }
  const report = JSON.parse(f.text);
  const line = (await G.history().catch(() => [])).find((x) => x.runId === req.params.runId);
  const rows = report.results.map((x) => `<tr class="${x.outcome}"><td>${esc(x.id)}</td><td>${esc(x.title)}</td><td>${esc(x.outcome.toUpperCase())}</td><td>${esc(x.detail)}</td></tr>`).join('');
  res.send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Run ${esc(req.params.runId)}</title><link rel="stylesheet" href="/lab.css"><main class="wrap"><h1>HOLLOW WATCH · RUN ${esc(req.params.runId)}</h1><p class="mono">${esc(report.verdict)} · ${report.durationS ?? '?'}s · sha256 ${esc(line?.reportSha ?? '')}${line?.score ? ' · ' + esc(line.score) : ''}</p>${line?.workflowRunUrl ? `<p><a href="${esc(line.workflowRunUrl)}">GitHub Actions run</a></p>` : ''}<table><tr><th>ID</th><th>Scenario</th><th>Result</th><th>Detail</th></tr>${rows}</table></main>`);
});

app.use(express.static(new URL('./public', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')));
app.get('/', (_req, res) => res.redirect('/index.html'));

app.listen(PORT, () => {
  console.log(`[lab] listening on :${PORT}`);
  void O.recover();
});
