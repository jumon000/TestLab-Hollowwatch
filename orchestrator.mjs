// One run = draw, commit, arm product, dispatch tester, wait, freeze, reveal, score, store, disarm.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { open, seal, sha256, sign } from './crypto.mjs';
import * as G from './github.mjs';

const BUGS = JSON.parse(readFileSync(new URL('./bugs.json', import.meta.url), 'utf8'));
const productUrl = () => (process.env.PRODUCT_URL || 'https://hollowwatch.onrender.com').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_RUN_MS = 25 * 60_000;

export const runs = new Map(); // runId -> state (in memory; the permanent record is lab-reports/lab/index.jsonl)
const queue = [];
let busy = false;
export const listeners = new Map(); // runId -> Set<fn>

const emit = (r) => (listeners.get(r.id) ?? new Set()).forEach((fn) => fn(view(r)));
const set = (r, patch) => {
  Object.assign(r, patch);
  emit(r);
};

/** What the browser may see: the draw and salt stay hidden until reveal. */
export function view(r) {
  const { draw, salt, sealed, ...rest } = r;
  const open = r.state === 'revealed' || r.mode !== 'blind' || process.env.HIDE_BLIND_BUG !== '1';
  if (!open) delete rest.score; // a score of CAUGHT or MISSED would give the draw away
  return { ...rest, revealed: open && draw ? { draw, salt } : null };
}

async function product(path, init = {}) {
  const res = await fetch(productUrl() + path, { ...init, signal: AbortSignal.timeout(20_000) });
  return res;
}
const signed = (path, method, body) => {
  const b = body ?? {};
  return product(path, { method, headers: { 'content-type': 'application/json', ...sign(b) }, body: body ? JSON.stringify(body) : undefined });
};

export async function wake(r) {
  const deadline = Date.now() + 150_000;
  set(r, { state: 'waking' });
  while (Date.now() < deadline) {
    const h = await product('/api/health').then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (h?.status === 'ok' && h.simulator === 'connected') return;
    await sleep(4000);
  }
  throw new Error('product did not wake within 150 s');
}
const bootId = async () => (await (await product('/api/lab/boot')).json()).bootId;

/** `since`: delete the incidents and extra drones this run created, and restore the default drones. */
export async function disarm(since) {
  await signed('/api/lab/bug', 'DELETE').catch(() => null);
  await signed('/api/lab/reset', 'POST', since ? { since } : undefined).catch(() => null);
}

function score(r, report) {
  const fails = (report.results ?? []).filter((x) => x.outcome === 'fail').map((x) => x.id);
  const inconclusive = report.verdict === 'INCONCLUSIVE';
  if (inconclusive) return { score: 'INCONCLUSIVE', failing: fails };
  if (r.draw === 'NONE') return { score: fails.length ? 'FALSE ALARM' : 'HEALTHY', failing: fails };
  const catchers = BUGS.find((b) => b.id === r.draw)?.catchers ?? [];
  return { score: catchers.some((c) => fails.includes(c)) ? 'CAUGHT' : 'MISSED', failing: fails };
}

