// forgejo-sts から短命のトークンを取る(期限の 1 分前まではメモリに覚える。失敗は ForgejoError)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.ts';
import { forgejoToken } from '../src/forgejo.ts';

test('forgejo-sts のトークンを SA token で取り、期限の 1 分前まで覚える', async () => {
  let calls = 0;
  let status = 200;
  const seen: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    calls++;
    seen.push(req.headers.authorization);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(status === 200 ? JSON.stringify({ token: `${'a'.repeat(39)}${calls}`, expires_in: 600 }) : JSON.stringify({ error: 'no' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(join(tmpdir(), 'sts-'));
  writeFileSync(join(dir, 'token'), 'sa.jwt.x\n');
  Object.assign(config, { forgejoToken: '', stsUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stsTokenFile: join(dir, 'token') });
  try {
    const t0 = 1_000_000;
    const a = await forgejoToken(t0);
    assert.equal(await forgejoToken(t0 + 500_000), a); // 覚えている
    assert.equal(calls, 1);
    assert.equal(seen[0], 'Bearer sa.jwt.x');
    const b = await forgejoToken(t0 + 541_000); // 期限(600 秒)の 1 分前を過ぎたら取り直す
    assert.notEqual(b, a);
    assert.equal(calls, 2);
    status = 403;
    await assert.rejects(forgejoToken(t0 + 2_000_000), /forgejo-sts からトークンを取れません \(403/);
    // FORGEJO_TOKEN があればそれを使う(STS を呼ばない)
    Object.assign(config, { forgejoToken: 'static' });
    assert.equal(await forgejoToken(), 'static');
    assert.equal(calls, 3);
  } finally {
    server.close();
  }
});
