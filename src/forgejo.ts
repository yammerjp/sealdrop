// Forgejo API。ボットは上流に書けない: 自分のフォークへ書いて、そこから上流に PR を出す。
import { readFile } from 'node:fs/promises';
import { config } from './config.ts';

class ForgejoError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export { ForgejoError };

// 任意: Kubernetes の ServiceAccount token と引き換えに、短命の Forgejo トークンを返す仲介(STS)から取る。
// 約束: POST {FORGEJO_STS_URL}/token(Authorization: Bearer <SA token>)→ { token, expires_in }。期限の 1 分前まではメモリに覚える。
// SA token は kubelet が入れ替えるので毎回読む。トークンはディスクに置かない
let cached: { token: string; until: number } | null = null;
export async function forgejoToken(now = Date.now()): Promise<string> {
  if (config.forgejoToken) return config.forgejoToken;
  if (!config.stsUrl) throw new ForgejoError(500, 'FORGEJO_TOKEN も FORGEJO_STS_URL もありません');
  if (cached && cached.until > now) return cached.token;
  const sa = (await readFile(config.stsTokenFile, 'utf8')).trim();
  const res = await fetch(`${config.stsUrl}/token`, {
    method: 'POST',
    headers: { authorization: `Bearer ${sa}`, 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res.json().catch(() => ({}))) as { token?: string; expires_in?: number; error?: string };
  if (!res.ok || typeof data.token !== 'string') throw new ForgejoError(502, `forgejo-sts からトークンを取れません (${res.status} ${data.error ?? ''})`);
  cached = { token: data.token, until: now + Math.max(0, (Number(data.expires_in) || 0) - 60) * 1000 };
  return data.token;
}

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${config.forgejoUrl}/api/v1${path}`, {
    method,
    headers: { authorization: `token ${await forgejoToken()}`, 'content-type': 'application/json', accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');
const fork = () => `${config.forkOwner}/${config.upstream.split('/')[1]}`;
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

/** 上流の main にあるファイル(無ければ null)。ファイル内容は SealedSecret(暗号文)のみ */
export async function getUpstreamFile(path: string): Promise<string | null> {
  const r = await api('GET', `/repos/${config.upstream}/contents/${enc(path)}?ref=${encodeURIComponent(config.baseBranch)}`);
  if (r.status === 404) return null;
  if (r.status !== 200 || r.data?.type !== 'file') throw new ForgejoError(r.status, `上流のファイルを読めません (${r.status})`);
  return Buffer.from(r.data.content, 'base64').toString('utf8');
}

/** フォークの main を上流に追いつかせる(古いベースから PR を出さないため)。すでに最新なら何もしない */
async function syncFork(): Promise<void> {
  const b = encodeURIComponent(config.baseBranch);
  const st = await api('GET', `/repos/${fork()}/sync_fork/${b}`);
  if (st.status !== 200) throw new ForgejoError(st.status, `フォークの状態を確認できません (${st.status})`);
  if (!st.data?.allowed) return; // 遅れていない(allowed=false は「同期する必要がない」)
  const r = await api('POST', `/repos/${fork()}/sync_fork/${b}`);
  if (r.status >= 300) throw new ForgejoError(r.status, `フォークの同期に失敗 (${r.status})`);
}

export type PrInput = { path: string; content: string; title: string; body: string; branch: string; message: string; update: boolean };

export async function createPr(i: PrInput): Promise<{ url: string; number: number }> {
  await syncFork();
  // 更新なら、フォーク側の現ファイルの sha が要る(同期済みなので上流と同じ)
  let sha: string | undefined;
  if (i.update) {
    const cur = await api('GET', `/repos/${fork()}/contents/${enc(i.path)}?ref=${encodeURIComponent(config.baseBranch)}`);
    if (cur.status !== 200) throw new ForgejoError(cur.status, `フォークのファイルを読めません (${cur.status})`);
    sha = cur.data.sha;
  }
  const put = await api(i.update ? 'PUT' : 'POST', `/repos/${fork()}/contents/${enc(i.path)}`, {
    content: b64(i.content),
    message: i.message,
    branch: config.baseBranch,
    new_branch: i.branch,
    ...(sha ? { sha } : {}),
  });
  if (put.status >= 300) throw new ForgejoError(put.status, `ブランチ/ファイルの作成に失敗 (${put.status}): ${String(put.data?.message ?? '').slice(0, 200)}`);
  const pr = await api('POST', `/repos/${config.upstream}/pulls`, {
    head: `${config.forkOwner}:${i.branch}`,
    base: config.baseBranch,
    title: i.title,
    body: i.body,
  });
  if (pr.status >= 300) throw new ForgejoError(pr.status, `PR の作成に失敗 (${pr.status}): ${String(pr.data?.message ?? '').slice(0, 200)}`);
  return { url: pr.data.html_url, number: pr.data.number };
}
