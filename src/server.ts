// sealdrop: 秘密をブラウザで封印して投函すると、SealedSecret の PR になる。
//  - 封印はブラウザの中(WebCrypto)で行う。このサーバーは平文を一度も受け取らない(暗号文だけ)
//  - サーバーの仕事: 公開鍵の中継 / 許可リストの検証 / YAML の組み立て / Forgejo にフォークから PR を出す
//  - 認証は前段の認証プロキシ(oauth2-proxy など)。X-Forwarded-Email を信頼するので、NetworkPolicy でプロキシからだけ到達できるようにする
import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { checkConfig, config } from './config.ts';
import { ForgejoError, createPr, getUpstreamFile } from './forgejo.ts';
import { build, existingKeys, merge } from './manifest.ts';
import { BadRequest, checkKey, checkName, checkNamespace, checkPath, checkSealed, defaultPath } from './validate.ts';

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);
checkConfig();
const app = new Hono();

// ---- 静的ファイル(外部のスクリプトは一切読み込まない。すべて 'self')
const files: Record<string, [string, string]> = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', 'text/javascript; charset=utf-8'],
  '/seal.js': ['public/seal.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['public/style.css', 'text/css; charset=utf-8'],
};
const content = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([url, [f]]) => [url, await readFile(new URL(`../${f}`, import.meta.url))])));

