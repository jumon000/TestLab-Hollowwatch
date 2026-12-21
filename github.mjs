// Thin GitHub REST client (fetch only). Needs GH_TOKEN with Actions and Contents read/write on GH_REPO.
import AdmZip from 'adm-zip';

const repo = () => process.env.GH_REPO || 'jumon000/HollowWatch';
const headers = () => ({ authorization: `Bearer ${process.env.GH_TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'hollowwatch-lab' });

export async function gh(path, init = {}) {
  const res = await fetch(`https://api.github.com/repos/${repo()}${path}`, { ...init, headers: { ...headers(), ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) } });
  if (res.status === 204) return null;
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) throw Object.assign(new Error(`GitHub ${res.status}: ${json?.message ?? text.slice(0, 120)}`), { status: res.status });
  return json;
}

export const headSha = async () => (await gh('/commits/main')).sha;

export async function dispatch(inputs) {
  await gh('/actions/workflows/lab-run.yml/dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main', inputs }) });
}

/** The workflow run whose title carries our run id (run-name: lab <runId>). */
export async function findRun(runId) {
  const list = await gh('/actions/runs?event=workflow_dispatch&per_page=20');
  return list.workflow_runs.find((r) => (r.display_title ?? r.name ?? '').includes(runId)) ?? null;
}

export const getRun = (id) => gh(`/actions/runs/${id}`);
export const cancelRun = (id) => gh(`/actions/runs/${id}/cancel`, { method: 'POST' }).catch(() => null);

/** Download report-<runId> and return its files as { name: Buffer }. */
export async function artifactFiles(runId, workflowRunId) {
  const { artifacts } = await gh(`/actions/runs/${workflowRunId}/artifacts`);
  const art = artifacts.find((a) => a.name === `report-${runId}`);
  if (!art) return null;
  const res = await fetch(`https://api.github.com/repos/${repo()}/actions/artifacts/${art.id}/zip`, { headers: headers(), redirect: 'follow' });
  if (!res.ok) throw new Error(`artifact download ${res.status}`);
  const zip = new AdmZip(Buffer.from(await res.arrayBuffer()));
  return Object.fromEntries(zip.getEntries().filter((e) => !e.isDirectory).map((e) => [e.entryName.split('/').pop(), e.getData()]));
}

const BRANCH = 'lab-reports';
async function ensureBranch() {
  try {
    await gh(`/git/ref/heads/${BRANCH}`);
  } catch (e) {
    if (e.status !== 404) throw e;
    // an orphan-like start: branch from main, reports live under lab/ so they never collide with code
    const main = await headSha();
    await gh('/git/refs', { method: 'POST', body: JSON.stringify({ ref: `refs/heads/${BRANCH}`, sha: main }) });
  }
}

export async function readFile(path) {
  try {
    const f = await gh(`/contents/${path}?ref=${BRANCH}`);
    return { text: Buffer.from(f.content, 'base64').toString('utf8'), sha: f.sha };
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

export async function writeFile(path, content, message) {
  await ensureBranch();
  const prior = await readFile(path);
  await gh(`/contents/${path}`, { method: 'PUT', body: JSON.stringify({ message, branch: BRANCH, content: Buffer.from(content).toString('base64'), sha: prior?.sha }) });
}

export async function appendIndex(line) {
  const prior = await readFile('lab/index.jsonl');
  await writeFile('lab/index.jsonl', (prior?.text ?? '') + JSON.stringify(line) + '\n', `lab: ${line.runId}`);
}

export async function history() {
  const f = await readFile('lab/index.jsonl').catch(() => null);
  return (f?.text ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
