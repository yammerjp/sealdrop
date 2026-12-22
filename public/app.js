// sealdrop のフォーム。値の封印はここ(ブラウザ)で行い、サーバーには暗号文だけを送る。
// 構成: 仕様(URL の query)→ state → render()。入力中は state だけ更新し、構造が変わるとき(行の追加・削除、送信、完了)だけ描き直す。
import { importSealingKey, sealValue } from '/seal.js';

const root = document.getElementById('app');
const q = new URLSearchParams(location.search);

// ---- 小道具
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k === 'class' ? 'class' : k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
let seq = 0;
const uid = (p) => `${p}-${++seq}`;
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const KEY_RE = /^[-._a-zA-Z0-9]+$/;

// ---- state。keys の仕様: a(手入力)/ b:gen(自動生成、24 バイト)/ c:gen32(32 バイト)
const newRow = (name = '', gen = false, bytes = 24, fixed = false) => ({ id: uid('k'), name, fixed, gen, bytes, value: '', multiline: false });
const state = {
  ns: q.get('ns') || '', // 空なら /api/target がサーバーの既定(許可リストの先頭)を返す
  name: q.get('name') || '',
  role: q.get('role') || q.get('name') || '',
  path: q.get('path') || '',
  roleFromUrl: q.has('role'),
  rows: (q.get('keys') || '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const [name, opt] = s.split(':');
    const m = /^gen(\d*)$/.exec(opt || '');
    return newRow(name, !!m, m?.[1] ? Math.min(Number(m[1]), 128) : 24, true);
  }),
  target: null, // /api/target の結果({exists, keys, path, ...} か {error})
  cert: null,
  phase: 'ready', // ready | busy | done
  errors: [], // [{ id?, msg }]
  result: null,
};
if (!state.rows.length) state.rows.push(newRow());

// ---- サーバーとのやり取り
async function loadCert() {
  const r = await fetch('/api/cert');
  if (!r.ok) throw new Error('公開鍵を取得できません。少し待ってからもう一度試してください');
  state.cert = await r.json();
  return state.cert;
}
let timer;
function loadTarget() {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    if (!state.name) { state.target = null; return paintTarget(); }
    const p = new URLSearchParams({ ns: state.ns, name: state.name, role: state.role || state.name });
    if (!state.ns) p.delete('ns');
    if (state.path) p.set('path', state.path);
    try {
      const r = await fetch('/api/target?' + p);
      const j = await r.json();
      state.target = r.ok ? j : { error: j.error };
      if (r.ok && !state.ns) state.ns = j.ns;
    } catch (e) {
      state.target = { error: '書き込み先を確認できません' };
    }
    paintTarget();
  }, 300);
}

// ---- 検証(送信時にまとめて)。エラーは概要(先頭)と各項目の両方に出す
function validate() {
  const errs = [];
  if (!state.name) errs.push({ id: 'f-name', msg: 'Secret の名前を入れてください(「書き込み先」の「変更する」から)' });
  if (state.name && !state.ns) errs.push({ id: 'f-ns', msg: 'namespace が決まっていません(書き込み先の確認を待ってください)' });
  if (!state.rows.length) errs.push({ id: 'add', msg: 'キーを 1 つ以上入れてください' });
  const seen = new Set();
  for (const r of state.rows) {
    const name = r.name.trim();
    if (!name) errs.push({ id: `${r.id}-name`, msg: 'キー名を入れてください' });
    else if (!KEY_RE.test(name)) errs.push({ id: `${r.id}-name`, msg: `キー名「${name}」には英数字と - _ . だけ使えます` });
    else if (seen.has(name)) errs.push({ id: `${r.id}-name`, msg: `キー名「${name}」が重複しています` });
    seen.add(name);
    if (!r.gen && !r.value.trim()) errs.push({ id: `${r.id}-value`, msg: `「${name || '(名前なし)'}」の値を入れてください` });
  }
  return errs;
}
const errOf = (id) => state.errors.find((e) => e.id === id)?.msg;

async function submit(ev) {
  ev.preventDefault();
  if (state.phase === 'busy') return;
  state.errors = validate();
  if (state.errors.length) return render({ focus: '#errors' });
  state.phase = 'busy';
  render();
  try {
    const cert = await loadCert(); // 毎回取り直す(鍵は約 30 日でローテーションする)
    const publicKey = await importSealingKey(b64(cert.spki));
    const keys = {};
    for (const r of state.rows) {
      const plain = r.gen ? hex(crypto.getRandomValues(new Uint8Array(r.bytes))) : r.multiline ? r.value : r.value.trim();
      keys[r.name.trim()] = await sealValue({ publicKey, namespace: state.ns, name: state.name, value: plain });
    }
    const res = await fetch('/api/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ns: state.ns, name: state.name, path: state.path || state.target?.path || '', keys, fingerprint: cert.fingerprint256 }),
    });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || `エラー (${res.status})`);
    state.result = j;
    state.phase = 'done';
    for (const r of state.rows) r.value = ''; // 値を残さない
    render({ focus: '#done h2' });
  } catch (e) {
    state.errors = [{ msg: e.message }];
    state.phase = 'ready';
    render({ focus: '#errors' });
  }
}

