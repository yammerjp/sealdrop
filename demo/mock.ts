// デモ用のモック: sealed-secrets コントローラ(公開証明書)と Forgejo(sealdrop が使う API だけ)を 1 つのサーバーで真似る。
// 鍵は起動のたびに作り直す。データはメモリだけ。PR のページでは、モックの秘密鍵で復号できることを見せる(本物のコントローラの代わり)。
import { constants, createCipheriv, createDecipheriv, createPrivateKey, privateDecrypt, publicEncrypt, randomBytes, X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { build } from '../src/manifest.ts';

export type Mock = { url: string; close: () => void };

/** 自己署名の証明書と秘密鍵(4096 ビット RSA。本物のコントローラと同じ大きさ)。Node だけでは X.509 を作れないので openssl を使う */
function makeCert(): { certPem: string; keyPem: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sealdrop-demo-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:4096', '-nodes', '-days', '30', '-subj', '/O=sealdrop-demo/CN=sealed-secret',
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' });
    return { certPem: readFileSync(join(dir, 'cert.pem'), 'utf8'), keyPem: readFileSync(join(dir, 'key.pem'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** sealed-secrets の HybridDecrypt と同じ手順(u16BE 長さ || RSA-OAEP(SHA-256, label) || AES-256-GCM、nonce ゼロ) */
export function unseal(keyPem: string, sealedB64: string, label: string): string {
  const buf = Buffer.from(sealedB64, 'base64');
  const n = buf.readUInt16BE(0);
  const sessionKey = privateDecrypt({ key: createPrivateKey(keyPem), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256', oaepLabel: Buffer.from(label) }, buf.subarray(2, 2 + n));
  const rest = buf.subarray(2 + n);
  const d = createDecipheriv('aes-256-gcm', sessionKey, Buffer.alloc(12));
  d.setAuthTag(rest.subarray(rest.length - 16));
  return Buffer.concat([d.update(rest.subarray(0, rest.length - 16)), d.final()]).toString('utf8');
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function startMock({ port = 0, upstream = 'demo/manifests', forkOwner = 'sealdrop-bot', ns = 'default' } = {}): Promise<Mock> {
  const { certPem, keyPem } = makeCert();
  const repo = upstream.split('/')[1];
  const fork = `${forkOwner}/${repo}`;
  // ファイルは「リポジトリ@ブランチ → パス → 中身」
  const files = new Map<string, Map<string, string>>([[`${upstream}@main`, new Map()], [`${fork}@main`, new Map()]]);
  const prs: { number: number; title: string; body: string; head: string; branch: string; files: string[] }[] = [];
  let url = '';

  // 更新の例: 既存の SealedSecret を 1 つ置いておく(キー api-key)
  {
    const name = 'existing-app';
    const key = randomBytes(32);
    const rsa = publicEncrypt({ key: new X509Certificate(certPem).publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256', oaepLabel: Buffer.from(`${ns}/${name}`) }, key);
    const c = createCipheriv('aes-256-gcm', key, Buffer.alloc(12));
    const ct = Buffer.concat([c.update('demo-old-value'), c.final(), c.getAuthTag()]);
    const len = Buffer.alloc(2);
    len.writeUInt16BE(rsa.length);
    const yaml = build(ns, name, { 'api-key': Buffer.concat([len, rsa, ct]).toString('base64') });
    for (const k of [`${upstream}@main`, `${fork}@main`]) files.get(k)!.set(`manifests/${name}/${name}-sealed-secret.yaml`, yaml);
  }

  const json = (res: ServerResponse, status: number, data: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  const body = async (req: IncomingMessage) => {
    let s = '';
    for await (const c of req) s += c;
    return s ? JSON.parse(s) : {};
  };
  const sha = (s: string) => Buffer.from(s).toString('base64url').slice(0, 40);

  const prPage = (pr: (typeof prs)[number]) => {
    const tree = files.get(`${fork}@${pr.branch}`)!;
    const sections = pr.files.map((p) => {
      const yaml = tree.get(p) ?? '';
      const doc = parseDocument(yaml).toJS() as any;
      const label = `${doc?.metadata?.namespace}/${doc?.metadata?.name}`;
      const rows = Object.entries<string>(doc?.spec?.encryptedData ?? {}).map(([k, v]) => {
        let out: string;
        try { out = unseal(keyPem, v, label); } catch (e) { out = `復号できません: ${(e as Error).message}`; }
        return `<tr><th>${esc(k)}</th><td><code>${esc(out)}</code></td></tr>`;
      }).join('');
      return `<h2>${esc(p)}</h2><pre>${esc(yaml)}</pre>
<h3>モックのコントローラの秘密鍵で復号すると</h3><p class="note">本物のクラスタでは、この復号はコントローラの中でだけ起きます(デモなので表示しています)。</p><table>${rows}</table>`;
    }).join('');
    return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PR #${pr.number}</title>
<style>body{font:15px/1.6 system-ui,sans-serif;max-width:46rem;margin:1.5rem auto;padding:0 1rem;color:#1c2230}header{border-bottom:1px solid #ddd;margin-bottom:1rem}
.badge{background:#1f883d;color:#fff;border-radius:2em;padding:.1em .7em;font-size:.85em}pre{background:#f6f8fa;padding:.75rem;overflow:auto;font-size:12px;white-space:pre-wrap;word-break:break-all}
table{border-collapse:collapse}th,td{border:1px solid #ddd;padding:.3rem .6rem;text-align:left}.note{color:#666;font-size:.9em}.body{white-space:pre-wrap;background:#fafafa;padding:.75rem;border:1px solid #eee}</style>
<header><p class="note">モックの Forgejo ・ ${esc(upstream)}</p><h1>${esc(pr.title)} <small>#${pr.number}</small></h1><p><span class="badge">Open</span> ${esc(pr.head)} → main</p></header>
<div class="body">${esc(pr.body)}</div>${sections}</html>`;
  };

  const server = createServer(async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      const p = decodeURIComponent(u.pathname);
      const m = (re: RegExp) => re.exec(p);
      let r: RegExpExecArray | null;

      if (p === '/v1/cert.pem') return res.writeHead(200, { 'content-type': 'application/x-pem-file' }), res.end(certPem);

      if ((r = m(/^\/([^/]+\/[^/]+)\/pulls\/(\d+)$/))) {
        const pr = prs.find((x) => x.number === Number(r![2]));
        if (!pr) return res.writeHead(404), res.end('not found');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(prPage(pr));
      }

      if ((r = m(/^\/api\/v1\/repos\/([^/]+\/[^/]+)\/sync_fork\/([^/]+)$/))) {
        return req.method === 'GET' ? json(res, 200, { allowed: false }) : json(res, 204, null);
      }

      if ((r = m(/^\/api\/v1\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/))) {
        const [, repoName, path] = r;
        if (req.method === 'GET') {
          const tree = files.get(`${repoName}@${u.searchParams.get('ref') ?? 'main'}`);
          const c = tree?.get(path);
          if (c === undefined) return json(res, 404, { message: 'not found' });
          return json(res, 200, { type: 'file', content: Buffer.from(c).toString('base64'), sha: sha(c) });
        }
        if (repoName !== fork) return json(res, 403, { message: 'ボットは上流に書けません' });
        const b = await body(req);
        const base = files.get(`${repoName}@${b.branch ?? 'main'}`)!;
        const tree = new Map(base);
        tree.set(path, Buffer.from(b.content, 'base64').toString('utf8'));
        files.set(`${repoName}@${b.new_branch}`, tree);
        return json(res, 201, { content: { path } });
      }

      if ((r = m(/^\/api\/v1\/repos\/([^/]+\/[^/]+)\/pulls$/)) && req.method === 'POST') {
        const b = await body(req);
        const branch = String(b.head).split(':')[1];
        const tree = files.get(`${fork}@${branch}`);
        if (!tree) return json(res, 422, { message: 'head が無い' });
        const main = files.get(`${upstream}@main`)!;
        const changed = [...tree].filter(([k, v]) => main.get(k) !== v).map(([k]) => k);
        const number = prs.length + 1;
        prs.push({ number, title: b.title, body: b.body, head: b.head, branch, files: changed });
        return json(res, 201, { number, html_url: `${url}/${upstream}/pulls/${number}` });
      }

      json(res, 404, { message: `モックに無い API: ${req.method} ${p}` });
    } catch (e) {
      json(res, 500, { message: (e as Error).message });
    }
  });
  await new Promise<void>((ok) => server.listen(port, '127.0.0.1', ok));
  const a = server.address();
  url = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : port}`;
  return { url, close: () => server.close() };
}