async function execute(r) {
  const salt = randomBytes(16).toString('hex');
  const draw = r.forced ?? ['NONE', ...BUGS.map((b) => b.id)][randomInt(0, BUGS.length + 1)];
  const commit = sha256(`${draw}:${salt}`);
  const sealed = seal({ draw, salt, runId: r.id });
  set(r, { draw, salt, sealed, commit, state: 'picked', startedAt: Date.now(), log: [] });
  const started = Date.now();
  let armed = false;
  try {
    await wake(r);
    const boot0 = await bootId();
    set(r, { state: 'arming' });
    await signed('/api/lab/reset', 'POST');
    // The product opens the sealed draw itself; for NONE it is told to run healthy.
    const res = draw === 'NONE' ? await signed('/api/lab/bug', 'DELETE') : await signed('/api/lab/bug', 'PUT', { sealed });
    if (res.status !== 204) throw new Error(`arming refused (${res.status}); is LAB_SECRET identical on both services?`);
    armed = true;
    set(r, { state: 'armed' });

    const commitSha = await G.headSha();
    // A manual run is not blind, so it may run only the scenarios that can catch its bug (much faster).
    const only = r.mode === 'manual' ? ['S00', ...(draw === 'NONE' ? ['S01', 'S13'] : BUGS.find((b) => b.id === draw)?.catchers ?? [])].join(',') : undefined;
    await G.dispatch({ runId: r.id, commit: commitSha, sealed, ...(only ? { only } : {}) });
    set(r, { state: 'testing', gitCommit: commitSha });
    let wf = null;
    for (let i = 0; i < 30 && !wf; i++) {
      await sleep(3000);
      wf = await G.findRun(r.id);
    }
    if (!wf) throw new Error('workflow run did not appear');
    set(r, { workflowUrl: wf.html_url, workflowId: wf.id });
    while (wf.status !== 'completed') {
      if (r.cancelled) throw new Error('cancelled');
      if (Date.now() - started > MAX_RUN_MS) throw new Error('timed out');
      await sleep(8000);
      wf = await G.getRun(wf.id);
    }
    const files = await G.artifactFiles(r.id, wf.id);
    if (!files?.['report.json']) throw new Error(`no report from the tester (workflow ${wf.conclusion})`);
    const reportBytes = files['report.json'];
    const report = JSON.parse(reportBytes.toString());
    const boot1 = await bootId().catch(() => 'down');
    if (boot1 !== boot0) throw Object.assign(new Error('product restarted during the run'), { invalid: true });
    set(r, { state: 'frozen', reportSha: sha256(reportBytes), verdict: report.verdict, results: report.results.map((x) => ({ id: x.id, title: x.title, outcome: x.outcome, detail: x.detail })) });
    const sc = score(r, report);
    set(r, { ...sc });

    // Permanent record. A storage failure is reported but does not change the verdict.
    const keep = Object.entries(files).filter(([n]) => /\.(json|html|png)$/.test(n));
    try {
      for (const [name, data] of keep) await G.writeFile(`lab/reports/${r.id}/${name}`, data, `lab: ${r.id} ${name}`);
    } catch (e) {
      r.log.push(`report storage failed: ${e.message}`);
    }
    const line = { runId: r.id, mode: r.mode, commit: r.commit, draw, salt, verdict: report.verdict, score: sc.score, reportSha: r.reportSha, workflowRunUrl: r.workflowUrl, startedAt: new Date(started).toISOString(), durationS: Math.round((Date.now() - started) / 1000) };
    await G.appendIndex(line).catch((e) => r.log.push(`index write failed: ${e.message}`));
    set(r, { state: 'revealed', durationS: line.durationS });
  } catch (e) {
    if (r.workflowId && (r.cancelled || /timed out/.test(e.message))) await G.cancelRun(r.workflowId);
    set(r, { state: e.invalid ? 'invalid' : r.cancelled ? 'cancelled' : 'error', error: e.message });
    const summary = { runId: r.id, mode: r.mode, draw: r.draw, state: r.state, error: e.message, workflowUrl: r.workflowUrl ?? null, at: new Date().toISOString() };
    await G.writeFile(`lab/reports/${r.id}/run.json`, JSON.stringify(summary, null, 2), `lab: ${r.id} run.json`).catch(() => null);
    await G.appendIndex({ runId: r.id, mode: r.mode, commit: r.commit, draw: r.draw, salt: r.salt, verdict: 'INVALID', score: e.invalid ? 'INVALID' : 'ERROR', error: e.message, startedAt: new Date(started).toISOString() }).catch(() => null);
  } finally {
    if (armed || true) await disarm(started - 5000);
  }
}

async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const r = queue.shift();
    if (r.cancelled) continue;
    await execute(r);
  }
  busy = false;
}

/** modes: blind (count), baseline (5 healthy), manual (chosen bug, not blind), sweep (NONE + every bug). */
export function start({ mode, count = 1, bug, plan: wanted }) {
  let plan;
  if (mode === 'baseline') plan = Array(5).fill('NONE');
  else if (mode === 'sweep') plan = ['NONE', ...BUGS.map((b) => b.id)];
  else if (mode === 'manual') {
    // wanted = { B1: 2, B5: 1, ... }: each chosen bug, that many times
    plan = Object.entries(wanted ?? {}).flatMap(([id, n]) => {
      if (!BUGS.some((b) => b.id === id)) throw new Error(`unknown bug ${id}`);
      return Array(Math.min(Math.max(Math.floor(Number(n) || 0), 0), 10)).fill(id);
    });
    if (!plan.length) throw new Error('Choose at least one bug.');
  } else plan = Array(Math.min(Math.max(Math.floor(Number(count) || 1), 1), 20)).fill(null);
  if (plan.length > 40) throw new Error('Too many runs in one batch (max 40).');
  const batch = randomUUID().slice(0, 6);
  const ids = plan.map((forced, i) => {
    const id = `${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${batch}-${i + 1}`;
    const r = { id, mode, batch, forced, state: 'queued', queuedAt: Date.now() };
    runs.set(id, r);
    queue.push(r);
    return id;
  });
  void pump();
  return ids;
}

export function cancel(id) {
  const r = runs.get(id);
  if (!r) return false;
  r.cancelled = true;
  if (r.state === 'queued') set(r, { state: 'cancelled' });
  return true;
}

export function reveal(id) {
  const r = runs.get(id);
  if (!r || !['frozen', 'revealed'].includes(r.state)) return null;
  set(r, { state: 'revealed' });
  return { draw: r.draw, salt: r.salt, commit: r.commit, bug: BUGS.find((b) => b.id === r.draw) ?? null, score: r.score };
}

/** On boot: never leave the product buggy; cancel tester runs this process no longer owns. */
export async function recover() {
  await disarm();
  try {
    const list = await G.gh('/actions/runs?event=workflow_dispatch&per_page=10');
    for (const w of list.workflow_runs) if (w.status !== 'completed' && /lab /.test(w.display_title ?? '')) await G.cancelRun(w.id);
  } catch {
    /* no GitHub access yet */
  }
}

export const bugList = () => BUGS.map(({ id, level, title }) => ({ id, level, title }));
export { BUGS, open };