// ---- 描画
function header() {
  return h('header', {},
    h('h1', {}, 'sealdrop'),
    h('p', { class: 'lead' }, '秘密の値はこのブラウザの中で封印されます。サーバーには暗号文だけが届き、SealedSecret の PR になります。'),
    h('p', { class: 'trust', id: 'trust' }));
}
// 指紋の表示だけを更新する(公開鍵の取得が終わったときに、入力中のフォームを描き直さない)
function paintTrust() {
  const el = document.getElementById('trust');
  if (el) el.replaceChildren(...(state.cert ? ['封印に使う証明書(SHA-256): ', h('span', { class: 'mono' }, state.cert.fingerprint256)] : []));
}

function errorBox() {
  if (!state.errors.length) return h('div', { id: 'errors', hidden: true });
  return h('div', { id: 'errors', role: 'alert', tabindex: '-1' },
    h('h2', {}, `${state.errors.length} 件、確認してください`),
    h('ul', {}, state.errors.map((e) => h('li', {}, e.id ? h('a', { href: `#${e.id}`, onclick: (ev) => { ev.preventDefault(); document.getElementById(e.id)?.focus(); } }, e.msg) : e.msg))));
}

function keyRow(r) {
  const nameErr = errOf(`${r.id}-name`);
  const valueErr = errOf(`${r.id}-value`);
  const remove = h('button', { type: 'button', 'aria-label': `キー「${r.name || '(名前なし)'}」を削除`, onclick: () => { state.rows = state.rows.filter((x) => x !== r); render(); } }, '✕');

  // キー名: 仕様(URL)で決まっているものは文字として、追加した行は入力欄
  const nameField = r.fixed
    ? h('div', { class: 'label', id: `${r.id}-label` }, r.name)
    : h('div', {}, h('label', { for: `${r.id}-name` }, 'キー名'),
        h('input', { id: `${r.id}-name`, value: r.name, autocomplete: 'off', spellcheck: 'false', 'aria-invalid': nameErr ? 'true' : null, 'aria-describedby': nameErr ? `${r.id}-name-err` : null, oninput: (e) => (r.name = e.target.value) }),
        nameErr ? h('p', { class: 'err', id: `${r.id}-name-err` }, nameErr) : null);

  let body;
  if (r.gen) {
    body = h('p', { class: 'gen' }, `自動生成(${r.bytes} バイト)。ブラウザで作って封印するので、誰にも表示されません。`);
  } else {
    const id = `${r.id}-value`;
    const input = r.multiline
      ? h('textarea', { id, autocomplete: 'off', spellcheck: 'false' })
      : h('input', { id, type: 'password', autocomplete: 'off', spellcheck: 'false', 'data-1p-ignore': '', 'data-lpignore': 'true' });
    input.value = r.value;
    input.setAttribute('aria-describedby', [valueErr ? `${id}-err` : null, `${id}-count`].filter(Boolean).join(' '));
    if (valueErr) input.setAttribute('aria-invalid', 'true');
    if (!r.fixed) input.setAttribute('aria-label', `${r.name || '新しいキー'} の値`);
    const count = h('span', { id: `${id}-count` }, '');
    const upd = () => (count.textContent = r.value ? `${[...r.value].length} 文字 ・ ` : '');
    input.addEventListener('input', () => { r.value = input.value; upd(); });
    // 複数行を貼ると 1 行の欄では改行が消えてしまう(証明書や鍵が壊れる)ので、欄を複数行に切り替える
    input.addEventListener('paste', (e) => {
      const t = e.clipboardData?.getData('text') ?? '';
      if (!r.multiline && /[\r\n]./.test(t.replace(/[\r\n]+$/, ''))) { e.preventDefault(); r.multiline = true; r.value = t; render({ focus: `#${id}` }); }
    });
    upd();
    const toggle = r.multiline ? null : h('button', { type: 'button', 'aria-pressed': 'false', onclick: (e) => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      e.currentTarget.setAttribute('aria-pressed', String(show));
      e.currentTarget.textContent = show ? '隠す' : '表示';
    } }, '表示');
    body = h('div', {},
      h('div', { class: 'row' }, input, toggle),
      valueErr ? h('p', { class: 'err', id: `${id}-err` }, valueErr) : null,
      h('p', { class: 'hint' }, count, r.multiline ? '複数行の値です(そのまま封印します)。' : '前後の空白は取り除いて封印します。'));
  }
  return h('div', { class: 'key', role: 'group', 'aria-labelledby': r.fixed ? `${r.id}-label` : null },
    h('div', { class: 'row head' }, nameField, remove),
    r.fixed && !r.gen ? h('label', { for: `${r.id}-value`, class: 'label' }, '値') : null,
    body);
}

