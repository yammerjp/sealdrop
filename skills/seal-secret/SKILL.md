---
name: seal-secret
description: Kubernetes(GitOps)に新しい秘密(API キー・パスワード・トークン・webhook URL など)を SealedSecret として入れる、または既存の SealedSecret にキーを足す/差し替えるとき。秘密の値は会話に出さず、sealdrop(ブラウザで封印して PR になる Web アプリ)の URL を組み立てて user に渡す。「シークレットを作って」「キーを登録して」「sealed secret にして」などで使う。
---

<!--
  作者が実際に使っている skill から、環境に固有のもの(ホスト名・リポジトリ名・パス・namespace・Secret の名前の例)を置き換えたもの。
  使うときは「この環境」の値を自分のものに書き換えて、~/.claude/skills/seal-secret/ (または <repo>/.claude/skills/seal-secret/)に置く。
-->

# 秘密を入れる(sealdrop)

秘密の値を **会話・コマンド・ファイルに一切出さない**ために、値は user が sealdrop のフォームに入れる。
ブラウザの中で封印され、ボットが GitOps のリポジトリに PR を出す。あなた(LLM)の仕事は **準備と URL の組み立てだけ**。

## この環境(書き換える)

- sealdrop: `https://sealdrop.example.com`
- GitOps のリポジトリ: `org/manifests`(手元: `~/src/manifests`)
- 許可された namespace: `default`(sealdrop の `ALLOWED_NAMESPACES`)
- ファイルの置き場所: `manifests/<role>/<Secret名>-sealed-secret.yaml`(sealdrop の `PATH_TEMPLATE`)
- 反映するもの: Argo CD

## 手順

1. **何を入れるか決める**: どのアプリの、どの Secret の、どのキーか。値はユーザーに聞かない・書かせない(「値は後でフォームに入れてもらう」と伝える)。
   - 自動生成でよいもの(サービス間のトークン、署名鍵、cookie secret など、人間が値を知る必要のないもの)は `:gen`。外部サービスから発行した値(API キー、webhook URL、パスワード)は手入力。
2. **既存の慣習を確認する**: GitOps のリポジトリ(最新の `origin/main`)で `manifests/<role>/` を見る。
   - ファイル名は `<Secret名>-sealed-secret.yaml`。Secret 名はそのアプリの既存の名前(例: `my-app-api`, `my-app-secrets`)に合わせる。新規なら `<アプリ>-secrets` など、既存に倣う。
   - **既存ファイルがあるなら更新になる**(入力したキーだけ差し替え/追加。他のキーは暗号文のまま残る)。ファイルを開いて `spec.encryptedData` のキー名を確認する(値は暗号文なので読む必要はない)。
   - その Secret を使う側のマニフェスト(`secretKeyRef` の `name` / `key`)と **キー名を合わせる**。
3. **URL を組み立てる**(query は URL エンコード):
   `https://sealdrop.example.com/?ns=default&name=<Secret名>&role=<ロール>&keys=<k1>,<k2>:gen,<k3>:gen32`
   - `ns` は許可された namespace のみ。`path` は省略可(`manifests/<role>/<name>-sealed-secret.yaml` になる)。ずれるときだけ `path=` で指定。
   - `keys`: `名前` は手入力、`名前:gen` は自動生成(24 バイトの hex)、`名前:genN` は N バイト(最大 128)。
4. **user に渡す**: URL と、「何を入れるか」(キー名ごとに何の値か)を短く。例:
   - 「`webhook-url` に Slack の incoming webhook URL を入れてください。`token` は自動生成なので入力不要です。」
   - フォームに宛先の Secret と「新規作成/既存の更新」が出るので、想定と違えばそこで気づける、と添える。
5. **user が送信したら**: PR のリンクがフォームに出る。PR が出来たら内容を確認する(ファイルが 1 つ、期待したパス・キー名か)。マージは user に任せるか、頼まれたらマージする。
   マージ後は Argo CD が反映する(`kubectl describe secret <名前> -n <ns>` で存在とキー名だけ確認。**値は表示しない**: `-o jsonpath='{.data}'` や `base64 -d` は使わない)。
6. **反映後の仕上げ**: その Secret を環境変数で読む Pod は再起動が要る(`kubectl rollout restart deploy/<名前> -n <ns>`)。必要か user に確認して実行。

## してはいけないこと

- 秘密の値を user に会話で貼らせない。貼られたら、使わずに「sealdrop のフォームに入れてください」と案内する(貼られた値はすでに会話に残っているので、必要ならローテーションを提案する)。
- 値を `kubectl create secret --from-literal` / `kubeseal` / スクリプトの引数に載せて自分で封印しない(この skill の目的に反する)。
- PR を勝手にマージしない(user の指示があるときだけ)。心当たりのない PR は触らない。
- `sealed-secrets` の鍵(`kube-system` の `sealed-secrets-key*`)や既存の Secret の値を読まない。

## 補足

- sealdrop の PR はボットのフォークから出る。上流の `main` は PR をマージするまで変わらない。
- 封印は strict スコープ(名前と namespace に束縛)。**Secret の名前を後で変えると復号できなくなる**ので、PR を出す前に名前を確定する。
- 動かないとき: sealdrop の Pod のログ(`kubectl logs -n <sealdrop の ns> deploy/sealdrop`)。
