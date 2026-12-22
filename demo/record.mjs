// README の動画を撮る: npm run demo を起動した状態で、ブラウザを操作して録画する(Playwright の録画 = webm)。
//   npm run demo &   # 別の端末で
//   CHROMIUM_PATH=... node demo/record.mjs [出力ディレクトリ]   # → <dir>/*.webm
import { chromium } from 'playwright-core';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = process.env.DEMO_URL ?? 'http://127.0.0.1:8080';
const out = process.argv[2] ?? 'demo/video';
const size = { width: 720, height: 900 };

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
const ctx = await browser.newContext({ viewport: size, deviceScaleFactor: 1, locale: 'ja-JP', colorScheme: 'light', recordVideo: { dir: out, size } });
const page = await ctx.newPage();

// 1. AI やスクリプトが組み立てた URL を開く: パスワードは手入力、セッションの秘密は自動生成
await page.goto(`${BASE}/?name=my-app&keys=password,session-secret:gen32`);
await page.waitForSelector('#target[data-mode="create"]');
await page.waitForSelector('#trust .mono');
await sleep(1500);
await page.click('input[type=password]');
await page.keyboard.type('correct-horse-battery-staple', { delay: 60 });
await sleep(600);
await page.click('button[aria-pressed]'); // 表示して確かめる
await sleep(1200);
await page.click('button[aria-pressed]');
await sleep(600);
await page.click('button.primary');
await page.waitForSelector('#done a');
await sleep(1800);

// 2. PR を開く(モックの Forgejo。デモなので復号した値も見せる)
// 録画を 1 本にするため、同じタブで開く(画面では新しいタブで開く)
await page.goto(await page.getAttribute('#done a', 'href'));
await sleep(1500);
await page.mouse.wheel(0, 500);
await sleep(1500);
await page.mouse.wheel(0, 700);
await sleep(2500);

// 3. 既存の SealedSecret に、キーを 1 つ足す(他のキーは暗号文のまま)
await page.goto(`${BASE}/?name=existing-app&keys=webhook-url`);
await page.waitForSelector('#target[data-mode="update"]');
await sleep(1800);
await page.click('input[type=password]');
await page.keyboard.type('https://hooks.example.com/T000/B000/XXXX', { delay: 40 });
await sleep(600);
await page.click('button.primary');
await page.waitForSelector('#done a');
await sleep(2500);

await ctx.close();
await browser.close();
console.log(`録画: ${out}/`);
