// モック(demo/mock.ts)に対する通しのテスト: 公開鍵を取る → seal.js で封印 → 投函 → PR のファイルをモックの秘密鍵で復号できる。
// 本物のクラスタと Forgejo を使う通しのテストは test/e2e.mjs(手元で実行)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { startMock } from '../demo/mock.ts';
// @ts-expect-error ブラウザ向けの素の JS(型なし)
import { sealValue } from '../public/seal.js';

test('モックに対して、封印 → 投函 → PR → 復号まで通る', async () => {
  const mock = await startMock({ ns: 'default' });
  const port = 18000 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;
  const app = spawn(process.execPath, ['src/server.ts'], {
    env: { ...process.env, PORT: String(port), REQUIRE_USER: '1', CONTROLLER_URL: mock.url, FORGEJO_URL: mock.url, FORGEJO_TOKEN: 't', UPSTREAM_REPO: 'demo/manifests', FORK_OWNER: 'sealdrop-bot', ALLOWED_NAMESPACES: 'default' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let log = '';
  app.stdout!.on('data', (d) => (log += d));
  const H = { 'x-forwarded-email': 'alice@example.com' };
  try {
    for (let i = 0; i < 50; i++) { try { if ((await fetch(`${base}/healthz`)).ok) break; } catch {} await sleep(100); }
    assert.equal((await fetch(`${base}/api/cert`)).status, 401, 'USER_HEADER が無ければ 401');

    const cert = await (await fetch(`${base}/api/cert`, { headers: H })).json();
    const target = await (await fetch(`${base}/api/target?name=existing-app`, { headers: H })).json();
    assert.equal(target.ns, 'default');
    assert.equal(target.exists, true);
    assert.deepEqual(target.keys, ['api-key']);

    const plain = 'p@ss-' + Math.random();
    const spkiDer = Uint8Array.from(Buffer.from(cert.spki, 'base64'));
    const sealed = await sealValue({ spkiDer, namespace: 'default', name: 'existing-app', value: plain });
    const post = (body: unknown, h: Record<string, string> = {}) => fetch(`${base}/api/submit`, { method: 'POST', headers: { ...H, 'content-type': 'application/json', ...h }, body: JSON.stringify(body) });
    const body = { ns: 'default', name: 'existing-app', path: target.path, keys: { password: sealed }, fingerprint: cert.fingerprint256 };

    assert.equal((await post({ ...body, fingerprint: 'AA:BB' })).status, 409, '指紋が今の証明書と違えば受け付けない');
    assert.equal((await post(body, { origin: 'null' })).status, 403);
    const res = await post(body);
    assert.equal(res.status, 200, await res.clone().text());
    const j = await res.json();
    assert.equal(j.mode, 'update');
    assert.equal(j.summary, '追加: password');

    const page = await (await fetch(j.pr_url)).text();
    assert.ok(page.includes(plain), 'PR のファイルを復号すると入れた値になる');
    assert.ok(page.includes('demo-old-value'), '既存のキーは暗号文のまま残り、復号できる');
    assert.ok(page.includes(cert.fingerprint256), 'PR にサーバーが計算した指紋が載る');
    assert.ok(!log.includes(plain), 'サーバーのログに平文が無い');
  } finally {
    app.kill();
    mock.close();
  }
});
