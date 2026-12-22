// 実物に対する end-to-end テスト: 本物のブラウザでフォームを操作 → 本物の Forgejo に PR → 出来た YAML を実クラスタに適用して復号まで確認。
//   前提: kubectl が使える(sealed-secrets が入ったクラスタ)/ Forgejo の管理者トークン(ADMIN_TOKEN_FILE)/ ボットのトークン(BOT_TOKEN_FILE)/ CHROMIUM_PATH
//   FORGEJO_URL=https://git.example.com E2E_ORG=myorg BOT_USER=sealdrop-bot ADMIN_TOKEN_FILE=... BOT_TOKEN_FILE=... node test/e2e.mjs
//   E2E_NAMESPACE(既定 default)に一時的な Secret を作って消す。
// テスト用の上流 <E2E_ORG>/sealdrop-e2e(とボットのフォーク)は作って使い回す。毎回、PR を閉じ、ブランチと種のファイルを消す。
// 本番のリポジトリには触らない。ボットのトークンに write:user(リポジトリ削除)は要らない。
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { parseDocument } from 'yaml';
import { createRequire } from 'node:module';
const axeSource = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

const need = (k) => process.env[k] || (() => { throw new Error(`${k} を指定してください`); })();
const FORGEJO = need('FORGEJO_URL').replace(/\/+$/, '');
const ORG = need('E2E_ORG');
const BOT_USER = process.env.BOT_USER || 'sealdrop-bot';
const NS = process.env.E2E_NAMESPACE || 'default';
const ADMIN = readFileSync(need('ADMIN_TOKEN_FILE'), 'utf8').trim();
const BOT = readFileSync(need('BOT_TOKEN_FILE'), 'utf8').trim();
const REPO = 'sealdrop-e2e';
const UP = `${ORG}/${REPO}`;
const PORT = 18481;
const NAME = `e2e-${randomBytes(3).toString('hex')}`; // クラスタに一時的に作る Secret 名
const sh = (c) => execSync(c, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const api = async (token, method, path, body) => {
  const r = await fetch(`${FORGEJO}/api/v1${path}`, { method, headers: { authorization: `token ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : null };
};
const sha = (s) => createHash('sha256').update(s).digest('hex');

// アクセシビリティの自動検査(axe)。page.evaluate は CSP の対象外なので、本番と同じ厳しい CSP のまま実行できる。
// 自動検査で見つかるのは問題の一部だけ(キーボード操作とスクリーンリーダーでの確認は別途)
async function axeCheck(page, label) {
  await page.evaluate(axeSource);
  const res = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] } }));
  const bad = res.violations.map((v) => `${v.id}(${v.nodes.length}): ${v.help}`);
  assert.deepEqual(bad, [], `${label}: axe の違反`);
  // 画面に null / undefined の文字が出ていない(要素の代わりに null を渡す類のバグ)
  const text = await page.evaluate(() => document.body.innerText);
  assert.ok(!/\b(null|undefined|NaN)\b/.test(text), `${label}: 画面に null/undefined/NaN が出ている`);
}

// 成功(PR のリンク)か失敗(エラー表示)のどちらかが出るまで待つ。失敗なら画面のメッセージを添えて投げる
async function waitResult(page) {
  const h = await page.waitForSelector('#done a, #errors:not([hidden])', { timeout: 40000 });
  if (await page.$('#errors:not([hidden])')) throw new Error('画面にエラー: ' + (await page.textContent('#errors')));
  return h;
}

let passed = 0;
const ok = (name) => (passed++, console.log(`  ✓ ${name}`));
const procs = [];
const prs = []; // この実行で作った PR(閉じて、フォークのブランチを消す)
let seedPath = null;
async function cleanup() {
  for (const p of procs) p.kill();
  for (const pr of prs) {
    await api(ADMIN, 'PATCH', `/repos/${UP}/pulls/${pr.number}`, { state: 'closed' }).catch(() => {});
    await api(BOT, 'DELETE', `/repos/${BOT_USER}/${REPO}/branches/${encodeURIComponent(pr.ref)}`).catch(() => {});
  }
  if (seedPath) {
    const f = await api(ADMIN, 'GET', `/repos/${UP}/contents/${seedPath}?ref=main`).catch(() => null);
    if (f?.data?.sha) await api(ADMIN, 'DELETE', `/repos/${UP}/contents/${seedPath}`, { sha: f.data.sha, message: 'cleanup', branch: 'main' }).catch(() => {});
  }
  try { sh(`kubectl delete sealedsecret,secret -n ${NS} ${NAME} ${NAME}-m --ignore-not-found`); } catch {}
}

try {
  // ---- 準備: 使い捨ての上流リポジトリ(既存の SealedSecret を 1 つ置く)と、ボットのフォーク
  let r = await api(ADMIN, 'GET', `/repos/${UP}`);
  if (r.status === 404) {
    r = await api(ADMIN, 'POST', `/orgs/${ORG}/repos`, { name: REPO, private: true, auto_init: true, default_branch: 'main' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
  }
  r = await api(ADMIN, 'PUT', `/repos/${UP}/collaborators/${BOT_USER}`, { permission: 'read' });
  assert.ok(r.status === 204 || r.status === 200, String(r.status));

  // 既存ファイル(マージの確認用): 名前 = NAME-m、キー existing を本物の seal.js で封印しておく
  const cert = sh(`kubectl get --raw /api/v1/namespaces/kube-system/services/sealed-secrets-controller:8080/proxy/v1/cert.pem`);
  const { X509Certificate } = await import('node:crypto');
  const { sealValue } = await import('../public/seal.js');
  const spki = new Uint8Array(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' }));
  const existingPlain = `existing-${randomBytes(6).toString('hex')}`;
  const existingSealed = await sealValue({ spkiDer: spki, namespace: NS, name: `${NAME}-m`, value: existingPlain });
  const { build } = await import('../src/manifest.ts');
  const mPath = `manifests/demo/${NAME}-m-sealed-secret.yaml`;
  seedPath = mPath;
  r = await api(ADMIN, 'POST', `/repos/${UP}/contents/${mPath}`, { content: Buffer.from(build(NS, `${NAME}-m`, { existing: existingSealed })).toString('base64'), message: 'seed', branch: 'main' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  if ((await api(BOT, 'GET', `/repos/${BOT_USER}/${REPO}`)).status === 404) {
    r = await api(BOT, 'POST', `/repos/${UP}/forks`, {});
    assert.equal(r.status, 202, JSON.stringify(r.data));
    await sleep(2500);
  }
  ok('使い捨ての上流とボットのフォークを用意');

  // ---- アプリを起動(本物のコントローラへ port-forward、本物の Forgejo)
  const pf = spawn('kubectl', ['port-forward', '-n', 'kube-system', 'svc/sealed-secrets-controller', '18480:8080'], { stdio: 'ignore' });
  procs.push(pf);
  const app = spawn('node', ['src/server.ts'], { env: { ...process.env, PORT: String(PORT), REQUIRE_USER: '0', CONTROLLER_URL: 'http://127.0.0.1:18480', FORGEJO_TOKEN: BOT, FORGEJO_URL: FORGEJO, UPSTREAM_REPO: UP, FORK_OWNER: BOT_USER, ALLOWED_NAMESPACES: NS, PATH_PREFIX: 'manifests/', PATH_TEMPLATE: 'manifests/{role}/{name}-sealed-secret.yaml' }, stdio: ['ignore', 'pipe', 'inherit'] });
  let appLog = '';
  app.stdout.on('data', (d) => (appLog += d));
  procs.push(app);
  for (let i = 0; i < 40; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok && (await fetch('http://127.0.0.1:18480/v1/cert.pem')).ok) break; } catch {} await sleep(300); }

  // ---- 署名・ヘッダー・CSP
  const page0 = await fetch(`http://127.0.0.1:${PORT}/`);
  const csp = page0.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'/);
  assert.ok(!/unsafe-inline|unsafe-eval|https?:\/\//.test(csp), csp);
  ok('CSP は外部・インラインのスクリプトを許さない');

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const cspErrors = [];
  page.on('console', (m) => { if (/Content Security Policy|violates the following/i.test(m.text())) cspErrors.push(m.text()); });
  const reqs = [];
  page.on('request', (rq) => reqs.push({ url: rq.url(), body: rq.postData() ?? '' }));
  const pw = `pw-${randomBytes(9).toString('hex')}`;

  // ---- A. 新規: 手入力 + 自動生成
  await page.goto(`http://127.0.0.1:${PORT}/?ns=${NS}&name=${NAME}&role=demo&keys=password,token:gen16`);
  await page.waitForSelector('#target[data-mode="create"]');
  assert.match(await page.textContent('#target'), /新規作成/);
  await axeCheck(page, '初期表示(新規)');
  // 空のまま送信 → エラー概要(フォーカスが移る)とインラインのエラー。値は 1 つ空、もう 1 つは自動生成
  await page.click('button.primary');
  await page.waitForSelector('#errors:not([hidden])');
  assert.match(await page.textContent('#errors'), /「password」の値を入れてください/);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'errors', 'エラー概要にフォーカスが移っていない');
  assert.equal(await page.getAttribute('input[type=password]', 'aria-invalid'), 'true');
  await axeCheck(page, 'エラー表示');
  // ラベルと入力欄が結ばれている(スクリーンリーダーで名前が読める)
  assert.ok((await page.getAttribute('input[type=password]', 'aria-describedby')).includes('-err'));
  await page.fill('input[type=password]', pw);
  // 表示切替: 押すと平文表示、もう一度で隠す。フォーカスはボタンに残る
  await page.click('button[aria-pressed]');
  assert.equal(await page.getAttribute('#k-1-value, input[id$="-value"]', 'type'), 'text');
  await page.click('button[aria-pressed]');
  assert.equal(await page.getAttribute('input[id$="-value"]', 'type'), 'password');
  await page.click('button.primary');
  await waitResult(page);
  assert.equal(await page.evaluate(() => document.activeElement?.closest('#done') !== null), true, '完了後にフォーカスが結果へ移っていない');
  await axeCheck(page, '完了表示');
  const prUrl = await page.getAttribute('#done a', 'href');
  const prNo = Number(prUrl.split('/').pop());
  ok(`ブラウザから投函 → PR #${prNo}`);

  // 平文がネットワークに出ていない
  const sent = reqs.filter((x) => x.body).map((x) => x.body).join('\n');
  assert.ok(sent.length > 100 && !sent.includes(pw), '平文がリクエストに含まれている');
  assert.ok(!appLog.includes(pw), '平文がサーバーのログに含まれている');
  assert.equal(await page.$('input[type=password]'), null, '完了後もフォームが残っている(二重投函できてしまう)');
  assert.ok(!(await page.content()).includes(pw), '平文がページに残っている');
  ok('平文はリクエストにもサーバーログにも出ず、完了後はフォームごと消える');

  // PR の中身
  const pr = (await api(ADMIN, 'GET', `/repos/${UP}/pulls/${prNo}`)).data;
  prs.push({ number: prNo, ref: pr.head.ref });
  assert.equal(pr.head.repo.full_name, `${BOT_USER}/${REPO}`, 'PR の元がボットのフォークではない');
  assert.match(pr.head.ref, new RegExp(`^seal/${NAME}-\\d{14}$`));
  assert.match(pr.body, /26:1E|[0-9A-F]{2}(:[0-9A-F]{2}){31}/);
  const files = (await api(ADMIN, 'GET', `/repos/${UP}/pulls/${prNo}/files`)).data;
  assert.deepEqual(files.map((f) => f.filename), [`manifests/demo/${NAME}-sealed-secret.yaml`]);
  ok('PR はボットのフォークのブランチから、対象ファイル 1 つだけ');

  const fileA = Buffer.from((await api(ADMIN, 'GET', `/repos/${BOT_USER}/${REPO}/contents/${files[0].filename}?ref=${encodeURIComponent(pr.head.ref)}`)).data.content, 'base64').toString();
  assert.ok(!fileA.includes(pw));
  const docA = parseDocument(fileA).toJS();
  assert.deepEqual(Object.keys(docA.spec.encryptedData).sort(), ['password', 'token']);

  // ---- 実クラスタで復号できる(strict スコープ・名前束縛込み)
  sh(`kubectl apply -f - <<'EOF'\n${fileA.replace(/^---\n/, '')}\nEOF`);
  let secret = null;
  for (let i = 0; i < 30 && !secret; i++) { try { secret = JSON.parse(sh(`kubectl get secret ${NAME} -n ${NS} -o json`)); } catch { await sleep(2000); } }
  assert.ok(secret, 'Secret ができない(復号できていない)');
  const dec = (k) => Buffer.from(secret.data[k], 'base64').toString();
  assert.equal(sha(dec('password')), sha(pw), '手入力の値が一致しない');
  assert.match(dec('token'), /^[0-9a-f]{32}$/, '自動生成(16 バイト = hex 32 文字)になっていない');
  ok('実クラスタで復号: 手入力は一致、自動生成は 32 文字の hex');

  // ---- B. 既存ファイルの更新(マージ): 既存キーは暗号文のまま残り、新しいキーが追加される
  const extra = `extra-${randomBytes(6).toString('hex')}`;
  await page.goto(`http://127.0.0.1:${PORT}/?ns=${NS}&name=${NAME}-m&role=demo&keys=extra`);
  await page.waitForSelector('#target[data-mode="update"]');
  assert.match(await page.textContent('#target'), /既存のファイルを更新/);
  assert.match(await page.textContent('#target'), /既存のキー: existing/);
  await axeCheck(page, '初期表示(更新)');
  await page.fill('input[type=password]', extra);
  await page.click('button.primary');
  await waitResult(page);
  const prM = Number((await page.getAttribute('#done a', 'href')).split('/').pop());
  const prMd = (await api(ADMIN, 'GET', `/repos/${UP}/pulls/${prM}`)).data;
  prs.push({ number: prM, ref: prMd.head.ref });
  const fileM = Buffer.from((await api(ADMIN, 'GET', `/repos/${BOT_USER}/${REPO}/contents/${mPath}?ref=${encodeURIComponent(prMd.head.ref)}`)).data.content, 'base64').toString();
  const docM = parseDocument(fileM).toJS();
  assert.equal(docM.spec.encryptedData.existing, existingSealed, '既存キーの暗号文が変わっている');
  assert.ok(docM.spec.encryptedData.extra);
  sh(`kubectl apply -f - <<'EOF'\n${fileM.replace(/^---\n/, '')}\nEOF`);
  let sm = null;
  for (let i = 0; i < 30 && !sm; i++) { try { sm = JSON.parse(sh(`kubectl get secret ${NAME}-m -n ${NS} -o json`)); } catch { await sleep(2000); } }
  assert.ok(sm);
  assert.equal(Buffer.from(sm.data.existing, 'base64').toString(), existingPlain);
  assert.equal(Buffer.from(sm.data.extra, 'base64').toString(), extra);
  ok(`既存ファイルへのマージ(PR #${prM}): 既存キーはそのまま、追加キーも実クラスタで復号`);

  // ---- B2. 複数行の貼り付けで欄が複数行に切り替わり、改行が保たれる(証明書・鍵を壊さない)
  await page.goto(`http://127.0.0.1:${PORT}/?ns=${NS}&name=${NAME}-x&role=demo&keys=cert`);
  await page.waitForSelector('input[id$="-value"]');
  await page.evaluate(() => { const i = document.querySelector('input[id$="-value"]'); const dt = new DataTransfer(); dt.setData('text', 'line1\nline2\nline3\n'); i.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); });
  await page.waitForSelector('textarea');
  assert.equal(await page.inputValue('textarea'), 'line1\nline2\nline3\n');
  await axeCheck(page, '複数行');
  ok('複数行を貼ると欄が複数行に切り替わり、改行が保たれる');

  // ---- C. 拒否されるべきもの
  const post = (body) => fetch(`http://127.0.0.1:${PORT}/api/submit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const good = { ns: NS, name: NAME, path: `manifests/demo/${NAME}-sealed-secret.yaml`, keys: { k: existingSealed } };
  assert.equal((await post({ ...good, ns: 'kube-system' })).status, 400);
  assert.equal((await post({ ...good, path: '.forgejo/workflows/evil-sealed-secret.yaml' })).status, 400);
  assert.equal((await post({ ...good, path: 'manifests/../../x-sealed-secret.yaml' })).status, 400);
  assert.equal((await post({ ...good, keys: { k: 'plain-text-password' } })).status, 400);
  assert.equal((await fetch(`http://127.0.0.1:${PORT}/api/submit`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await fetch(`http://127.0.0.1:${PORT}/api/submit`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify(good) })).status, 403);
  ok('許可外の namespace / パス / 平文 / 別オリジン / 非 JSON は拒否');

  // ---- D. 上流の main はボットに書き換えられていない(PR のマージはしていない)
  const main = (await api(ADMIN, 'GET', `/repos/${UP}/contents/manifests/demo/${NAME}-sealed-secret.yaml?ref=main`));
  assert.equal(main.status, 404, 'マージしていないのに main にある');
  ok('マージするまで上流の main は変わらない');
  assert.deepEqual(cspErrors, [], 'CSP 違反がある(インライン style など)');
  ok('CSP 違反なし');
  await browser.close();
  console.log(`\nPASS (${passed} checks)`);
} catch (e) {
  console.error(`\nFAIL: ${e.message}`);
  process.exitCode = 1;
} finally {
  await cleanup();
}
