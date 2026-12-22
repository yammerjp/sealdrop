import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build, existingKeys, merge } from '../src/manifest.ts';
import { BadRequest, checkKey, checkName, checkNamespace, checkPath, checkSealed, defaultPath } from '../src/validate.ts';
// @ts-expect-error ブラウザ向けの素の JS(型なし)
import { sealValue } from '../public/seal.js';
import { generateKeyPairSync } from 'node:crypto';

// 暗号文として通る形(長さ 512 の RSA 部 + 16 バイト以上)
const fake = (n = 512) => Buffer.concat([Buffer.from([n >> 8, n & 255]), Buffer.alloc(n + 20, 7)]).toString('base64');

test('namespace は許可リストだけ', () => {
  assert.equal(checkNamespace('default'), 'default');
  for (const bad of ['kube-system', 'app', '', undefined, 'default/../x']) assert.throws(() => checkNamespace(bad), BadRequest);
});

test('名前・キー名の検証', () => {
  assert.equal(checkName('my-secret.v2'), 'my-secret.v2');
  for (const bad of ['My', '-a', 'a_b', 'a'.repeat(260), '', null]) assert.throws(() => checkName(bad), BadRequest);
  assert.equal(checkKey('webhook-url'), 'webhook-url');
  for (const bad of ['a b', 'a/b', '', 'x'.repeat(300), 5]) assert.throws(() => checkKey(bad), BadRequest);
});

test('パスは PATH_PREFIX(既定 manifests/)配下の *-sealed-secret.yaml だけ', () => {
  const ok = 'manifests/foo/foo-sealed-secret.yaml';
  assert.equal(checkPath(ok), ok);
  for (const bad of [
    'manifests/foo/foo.yaml', '.forgejo/workflows/x-sealed-secret.yaml', 'manifests/../../x-sealed-secret.yaml',
    '/etc/x-sealed-secret.yaml', 'manifests/foo//x-sealed-secret.yaml', 'manifests/.hidden/x-sealed-secret.yaml', 'manifests/x-sealed-secret.yaml\n.sh', 5,
  ]) assert.throws(() => checkPath(bad), BadRequest, String(bad));
  assert.equal(defaultPath('foo', 'bar'), 'manifests/foo/bar-sealed-secret.yaml');
});

test('平文っぽい値は封印済みとして受け付けない', () => {
  assert.equal(checkSealed(fake()), fake());
  for (const bad of ['hunter2', 'aGVsbG8=', '', 'a'.repeat(100), fake(100), 'not base64!!', 12]) assert.throws(() => checkSealed(bad), BadRequest, String(bad));
});

test('新規 YAML: 体裁と内容', () => {
  const y = build('app', 'foo', { password: 'AAAA', token: 'BBBB' });
  assert.match(y, /^---\napiVersion: bitnami.com\/v1alpha1\nkind: SealedSecret\nmetadata:\n  name: foo\n  namespace: app\nspec:\n  encryptedData:\n    password: AAAA\n    token: BBBB\n  template:\n    metadata:\n      name: foo\n      namespace: app\n$/);
});

test('マージ: 入力したキーだけ差し替え/追加し、他は残る(体裁も維持)', () => {
  const orig = '---\napiVersion: bitnami.com/v1alpha1\nkind: SealedSecret\nmetadata:\n  name: foo\n  namespace: app\nspec:\n  encryptedData:\n    old: OLDOLD\n    keep: KEEP\n  template:\n    metadata:\n      name: foo\n      namespace: app\n';
  assert.deepEqual(existingKeys(orig), ['old', 'keep']);
  const m = merge(orig, 'app', 'foo', { old: 'NEW', added: 'ADD' });
  assert.deepEqual(m.replaced, ['old']);
  assert.deepEqual(m.added, ['added']);
  assert.match(m.yaml, /old: NEW/);
  assert.match(m.yaml, /keep: KEEP/);
  assert.match(m.yaml, /added: ADD/);
  assert.match(m.yaml, /template:\n {4}metadata:/);
});

test('マージ: 別の Secret / 別 namespace / wide スコープは拒否', () => {
  const base = (extra = '') => `apiVersion: bitnami.com/v1alpha1\nkind: SealedSecret\nmetadata:\n  name: foo\n  namespace: app\n${extra}spec:\n  encryptedData:\n    a: A\n`;
  assert.throws(() => merge(base(), 'app', 'bar', { a: 'X' }), BadRequest);
  assert.throws(() => merge(base(), 'other', 'foo', { a: 'X' }), BadRequest);
  assert.throws(() => merge(base('  annotations:\n    sealedsecrets.bitnami.com/cluster-wide: "true"\n'), 'app', 'foo', { a: 'X' }), BadRequest);
  assert.throws(() => merge('kind: Deployment\n', 'app', 'foo', { a: 'X' }), BadRequest);
  assert.throws(() => merge('::: not yaml :::\n\t-', 'app', 'foo', { a: 'X' }), BadRequest);
});

test('seal.js: 出力の形式(長さ + RSA 暗号文 + AES-GCM、ゼロ nonce)と、サーバーの検証を通る', async () => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }));
  const sealed = await sealValue({ spkiDer: spki, namespace: 'app', name: 'foo', value: 'secret-value' });
  const buf = Buffer.from(sealed, 'base64');
  assert.equal((buf[0] << 8) | buf[1], 256);
  assert.equal(buf.length, 2 + 256 + 'secret-value'.length + 16);
  assert.equal(checkSealed(sealed), sealed);
  assert.notEqual(await sealValue({ spkiDer: spki, namespace: 'app', name: 'foo', value: 'secret-value' }), sealed, '毎回違う(セッション鍵がランダム)');
});
