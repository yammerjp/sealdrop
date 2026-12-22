const env = process.env;

const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

export const config = {
  port: Number(env.PORT ?? 8080),
  host: env.HOST ?? '127.0.0.1',
  // 認証は前段の認証プロキシ(oauth2-proxy など)に任せる。USER_HEADER(既定 X-Forwarded-Email)を信頼するので、本番では必ずプロキシ経由だけにする(NetworkPolicy)
  requireUser: env.REQUIRE_USER !== '0',
  userHeader: (env.USER_HEADER ?? 'x-forwarded-email').toLowerCase(),
  // 封印に使う公開証明書を配るコントローラ(sealed-secrets。既定は公式マニフェストの Service 名)
  controllerUrl: env.CONTROLLER_URL ?? 'http://sealed-secrets-controller.kube-system.svc:8080',
  // Forgejo。例: https://git.example.com(フォークの同期に Forgejo の sync_fork API を使う)
  forgejoUrl: (env.FORGEJO_URL ?? '').replace(/\/+$/, ''),
  // Forgejo のトークン。FORGEJO_TOKEN があればそれ。無く FORGEJO_STS_URL があれば、そこから短命のものを取る(forgejo.ts の forgejoToken)
  forgejoToken: env.FORGEJO_TOKEN ?? '',
  stsUrl: env.FORGEJO_STS_URL ?? '',
  stsTokenFile: env.FORGEJO_STS_TOKEN_FILE ?? '/var/run/secrets/tokens/forgejo-sts/token',
  // PR を出す先(owner/repo)と、ボットのフォークの持ち主。ボットは上流に書けない(フォークにだけ書いて、そこから PR を出す)
  upstream: env.UPSTREAM_REPO ?? '',
  baseBranch: env.BASE_BRANCH ?? 'main',
  forkOwner: env.FORK_OWNER ?? '',
  // 許可リスト。query で変えられるのは、この範囲の中だけ。先頭が既定の namespace
  allowedNamespaces: list(env.ALLOWED_NAMESPACES ?? 'default'),
  pathPrefix: env.PATH_PREFIX ?? 'manifests/',
  defaultPathTemplate: env.PATH_TEMPLATE ?? 'manifests/{role}/{name}-sealed-secret.yaml',
  maxKeys: 32,
  maxSealedBytes: 64 * 1024,
};

/** 起動時に必須の設定を確かめる */
export function checkConfig(): void {
  const missing = [
    ['FORGEJO_URL', config.forgejoUrl],
    ['UPSTREAM_REPO', config.upstream],
    ['FORK_OWNER', config.forkOwner],
    ['FORGEJO_TOKEN か FORGEJO_STS_URL', config.forgejoToken || config.stsUrl],
  ].filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new Error(`設定が足りません: ${missing.join(', ')}`);
  if (!/^[^/]+\/[^/]+$/.test(config.upstream)) throw new Error('UPSTREAM_REPO は owner/repo の形で指定してください');
  if (!config.allowedNamespaces.length) throw new Error('ALLOWED_NAMESPACES が空です');
  if (!config.pathPrefix.endsWith('/')) throw new Error('PATH_PREFIX は / で終えてください(例: manifests/)');
  if (!config.defaultPathTemplate.startsWith(config.pathPrefix)) throw new Error('PATH_TEMPLATE は PATH_PREFIX の下にしてください');
}
