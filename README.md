# sealdrop

秘密をブラウザで封印([sealed-secrets](https://github.com/bitnami-labs/sealed-secrets))して**投函**すると、SealedSecret の **PR** になる小さな Web アプリ。
秘密の値は、あなたのブラウザの外には平文で出ない(サーバーにも、AI エージェントにも、ログにも)。

```
(AI/スクリプトが URL を組み立てる)         あなた                       ブラウザ(WebCrypto)           sealdrop            Forgejo
https://sealdrop…/?ns=app&name=foo  ─▶  ログイン ─▶ 値を入力 or 自動生成 ─▶ 封印(RSA-OAEP + AES-GCM) ─▶ 暗号文だけ ─▶ フォークにブランチ → PR
&role=foo&keys=password,token:gen32                                                                  ▲ ボットは上流に書けない
```

GitOps(Argo CD / Flux など)で SealedSecret を管理している Kubernetes クラスタと、Forgejo(または Gitea 互換の API)にあるマニフェストのリポジトリを前提にする。

## 使い方

URL の query で初期値を渡す(フォームで直せる):

| query | 意味 |
|---|---|
| `ns` | namespace(許可リスト: `ALLOWED_NAMESPACES`。省略すると先頭のもの) |
| `name` | Secret の名前 |
| `role` | ファイルの置き場所を決める名前(既定は `name`)。`PATH_TEMPLATE` の `{role}` に入る |
| `path` | ファイルのパスを直接指定(`PATH_PREFIX` 以下の `*-sealed-secret.yaml` のみ) |
| `keys` | キー名の列。`a,b:gen,c:gen32` — `:gen` は自動生成(既定 24 バイトの hex、`:genN` で N バイト、最大 128) |

ファイルが既にあれば**更新**になり、入力したキーだけ差し替え/追加される(他のキーは暗号文のまま残る)。
PR をマージすると GitOps が反映する。**この Secret を読んでいる Pod は再起動が要る**(PR の説明にも書く)。

## 仕組み

- **封印はブラウザ**(`public/seal.js`、WebCrypto のみ): sealed-secrets コントローラの公開鍵(`/v1/cert.pem`。サーバーが SPKI に変換して中継)で、
  strict スコープ(`namespace/name` をラベルに束縛)で封印する。出力は kubeseal と同じ形式
  `u16BE(RSA 暗号文の長さ) || RSA-OAEP(SHA-256, label)(AES 鍵) || AES-256-GCM(平文)`(nonce はゼロ。セッション鍵が使い捨てのため)。
  公開鍵は毎回取り直す(コントローラは既定で約 30 日ごとに鍵を更新する)。ページに証明書の SHA-256 指紋を出し、PR の説明にも残す。
- **サーバーは平文を受け取らない**: 受け取るのは暗号文だけ。形も検査する(平文が誤って送られたら拒否)。許可リスト(namespace・パス)、YAML の組み立て、Forgejo の API 呼び出しだけをする。
- **ボットは上流に書けない**: Forgejo のボット用ユーザー(`FORK_OWNER`)は上流のリポジトリに **読み取りだけ**。自分のフォークにブランチを切って、そこから PR を出す。
  `main` を保護しなくても、ボットのトークンが漏れても、上流の `main` は書き換えられない(PR をマージするまで何も起きない)。
- **認証**: 前段の認証プロキシ(oauth2-proxy など。許可したユーザーだけ通す)。`X-Forwarded-Email` を信頼するので、NetworkPolicy でプロキシからだけ到達できるようにする。
  CSRF 対策に Origin 検査 + JSON のみ。CSP は `script-src 'self'`(外部・インラインのスクリプトなし)。

## 設定(環境変数)

| 変数 | 既定 | 意味 |
|---|---|---|
| `FORGEJO_URL` | (必須) | Forgejo の URL。例 `https://git.example.com` |
| `UPSTREAM_REPO` | (必須) | PR を出す先。`owner/repo` |
| `FORK_OWNER` | (必須) | ボット用ユーザー。`<FORK_OWNER>/<repo>` にフォークを作っておく |
| `FORGEJO_TOKEN` | | ボットのトークン(スコープ `write:repository`) |
| `FORGEJO_STS_URL` / `FORGEJO_STS_TOKEN_FILE` | | 任意。`FORGEJO_TOKEN` の代わりに、ServiceAccount token と引き換えに短命のトークンを返す仲介から取る(`POST {URL}/token` → `{token, expires_in}`) |
| `BASE_BRANCH` | `main` | PR の宛先のブランチ |
| `CONTROLLER_URL` | `http://sealed-secrets-controller.kube-system.svc:8080` | sealed-secrets コントローラ |
| `ALLOWED_NAMESPACES` | `default` | 許可する namespace(カンマ区切り。先頭が既定) |
| `PATH_PREFIX` | `manifests/` | 書き込みを許すパスの接頭辞 |
| `PATH_TEMPLATE` | `manifests/{role}/{name}-sealed-secret.yaml` | `path` を省いたときのファイルのパス |
| `REQUIRE_USER` | `1` | `0` で `X-Forwarded-Email` を要求しない(ローカル用) |
| `HOST` / `PORT` | `127.0.0.1` / `8080` | 待ち受け(コンテナでは `0.0.0.0`) |

## 画面の設計

- **構成**: 「入れる値」(主役)→「書き込み先」(新規/更新・PR の宛先を一文で。ns・名前・role・パスは `変更する` の中)→ 送信。完了するとフォームごと置き換わる(二重投函できない)。
- **基準**: WCAG 2.2 AA(ラベルは `for`/`id` で結ぶ、エラーは概要+各項目に出して概要へフォーカス、タップ領域 44px、フォーカスが固定の送信バーに隠れない)。
- **秘密の入力**: `type=password` + 表示切替、貼り付けは許可、文字数を表示(値は見せずに貼り間違いに気づける)、前後の空白は取り除く。
  複数行(証明書・鍵)を貼ると欄が複数行に切り替わり、改行を保つ。パスワードマネージャーの保存提案は抑える。
- **実装の方針**: フレームワークなし、状態は 1 つのオブジェクト、描画は `render()`(入力中は描き直さず、構造が変わるときだけ)。
  ライト/ダークは `color-scheme` + `light-dark()` のトークン。`style` 属性は使わない(CSP の `style-src 'self'`)。
- **自動検査**: e2e で axe(WCAG 2.x A/AA + best-practice)を各状態で実行、CSP 違反と画面の `null/undefined` もチェックする。
  自動検査で見つかるのは一部なので、キーボードだけの操作とスクリーンリーダーでの確認は手動。

## 開発

Node 24 の型除去でそのまま動く(ビルド工程なし)。

```bash
npm ci
npm test            # 単体テスト(検証・YAML・マージ・seal.js の形式)
npm run typecheck
kubectl port-forward -n kube-system svc/sealed-secrets-controller 18480:8080 &
REQUIRE_USER=0 CONTROLLER_URL=http://127.0.0.1:18480 FORGEJO_URL=https://git.example.com \
  UPSTREAM_REPO=org/manifests FORK_OWNER=sealdrop-bot FORGEJO_TOKEN=... npm start
```

実物に対する end-to-end(テスト用リポジトリ `<E2E_ORG>/sealdrop-e2e` を使い回し、PR・ブランチ・種のファイルは毎回消す。ブラウザ → PR → 実クラスタで復号まで):

```bash
FORGEJO_URL=https://git.example.com E2E_ORG=myorg BOT_USER=sealdrop-bot \
  ADMIN_TOKEN_FILE=... BOT_TOKEN_FILE=... CHROMIUM_PATH=... node test/e2e.mjs
```

## 注意

- 暗号文は検証できないので、PR は心当たりのあるものだけマージする。
- strict スコープのみ対応(namespace-wide / cluster-wide の既存ファイルのマージは拒否)。
- 値が空の自動生成キーは「表示しない」: 作られた値を人間が見る手段はない(クラスタの Secret から読む)。
