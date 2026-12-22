// Browser-portable sealed-secrets sealer (WebCrypto only). Strict scope by default.
// Layout (pkg/crypto/crypto.go HybridEncrypt): u16BE(len(rsaCt)) || rsaCt || AES-256-GCM(ct||tag), nonce = 12 zero bytes.
const enc = new TextEncoder();

function toBase64(bytes) {
  const tbl = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
    out += tbl[a >> 2] + tbl[((a & 3) << 4) | ((b ?? 0) >> 4)];
    out += b === undefined ? '=' : tbl[((b & 15) << 2) | ((c ?? 0) >> 6)];
    out += c === undefined ? '=' : tbl[c & 63];
  }
  return out;
}

export function sealLabel({ namespace, name, scope = 'strict' }) {
  if (scope === 'cluster-wide') return new Uint8Array(0);
  if (scope === 'namespace-wide') return enc.encode(namespace);
  return enc.encode(`${namespace}/${name}`);
}

export async function importSealingKey(spkiDer) {
  return crypto.subtle.importKey('spki', spkiDer, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
}

export async function sealValue({ spkiDer, namespace, name, value, scope = 'strict', publicKey }) {
  const pt = typeof value === 'string' ? enc.encode(value) : value;
  const pub = publicKey ?? await importSealingKey(spkiDer);
  const sessionKeyRaw = crypto.getRandomValues(new Uint8Array(32));
  const aesKey = await crypto.subtle.importKey('raw', sessionKeyRaw, { name: 'AES-GCM' }, false, ['encrypt']);
  const rsaCt = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'RSA-OAEP', label: sealLabel({ namespace, name, scope }) }, pub, sessionKeyRaw));
  // Controller decrypts with a zero nonce (session key is single-use), so we must use zero nonce too.
  const aesCt = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: new Uint8Array(12) }, aesKey, pt));
  const out = new Uint8Array(2 + rsaCt.length + aesCt.length);
  out[0] = rsaCt.length >> 8; out[1] = rsaCt.length & 255;
  out.set(rsaCt, 2);
  out.set(aesCt, 2 + rsaCt.length);
  return toBase64(out);
}
