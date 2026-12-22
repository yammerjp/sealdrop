// SealedSecret の YAML を作る / 既存のものにキーをマージする。値は封印済み(暗号文)のみ扱う。
import { Document, isMap, parseDocument } from 'yaml';
import { BadRequest } from './validate.ts';

export type Sealed = Record<string, string>;

export function build(ns: string, name: string, sealed: Sealed): string {
  const doc = new Document({
    apiVersion: 'bitnami.com/v1alpha1',
    kind: 'SealedSecret',
    metadata: { name, namespace: ns },
    spec: {
      encryptedData: sealed,
      template: { metadata: { name, namespace: ns } },
    },
  });
  return '---\n' + doc.toString({ lineWidth: 0 });
}

/** 既存ファイルの encryptedData に、入力したキーだけを差し替え/追加する。他のキーと体裁はそのまま */
export function merge(existing: string, ns: string, name: string, sealed: Sealed): { yaml: string; replaced: string[]; added: string[] } {
  const doc = parseDocument(existing);
  if (doc.errors.length) throw new BadRequest('既存ファイルを YAML として読めません');
  const j = doc.toJS() as any;
  if (j?.kind !== 'SealedSecret' || j?.metadata?.name !== name || j?.metadata?.namespace !== ns) throw new BadRequest('既存ファイルが、同じ名前・namespace の SealedSecret ではありません');
  const ann = j.metadata?.annotations ?? {};
  const tann = j.spec?.template?.metadata?.annotations ?? {};
  if (Object.keys({ ...ann, ...tann }).some((k) => k.startsWith('sealedsecrets.bitnami.com/') && /wide/.test(k))) throw new BadRequest('namespace-wide / cluster-wide スコープの SealedSecret には対応していません(strict のみ)');
  const data = doc.getIn(['spec', 'encryptedData'], true);
  if (!isMap(data)) throw new BadRequest('既存ファイルに spec.encryptedData がありません');
  const replaced: string[] = [];
  const added: string[] = [];
  for (const [k, v] of Object.entries(sealed)) {
    (data.has(k) ? replaced : added).push(k);
    data.set(k, v);
  }
  return { yaml: doc.toString({ lineWidth: 0 }), replaced, added };
}

/** 表示用: 既存ファイルのキー名(値は読まない) */
export function existingKeys(existing: string): string[] {
  const doc = parseDocument(existing);
  const data = doc.getIn(['spec', 'encryptedData'], true);
  return isMap(data) ? data.items.map((p) => String((p.key as any)?.value ?? p.key)) : [];
}
