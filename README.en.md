# sealdrop

A small web app: you **seal** a secret in your browser ([sealed-secrets](https://github.com/bitnami-labs/sealed-secrets) format) and **drop** it, and it becomes a **pull request** that adds or updates a `SealedSecret` in your GitOps repository on [Forgejo](https://forgejo.org/).
The plaintext never leaves your browser: not to the server, not to an AI agent, not to logs.

The typical flow: an AI agent or a script builds a URL such as `https://sealdrop.example.com/?ns=app&name=foo&keys=password,token:gen32`. You open it, type the values (or let the browser generate them), and get a PR to review and merge.

![demo](docs/demo.gif)

## Try it (no cluster, no Forgejo)

```bash
npm ci
npm run demo   # → http://127.0.0.1:8080/?name=my-app&keys=password,session-secret:gen32
```

`demo/mock.ts` imitates the sealed-secrets controller and the Forgejo API (requires `openssl`). Because it is a demo, the mock PR page decrypts the values with the mock key to show that sealing works.

## Use it with an AI agent

This is where it shines: letting an AI agent such as Claude Code add a secret, without you pasting the value into the chat.
[`skills/seal-secret/SKILL.md`](skills/seal-secret/SKILL.md) is the Claude Code skill the author actually uses, with environment-specific names replaced (written in Japanese; Claude reads it fine). Edit the "この環境" (your environment) section and put it in `~/.claude/skills/`.

> **You**: Add our Slack webhook to foo, and an internal API token too.
>
> **AI**: `foo-secrets` lives in `manifests/foo/`, and the Deployment reads `SLACK_WEBHOOK_URL` from its `slack-webhook-url` key. I won't handle the values, so please use this link:
> https://sealdrop.example.com/?ns=default&name=foo-secrets&role=foo&keys=slack-webhook-url,internal-token:gen32
> - `slack-webhook-url`: paste the Slack Incoming Webhook URL
> - `internal-token`: generated in your browser, nothing to type
>
> **You**: Done.
>
> **AI**: PR #42 looks right: one file, the expected keys. Shall I restart `deploy/foo` after you merge it?

The agent only ever sees key names, ciphertext and the PR.

## How it works

- **Sealing happens in the browser** (`public/seal.js`, WebCrypto only). It uses the same format as kubeseal: `u16BE(len) || RSA-OAEP(SHA-256, label)(AES key) || AES-256-GCM(plaintext)`, strict scope (`namespace/name`).
- **The server only sees ciphertext.** It checks the shape (it rejects plaintext sent by mistake) and enforces allow-lists (namespaces, path prefix). It builds the YAML and opens the PR. It computes the certificate fingerprint written into the PR itself. The browser still runs JavaScript that this server delivers, so you have to trust the server image.
- **The bot cannot write upstream.** The bot user has read-only access to the upstream repository. It pushes to its own fork and opens a PR from there.
- **Authentication** is delegated to a reverse proxy (for example oauth2-proxy). The proxy must always overwrite `USER_HEADER` (default `X-Forwarded-Email`). Make the app reachable only through the proxy, for example with a NetworkPolicy.

## Configuration

Required: `FORGEJO_URL`, `UPSTREAM_REPO` (`owner/repo`), `FORK_OWNER`, and either `FORGEJO_TOKEN` or `FORGEJO_STS_URL`.
For the full list see the table in [README.md](README.md) (in Japanese).

## License

MIT
