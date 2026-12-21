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
const TABS = ['DASHBOARD', 'LOGS'];
let tab = 'DASHBOARD';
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
  const live = await api('/lab/api/runs').catch(() => []);
  live.forEach((r) => { runs.set(r.id, r); if (!['revealed', 'error', 'invalid', 'cancelled'].includes(r.state)) watch(r.id); });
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
  const rev = r.revealed;
  const bug = rev && bugs.find((b) => b.id === rev.draw);
  const live = ['queued', 'picked', 'waking', 'arming', 'armed', 'testing'].includes(r.state);
  // Blind runs keep the bug hidden until REVEAL. Every other mode shows it from the start.
  const what = r.mode === 'blind' && r.state !== 'revealed' ? '<span class="tag">BUG HIDDEN · SEALED</span>' : rev ? `<span class="tag">${rev.draw === 'NONE' ? 'NO BUG' : esc(rev.draw)}</span> <span>${rev.draw === 'NONE' ? 'Healthy product, nothing planted.' : esc(bug?.title ?? '')}</span>` : '';
  return `<div class="card" data-run="${r.id}">
    <div class="row"><span class="tag">${esc(r.mode.toUpperCase())}</span><span class="tag ${r.state === 'error' || r.state === 'invalid' ? 'fail' : live ? 'warn' : ''}">${STATE[r.state] ?? r.state}</span>${r.workflowUrl ? `<a href="${esc(r.workflowUrl)}" target="_blank" rel="noopener">GITHUB RUN</a>` : ''}${live ? `<button class="sec" data-cancel="${r.id}">CANCEL</button>` : ''}</div>
    <p>${what}</p>
    ${r.error ? `<p class="fail">${esc(r.error)}</p>` : ''}
    ${r.verdict ? `<p class="big ${r.verdict === 'HEALTHY' ? 'pass' : r.verdict === 'FAILURES' ? 'fail' : 'error'}">${esc(r.verdict)}</p>${failing.map((x) => `<p class="fail">${esc(x.id)} — ${esc(x.detail || x.title)}</p>`).join('')}` : ''}
    ${r.reportSha ? `<p class="mono dim">REPORT FROZEN ✓ · <a href="/r/${esc(r.id)}" target="_blank" rel="noopener">OPEN REPORT</a></p>` : ''}
    ${r.state === 'frozen' && r.mode === 'blind' ? `<button class="primary" data-reveal="${r.id}">REVEAL</button>` : ''}
    ${rev && r.mode === 'blind' ? `<div id="rev-${r.id}"></div>` : ''}
    ${rows ? `<table><tr><th>ID</th><th>Scenario</th><th>Result</th><th>Detail</th></tr>${rows}</table>` : ''}
  </div>`;
}

async function showReveal(r) {
  const box = $(`#rev-${r.id}`);
  if (!box || !r.revealed) return;
  const { draw, salt } = r.revealed;
  const match = (await sha(`${draw}:${salt}`)) === r.commit;
  const bug = bugs.find((b) => b.id === draw);
  box.innerHTML = `<p class="big">${draw === 'NONE' ? 'NO BUG — HEALTHY PRODUCT' : esc(draw + ' — ' + (bug?.title ?? ''))}</p><p class="mono">SEAL ${match ? '<span class="pass">VERIFIED ✓</span>' : '<span class="fail">MISMATCH ✗</span>'} · ${esc(r.score ?? '')}</p>`;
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
  if (tab === 'LOGS') {
    app.innerHTML = '<div class="card"><p class="mono dim">LOADING…</p></div>';
    const h = await api('/lab/api/history').catch((e) => ({ error: e.message }));
    if (h.error) { app.innerHTML = `<div class="card fail">${esc(h.error)}</div>`; return; }
    app.innerHTML = `<p class="mono dim">ACTIONS MINUTES THIS MONTH ≈ ${h.minutesThisMonth} / ${h.budget}</p><div class="card"><table><tr><th>When</th><th>Run</th><th>Mode</th><th>Bug</th><th>Verdict</th><th>Score</th><th>Report</th></tr>${h.history.map((x) => `<tr><td>${esc((x.startedAt ?? '').replace('T', ' ').slice(0, 16))}</td><td>${esc(x.runId)}</td><td>${esc(x.mode)}</td><td>${esc(x.draw === 'NONE' ? 'none' : x.draw)}</td><td>${esc(x.verdict)}</td><td>${esc(x.score)}</td><td><a href="/r/${esc(x.runId)}" target="_blank" rel="noopener">OPEN</a></td></tr>`).join('') || '<tr><td colspan="7" class="dim">No runs saved yet.</td></tr>'}</table></div>`;
    return;
  }
  app.innerHTML = `
    <div class="card"><p class="big">TEST LAB</p>
      <p>A blind tester for HollowWatch: the lab secretly arms the live product with a hidden bug (or none), a separate tester runs real browsers against it, and only then reveals what was planted.</p>
      <p class="dim">Each run is sealed with a hash first, so the choice can't change afterwards, then scored as caught, missed or false alarm.</p></div>
    <div class="card"><p class="tag">BLIND</p><div class="row"><label>HOW MANY RUNS <input id="blindN" type="number" min="1" max="20" value="1" style="width:80px"></label><button class="primary" data-act="blind">RUN BLIND</button></div></div>
    <div class="card"><p class="tag">MANUAL <span class="dim">(NOT BLIND)</span></p>
      <table>${bugs.map((b) => `<tr><td class="mono">${b.id}</td><td>${esc(b.title)}</td><td style="white-space:nowrap"><button class="sec" data-step="${b.id}:-1" aria-label="Fewer ${b.id}">−</button> <input id="n-${b.id}" type="number" min="0" max="10" value="0" style="width:56px;text-align:center"> <button class="sec" data-step="${b.id}:1" aria-label="More ${b.id}">+</button></td></tr>`).join('')}</table>
      <div class="row" style="margin-top:12px"><button class="primary" data-act="manual">RUN MANUAL</button></div></div>
    <div class="card"><div class="row"><button class="primary" data-act="baseline">BASELINE ×5</button><span class="dim">Five runs with no bug. All must be HEALTHY.</span></div>
      <div class="row"><button class="primary" data-act="sweep">SWEEP</button><span class="dim">No bug plus B1…B13 once each (14 runs, takes hours).</span></div></div>
    <div id="out"></div>`;
  paint();
}

document.addEventListener('click', async (e) => {
  const t = e.target;
  try {
    if (t.dataset.step) {
      const [id, d] = t.dataset.step.split(':');
      const inp = $(`#n-${id}`);
      inp.value = Math.min(10, Math.max(0, Number(inp.value || 0) + Number(d)));
    }
    if (t.dataset.act === 'blind') await launch({ mode: 'blind', count: Number($('#blindN').value) || 1 });
    if (t.dataset.act === 'baseline') await launch({ mode: 'baseline' });
    if (t.dataset.act === 'sweep') await launch({ mode: 'sweep' });
    if (t.dataset.act === 'manual') {
      const plan = Object.fromEntries(bugs.map((b) => [b.id, Number($(`#n-${b.id}`).value) || 0]).filter(([, n]) => n > 0));
      await launch({ mode: 'manual', plan });
    }
    if (t.dataset.reveal) { await api(`/lab/api/run/${t.dataset.reveal}/reveal`, { method: 'POST' }); const r = await api(`/lab/api/run/${t.dataset.reveal}`); runs.set(r.id, r); paint(); }
    if (t.dataset.cancel) await api(`/lab/api/run/${t.dataset.cancel}/cancel`, { method: 'POST' });
  } catch (x) { alert(x.message); }
});

boot();
