// npm run demo: モック(コントローラ + Forgejo)と sealdrop を一緒に起動する。クラスタも Forgejo も要らない。
import { spawn } from 'node:child_process';
import { startMock } from './mock.ts';

const port = Number(process.env.PORT ?? 8080);
const ns = 'default';
const mock = await startMock({ port: Number(process.env.MOCK_PORT ?? 18480), ns });
const app = spawn(process.execPath, ['src/server.ts'], {
  stdio: 'inherit',
  env: {
    ...process.env, PORT: String(port), REQUIRE_USER: '0',
    CONTROLLER_URL: mock.url, FORGEJO_URL: mock.url, FORGEJO_TOKEN: 'demo',
    UPSTREAM_REPO: 'demo/manifests', FORK_OWNER: 'sealdrop-bot', ALLOWED_NAMESPACES: ns,
  },
});
console.log(`\nデモ: http://127.0.0.1:${port}/?name=my-app&keys=password,session-secret:gen32`);
console.log(`更新の例: http://127.0.0.1:${port}/?name=existing-app&keys=api-key,webhook-url\n`);
const stop = () => { app.kill(); mock.close(); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
app.on('exit', (code) => { mock.close(); process.exit(code ?? 0); });
