import { config } from './config.ts';

export class BadRequest extends Error {}

const NAME_RE = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/; // k8s の DNS サブドメイン名
const KEY_RE = /^[-._a-zA-Z0-9]{1,253}$/; // Secret のキー名
const PATH_RE = /^[A-Za-z0-9._/-]+-sealed-secret\.yaml$/;

export function checkNamespace(ns: unknown): string {
  if (typeof ns !== 'string' || !config.allowedNamespaces.includes(ns)) throw new BadRequest(`namespace は ${config.allowedNamespaces.join(' / ')} のみ許可されています`);
  return ns;
}

export function checkName(name: unknown): string {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new BadRequest('Secret の名前が不正です(小文字・数字・ハイフン・ドット)');
  return name;
}

export function checkKey(key: unknown): string {
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new BadRequest(`キー名が不正です: ${String(key).slice(0, 40)}`);
  return key;
}

export function checkPath(path: unknown): string {
  if (typeof path !== 'string' || path.length > 300 || !path.startsWith(config.pathPrefix) || !PATH_RE.test(path) || path.includes('..') || path.includes('//') || path.split('/').some((p) => p.startsWith('.'))) {
    throw new BadRequest(`ファイルのパスは ${config.pathPrefix} 以下の *-sealed-secret.yaml のみ許可されています`);
  }
  return path;
}

/**
 * 封印された値の形だけ確かめる(平文のまま送られてしまう事故を防ぐ)。
 * 形式: [2 バイト: RSA 暗号文の長さ][RSA 暗号文][AES-GCM 暗号文 + タグ16バイト]。RSA は 2048/3072/4096 ビット。
 */
export function checkSealed(value: unknown): string {
  if (typeof value !== 'string' || value.length > config.maxSealedBytes || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new BadRequest('封印された値の形式が不正です');
  const buf = Buffer.from(value, 'base64');
  const rsaLen = (buf[0] << 8) | buf[1];
  if (![256, 384, 512].includes(rsaLen) || buf.length < 2 + rsaLen + 16) throw new BadRequest('封印された値の形式が不正です(平文のまま送られた可能性)');
  return value;
}

export function defaultPath(role: string, name: string): string {
  return config.defaultPathTemplate.replace('{role}', role).replace('{name}', name);
}
