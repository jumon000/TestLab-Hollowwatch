const $ = (s, r = document) => r.querySelector(s);
const app = $('#app');
const api = async (p, o = {}) => {
  const r = await fetch(p, { ...o, headers: { 'content-type': 'application/json' }, body: o.body ? JSON.stringify(o.body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
};
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
const TABS = ['BLIND', 'BASELINE', 'MANUAL', 'SWEEP', 'HISTORY'];
let tab = 'BLIND';
let bugs = [];
const runs = new Map();
const STATE = { queued: 'QUEUED', picked: 'PICKING', waking: 'WAKING PRODUCT (≈1 MIN)', arming: 'ARMING', armed: 'ARMED', testing: 'TESTING', frozen: 'FROZEN', revealed: 'REVEALED', error: 'ERROR', invalid: 'INVALID', cancelled: 'CANCELLED' };

async function boot() {
  const me = await api('/lab/api/me');
  if (!me.ok) return login(me);
  bugs = await api('/lab/api/bugs');
  const nav = $('#tabs');
  nav.hidden = false;
  nav.innerHTML = TABS.map((t) => `<button data-t="${t}" class="${t === tab ? 'on' : ''}">${t}</button>`).join('');
  nav.onclick = (e) => { if (e.target.dataset.t) { tab = e.target.dataset.t; boot(); } };
  const p = await api('/lab/api/product').catch(() => ({}));
  $('#prod').innerHTML = `<span class="dot ${p.awake ? 'pass' : ''}"></span>${p.awake ? 'AWAKE' : 'ASLEEP'}`;
  render();
}

function login(me) {
  $('#tabs').hidden = true;
  app.innerHTML = `<form class="card" id="f" style="max-width:360px;margin:80px auto"><p class="big">HOLLOW WATCH</p><p class="mono dim">LAB</p><label>ACCESS CODE<br><input id="code" type="password" autofocus style="width:100%;margin:8px 0 12px"></label><button class="primary" type="submit">ENTER</button><p id="err" class="fail"></p>${me.configured ? '' : '<p class="fail">LAB_ACCESS_CODE is not set on this service yet.</p>'}</form>`;
  $('#f').onsubmit = async (e) => {
    e.preventDefault();
    try { await api('/lab/api/login', { method: 'POST', body: { code: $('#code').value } }); boot(); } catch (x) { $('#err').textContent = x.message; }
  };
}

function runCard(r) {
  const rows = (r.results ?? []).map((x) => `<tr><td><span class="dot ${x.outcome}"></span>${esc(x.id)}</td><td>${esc(x.title)}</td><td class="${x.outcome}">${esc(x.outcome.toUpperCase())}</td><td>${esc(x.detail)}</td></tr>`).join('');
  const failing = (r.results ?? []).filter((x) => x.outcome === 'fail');
  const rev = r.revealed && (r.mode !== 'blind' || r.state === 'revealed') ? r.revealed : null;
  return `<div class="card" data-run="${r.id}">
    <div class="row"><span class="tag">${esc(r.id)}</span><span class="tag ${r.state === 'error' || r.state === 'invalid' ? 'fail' : ''}">${STATE[r.state] ?? r.state}</span>${r.workflowUrl ? `<a href="${esc(r.workflowUrl)}" target="_blank" rel="noopener">GITHUB RUN</a>` : ''}${['queued', 'picked', 'waking', 'arming', 'armed', 'testing'].includes(r.state) ? `<button class="sec" data-cancel="${r.id}">CANCEL</button>` : ''}</div>
    ${r.commit ? `<p class="mono dim">SEALED sha256</p><p class="big">${esc(r.commit.slice(0, 4))}…${esc(r.commit.slice(-4))}</p><p class="mono dim" style="word-break:break-all">${esc(r.commit)}</p>` : ''}
    ${r.error ? `<p class="fail">${esc(r.error)}</p>` : ''}
    ${r.verdict ? `<p class="big ${r.verdict === 'HEALTHY' ? 'pass' : r.verdict === 'FAILURES' ? 'fail' : 'error'}">${esc(r.verdict)}</p>${failing.map((x) => `<p class="fail">${esc(x.id)} — ${esc(x.detail || x.title)}</p>`).join('')}` : ''}
    ${r.reportSha ? `<p class="mono dim">REPORT sha256 ${esc(r.reportSha.slice(0, 16))}… · <a href="/r/${esc(r.id)}" target="_blank" rel="noopener">REPORT</a></p>` : ''}
    ${r.state === 'frozen' && r.mode === 'blind' ? `<button class="primary" data-reveal="${r.id}">REVEAL</button>` : ''}
    ${rev ? `<div id="rev-${r.id}"></div>` : ''}
    ${rows ? `<table><tr><th>ID</th><th>Scenario</th><th>Result</th><th>Detail</th></tr>${rows}</table>` : ''}
  </div>`;
}

async function showReveal(r) {
  const box = $(`#rev-${r.id}`);
  if (!box || !r.revealed) return;
  const { draw, salt } = r.revealed;
  const match = (await sha(`${draw}:${salt}`)) === r.commit;
  const bug = bugs.find((b) => b.id === draw);
  box.innerHTML = `<p class="big">${draw === 'NONE' ? 'NONE — HEALTHY PRODUCT' : esc(draw + ' — ' + (bug?.title ?? ''))}</p><p class="mono">HASH ${match ? '<span class="pass">MATCH ✓</span>' : '<span class="fail">MISMATCH ✗</span>'} · ${esc(r.score ?? '')}</p>`;
}

function paint() {
  const list = [...runs.values()].sort((a, b) => a.queuedAt - b.queuedAt);
  $('#out').innerHTML = list.map(runCard).join('') || '<p class="dim">No runs yet.</p>';
  list.forEach(showReveal);
}

function watch(id) {
  const es = new EventSource(`/lab/api/run/${id}/events`);
  es.onmessage = (m) => { const r = JSON.parse(m.data); runs.set(id, r); paint(); if (['revealed', 'error', 'invalid', 'cancelled'].includes(r.state) || (r.state === 'frozen' && r.mode === 'blind')) es.close(); };
  es.onerror = () => setTimeout(async () => { const r = await api(`/lab/api/run/${id}`).catch(() => null); if (r) { runs.set(id, r); paint(); } }, 3000);
}

async function launch(body) {
  const { runIds } = await api('/lab/api/run', { method: 'POST', body });
  runIds.forEach(watch);
}

async function render() {
  if (tab === 'HISTORY') {
    app.innerHTML = '<div class="card"><p class="mono dim">LOADING…</p></div>';
    const h = await api('/lab/api/history').catch((e) => ({ error: e.message }));
    if (h.error) { app.innerHTML = `<div class="card fail">${esc(h.error)}</div>`; return; }
    app.innerHTML = `<p class="mono dim">ACTIONS MINUTES THIS MONTH ≈ ${h.minutesThisMonth} / ${h.budget}</p><div class="card"><table><tr><th>Run</th><th>Mode</th><th>Draw</th><th>Verdict</th><th>Score</th><th>Report</th></tr>${h.history.map((x) => `<tr><td>${esc(x.runId)}</td><td>${esc(x.mode)}</td><td>${esc(x.draw)}</td><td>${esc(x.verdict)}</td><td>${esc(x.score)}</td><td><a href="/r/${esc(x.runId)}">OPEN</a></td></tr>`).join('')}</table></div>`;
    return;
  }
  const controls = {
    BLIND: '<button class="primary" data-run="blind:1">RUN BLIND ×1</button> <button class="sec" data-run="blind:5">RUN BLIND ×5</button>',
    BASELINE: '<button class="primary" data-run="baseline:5">RUN ×5 (NO BUG)</button> <span class="dim">Every row must be HEALTHY. False alarms must be 0.</span>',
    MANUAL: `<select id="bug"><option value="NONE">NONE</option>${bugs.map((b) => `<option value="${b.id}">${b.id} — ${esc(b.title)}</option>`).join('')}</select> <button class="primary" data-run="manual:1">RUN (NOT BLIND)</button>`,
    SWEEP: '<button class="primary" data-run="sweep:14">RUN SWEEP (14 RUNS)</button> <span class="dim">NONE + B1…B13 once each. Takes hours of Actions time.</span>',
  }[tab];
  app.innerHTML = `<div class="card"><div class="row">${controls}</div></div><div id="out"></div>`;
  paint();
}

document.addEventListener('click', async (e) => {
  const t = e.target;
  try {
    if (t.dataset.run) { const [mode, n] = t.dataset.run.split(':'); await launch({ mode, count: Number(n), bug: $('#bug')?.value }); }
    if (t.dataset.reveal) { const out = await api(`/lab/api/run/${t.dataset.reveal}/reveal`, { method: 'POST' }); const r = await api(`/lab/api/run/${t.dataset.reveal}`); runs.set(r.id, r); paint(); }
    if (t.dataset.cancel) await api(`/lab/api/run/${t.dataset.cancel}/cancel`, { method: 'POST' });
  } catch (x) { alert(x.message); }
});

boot();