function targetFields() {
  const field = (id, label, key, extra = {}) => h('div', {}, h('label', { for: id }, label),
    h('input', { id, value: state[key], autocomplete: 'off', spellcheck: 'false', ...extra, oninput: (e) => { state[key] = e.target.value; if (key === 'name' && !state.roleFromUrl) state.role = e.target.value; loadTarget(); } }));
  return h('details', { open: !state.name || !!errOf('f-name') },
    h('summary', {}, '変更する'),
    h('div', {},
      h('div', {}, h('label', { for: 'f-ns' }, 'namespace'),
        h('select', { id: 'f-ns', onchange: (e) => { state.ns = e.target.value; loadTarget(); } }, (state.target?.namespaces || [state.ns]).map((n) => h('option', { value: n, selected: n === state.ns }, n)))),
      field('f-name', 'Secret の名前', 'name', errOf('f-name') ? { 'aria-invalid': 'true' } : {}),
      field('f-role', 'role(ファイルを置くディレクトリ名)', 'role'),
      field('f-path', 'ファイルのパス(空なら role と名前から決まる)', 'path', { placeholder: state.target?.path || '' })));
}

// namespace の選択肢を、サーバーの許可リストに合わせる(入力中のフォームは描き直さない)
function syncNs() {
  const sel = document.getElementById('f-ns');
  const list = state.target?.namespaces;
  if (!sel || !list) return;
  sel.replaceChildren(...list.map((n) => h('option', { value: n, selected: n === state.ns }, n)));
}

// 書き込み先の説明だけを描き直す(入力中に全体を描き直さない)
function paintTarget() {
  syncNs();
  const el = document.getElementById('target');
  if (!el) return;
  const t = state.target;
  const mode = !t ? 'unknown' : t.error ? 'error' : t.exists ? 'update' : 'create';
  el.dataset.mode = mode;
  el.replaceChildren(...(() => {
    if (!t) return [h('p', {}, 'Secret の名前を入れると、書き込み先を確認します。')];
    if (t.error) return [h('p', {}, t.error), h('button', { type: 'button', onclick: loadTarget }, '再確認')];
    const names = state.rows.map((r) => r.name.trim()).filter(Boolean);
    const rep = names.filter((n) => t.keys.includes(n));
    return [
      // 封印の宛先(この namespace/名前の Secret としてしか復号できない)を常に見せる。URL で別の宛先を仕込まれても気づけるように
      h('p', {}, '宛先の Secret: ', h('code', {}, `${state.ns}/${state.name}`)),
      h('p', {}, t.exists ? '既存のファイルを更新します。' : 'ファイルを新規作成します。', ' ', h('code', {}, t.path)),
      t.exists ? h('p', { class: 'hint' }, `既存のキー: ${t.keys.join(', ') || '(なし)'}。入力したキーだけ${rep.length ? `(${rep.join(', ')} は差し替え)` : ''}反映し、他のキーはそのまま残ります。`) : null,
      h('p', { class: 'hint' }, `PR の宛先: ${t.upstream}(${t.base})。マージするまで何も変わりません。`),
    ];
  })().filter(Boolean));
}

function formView() {
  const busy = state.phase === 'busy';
  return h('form', { novalidate: true, onsubmit: submit },
    h('section', { 'aria-labelledby': 'h-keys' },
      h('h2', { id: 'h-keys' }, '入れる値'),
      state.rows.map(keyRow),
      h('button', { type: 'button', id: 'add', onclick: () => { const r = newRow(); state.rows.push(r); render({ focus: `#${r.id}-name` }); } }, '＋ キーを追加')),
    h('section', { 'aria-labelledby': 'h-target' },
      h('h2', { id: 'h-target' }, '書き込み先'),
      h('div', { id: 'target', role: 'status' }),
      targetFields()),
    h('div', { class: 'actions' },
      h('button', { type: 'submit', class: 'primary', disabled: busy, 'aria-busy': busy ? 'true' : null }, busy ? '封印して PR を作っています…' : '封印して PR を作る')));
}

function doneView() {
  const r = state.result;
  return h('section', { id: 'done' },
    h('h2', { tabindex: '-1' }, '投函しました'),
    h('p', {}, '入力した値はこのページから消してあります。'),
    h('p', {}, h('a', { href: r.pr_url, target: '_blank', rel: 'noopener' }, `PR #${r.pr_number} を開く`), `(${r.summary})`),
    h('p', { class: 'label' }, 'このあと'),
    h('ol', {}, h('li', {}, 'PR の内容(ファイルが 1 つ、期待したキー名か)を確認してマージする。'), h('li', {}, 'GitOps(Argo CD / Flux など)が反映する。'), h('li', {}, 'この Secret を環境変数で読んでいる Pod は、再起動すると新しい値になる。')),
    h('button', { type: 'button', onclick: () => location.reload() }, 'もう 1 つ投函する'));
}

function render({ focus } = {}) {
  root.replaceChildren(header(), errorBox(), state.phase === 'done' ? doneView() : formView());
  paintTarget();
  paintTrust();
  if (focus) document.querySelector(focus)?.focus();
}

render();
loadCert().then(paintTrust, () => {}); // 指紋を見せるだけ。失敗は送信時に出す
loadTarget();