app.use('*', async (c, next) => {
  await next();
  c.header('cache-control', 'no-store');
  c.header('referrer-policy', 'no-referrer');
  c.header('x-content-type-options', 'nosniff');
  c.header('x-frame-options', 'DENY');
  c.header('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
});

// 死活確認。X-Sealdrop-Revision は像に入れたソースの版(Dockerfile の SEALDROP_REVISION)。デプロイの確認に使える。
// 認証プロキシは /healthz だけ認証なしで通す
const revision = process.env.SEALDROP_REVISION ?? '';
app.get('/healthz', (c) => c.text('ok', 200, { 'x-sealdrop-revision': revision }));
for (const [url, [, type]] of Object.entries(files)) app.get(url, (c) => c.body(content[url], 200, { 'content-type': type }));

// ---- 認証(プロキシが付ける)と CSRF
function user(c: any): string {
  // 信じるのは USER_HEADER の 1 つだけ(既定 X-Forwarded-Email)。プロキシはこのヘッダーを必ず上書きすること
  const u = c.req.header(config.userHeader) ?? '';
  if (!u && config.requireUser) throw new HttpError(401, 'unauthorized');
  return u || 'local';
}
class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
function sameOrigin(c: any) {
  const origin = c.req.header('origin');
  if (!origin) return; // 同一オリジンの fetch は付く。付かないものは JSON の content-type(プリフライト)で弾かれる
  const host = c.req.header('x-forwarded-host') ?? c.req.header('host');
  let o: string;
  try { o = new URL(origin).host; } catch { o = ''; } // Origin: null など
  if (o !== host) throw new HttpError(403, 'cross-origin');
}

app.use('/api/*', async (c, next) => {
  user(c);
  await next();
});

// ---- 公開鍵(コントローラの証明書 → SPKI)。毎回取り直す(鍵は約 30 日でローテーションする)
async function controllerCert(): Promise<X509Certificate> {
  const res = await fetch(`${config.controllerUrl}/v1/cert.pem`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new HttpError(502, `controller ${res.status}`);
  return new X509Certificate(await res.text());
}
app.get('/api/cert', async (c) => {
  const cert = await controllerCert();
  const spki = cert.publicKey.export({ type: 'spki', format: 'der' });
  return c.json({ spki: Buffer.from(spki).toString('base64'), fingerprint256: cert.fingerprint256, notAfter: cert.validTo });
});

// ---- 書き込み先の状態(新規 / 更新)。値は読まない(既存のキー名だけ)
app.get('/api/target', async (c) => {
  const ns = checkNamespace(c.req.query('ns') || config.allowedNamespaces[0]);
  const name = checkName(c.req.query('name'));
  const role = c.req.query('role') ?? name;
  if (!/^[a-z0-9][-a-z0-9_.]*$/.test(role)) throw new BadRequest('role が不正です');
  const path = checkPath(c.req.query('path') || defaultPath(role, name));
  const existing = await getUpstreamFile(path);
  return c.json({ ns, path, exists: existing !== null, keys: existing ? existingKeys(existing) : [], namespaces: config.allowedNamespaces, upstream: config.upstream, base: config.baseBranch });
});

// ---- 投函: 暗号文を受け取って、SealedSecret の YAML にして PR を出す
const hits = new Map<string, number[]>();
app.post('/api/submit', bodyLimit({ maxSize: 4 * 1024 * 1024, onError: () => { throw new HttpError(413, 'too large'); } }), async (c) => {
  sameOrigin(c);
  if (!c.req.header('content-type')?.startsWith('application/json')) throw new HttpError(415, 'json only');
  const who = user(c);
  const now = Date.now();
  const recent = (hits.get(who) ?? []).filter((t) => now - t < 10 * 60_000);
  if (recent.length >= 10) throw new HttpError(429, 'too many submissions');
  hits.set(who, [...recent, now]);

  const b = await c.req.json().catch(() => null);
  if (!b || typeof b !== 'object') throw new BadRequest('invalid json');
  const ns = checkNamespace(b.ns);
  const name = checkName(b.name);
  const path = checkPath(b.path);
  const entries = Object.entries(b.keys ?? {});
  if (!entries.length || entries.length > config.maxKeys) throw new BadRequest(`キーは 1〜${config.maxKeys} 個`);
  const sealed: Record<string, string> = {};
  for (const [k, v] of entries) sealed[checkKey(k)] = checkSealed(v);
  // PR に書く指紋はサーバーが今の証明書から計算する。ブラウザが封印に使った証明書と違えば(鍵の更新の直後など)受け付けない
  const fp = (await controllerCert()).fingerprint256;
  if (b.fingerprint !== fp) throw new HttpError(409, '封印に使った証明書が今のものと違います。ページを読み込み直して、もう一度送ってください');

  const existing = await getUpstreamFile(path);
  let yaml: string;
  let summary: string;
  if (existing === null) {
    yaml = build(ns, name, sealed);
    summary = `新規: ${Object.keys(sealed).join(', ')}`;
  } else {
    const m = merge(existing, ns, name, sealed);
    yaml = m.yaml;
    summary = [m.added.length ? `追加: ${m.added.join(', ')}` : '', m.replaced.length ? `差し替え: ${m.replaced.join(', ')}` : ''].filter(Boolean).join(' / ');
  }
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const branch = `seal/${name}-${ts}`;
  const verb = existing === null ? '追加' : '更新';
  const pr = await createPr({
    path,
    content: yaml,
    update: existing !== null,
    branch,
    message: `sealdrop: ${ns}/${name} を${verb}(${Object.keys(sealed).join(', ')})`,
    title: `🔐 ${ns}/${name} の SealedSecret を${verb}`,
    body: [
      `sealdrop から投函された SealedSecret です(${verb})。`,
      '',
      `- Secret: \`${ns}/${name}\``,
      `- ファイル: \`${path}\``,
      `- ${summary}`,
      `- 投函した人: \`${who.replace(/[`\r\n]/g, '').slice(0, 200)}\``,
      `- 封印に使った証明書(SHA-256): \`${fp}\``,
      '',
      '値は投函した人のブラウザで封印されていて(strict スコープ)、このサーバーも PR 作成者も平文を見ていません。',
      'マージすると GitOps(Argo CD / Flux など)が反映します。この Secret を環境変数などで読んでいる Pod は、再起動するまで古い値のままです。',
      '',
      '※ 暗号文は検証できません。心当たりのない PR はマージしないでください。',
    ].join('\n'),
  });
  log('submitted', `by=${who}`, `${ns}/${name}`, path, `keys=${Object.keys(sealed).join(',')}`, `pr=#${pr.number}`);
  return c.json({ pr_url: pr.url, pr_number: pr.number, branch, mode: existing === null ? 'create' : 'update', summary });
});

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status as any);
  if (err instanceof BadRequest) return c.json({ error: err.message }, 400);
  if (err instanceof ForgejoError) {
    log('forgejo error', err.status, err.message);
    return c.json({ error: err.message }, 502);
  }
  log('internal error', err.message); // 値は持っていないが、念のためスタックは出さない
  return c.json({ error: 'internal error' }, 500);
});

serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (i) => log(`sealdrop http://${i.address}:${i.port} upstream=${config.upstream} fork=${config.forkOwner} ns=${config.allowedNamespaces.join(',')}`));
