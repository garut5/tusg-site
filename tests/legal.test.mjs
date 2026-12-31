import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, sha256 } from '../scripts/build-legal.mjs';
import { CONSENT_TEXTS, PRIVACY_VERSION, PRIVACY_VERSIONS, REVISED_ON, REVISION_2026_12 } from '../functions/_legal.js';

/**
 * 規約・ポリシーの文と、実物（画面・コード）が食い違ったら落ちるテスト。
 * 落ちたら、直すのは文かコードのどちらか正しくないほう。期待値を合わせて通さないこと。
 */
const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(join(root, p), 'utf8');
const walk = (dir, re) =>
  readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(`${dir}/${e.name}`, re) : re.test(e.name) ? [`${dir}/${e.name}`] : []);
const HTML = walk('public', /\.html$/);
const DOCS = ['privacy', 'compliance', 'policies', '2026-12-revision', '2026-12-inquiry-storage'].map((n) => `legal/${n}.md`);
const textOf = (h) => h.replace(/<[^>]+>/g, '').replace(/\s+/g, '');

test('公開のページが、legal/ の文と日付から作ったものと同じ（作り直し忘れ・手直し）', () => {
  const { pages } = build();
  for (const { file, html } of pages) {
    assert.ok(existsSync(join(root, file)), `${file} が無い。npm run legal:build を流す`);
    assert.ok(read(file) === html, `${file} が作ったものと違う。legal/ を直して npm run legal:build を流す`);
  }
});

test('版の定数・本文の指紋・版ごとの固定のページがそろっている', () => {
  const { hashes } = build();
  assert.equal(PRIVACY_VERSION, REVISED_ON);
  for (const [v, h] of Object.entries(hashes)) {
    assert.equal(PRIVACY_VERSIONS[v], h, `版 ${v} の本文が変わっている。公開した後なら新しい版にする`);
  }
  for (const v of Object.keys(PRIVACY_VERSIONS)) {
    const f = `public/policies/privacy-${v}.html`;
    assert.ok(existsSync(join(root, f)), `${f} が無い（公開した版は消さない）`);
    assert.match(read(f), /<meta name="robots" content="noindex,follow">/);
    assert.ok(read('public/policies.html').includes(`/policies/privacy-${v}"`), `/policies から ${v} の版へ行けない`);
  }
  const fixed = walk('public/policies', /^privacy-/).map((f) => f.match(/privacy-(.+)\.html/)[1]).sort();
  assert.deepEqual(fixed, Object.keys(PRIVACY_VERSIONS).sort(), '_legal.js に無い版のページがある');
  const [y, m, d] = REVISED_ON.split('-').map(Number);
  assert.ok(textOf(read('public/privacy.html')).includes(`改定日：${y}年${m}月${d}日`));
});

test('公開した版は、固定のページの本文が全部、指紋どおり（次の改定の後も、古い版の書き換えを見つける）', () => {
  for (const [v, h] of Object.entries(PRIVACY_VERSIONS)) {
    const m = /<main id="main" tabindex="-1">\n([\s\S]*)<\/main>/.exec(read(`public/policies/privacy-${v}.html`));
    assert.ok(m, `${v} の版に本文が無い`);
    // 過去の版の上に足した断りは、当時の本文ではないので除く
    const body = m[1].replace(/^<section class="section legal-past">.*<\/section>\n/, '');
    assert.equal(sha256(body), h, `版 ${v} の固定のページが書き換わっている。元に戻し、変えるなら新しい版にする`);
  }
});

// 公開した版の指紋。_legal.js とは別にここにも持つ（_legal.js の値ごと書き換えても見つける）。
// 足すだけにし、ある行は直さない。次の改定で REVISED_ON を進めるとき、公開した版をここに足す。
const PUBLISHED = {
  '2026-12-24': '0cfae9338f37654f6697e562a8c2c9eb6190dc9fc054ba33f0f0db4dca51dbcb',
  '2026-06-30': '45abf847f08b1b363657105a8c2b40fd23f337d894d6564d587326cc36ab5081',
  '2026-12-23': '59076339b377e8b5f4c42204479b72df5549268228158358f4e3eebdda99db08',
};
test('公開済みの版の指紋が、公開したときのまま。いまの版は、公開済みの版より後の日', () => {
  for (const [v, h] of Object.entries(PUBLISHED)) {
    assert.equal(PRIVACY_VERSIONS[v], h, `公開済みの版 ${v} の指紋が変わっている。元に戻し、REVISED_ON を新しい日にする`);
  }
  for (const v of Object.keys(PRIVACY_VERSIONS)) {
    if (v !== REVISED_ON) assert.ok(v in PUBLISHED, `過去の版 ${v} を PUBLISHED に足す`);
  }
  assert.ok(REVISED_ON > REVISION_2026_12, `REVISED_ON は ${REVISION_2026_12} より後の日にする`);
});

test('出す日を直す手順（_legal.js の説明）：公開済みの日では止まり、後の日なら作れて、公開済みの版は変わらない', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tusg-legal-'));
  try {
    for (const d of ['legal', 'functions', 'scripts', 'public', 'package.json']) cpSync(join(root, d), join(dir, d), { recursive: true });
    const at = (p) => join(dir, p);
    const legal = read('functions/_legal.js');
    const run = () => spawnSync(process.execPath, [at('scripts/build-legal.mjs')], { encoding: 'utf8' });
    const setDay = (day) => legal.replace(/(REVISED_ON = ")[^"]*/, `$1${day}`);
    const row = new RegExp(`  "${REVISED_ON}": "[0-9a-f]{64}",\n`);
    assert.match(legal, row);
    const page = `public/policies/privacy-${REVISION_2026_12}.html`;
    rmSync(at(`public/policies/privacy-${REVISED_ON}.html`));

    // 公開済みの版と同じ日。指紋を新しい文の値に直しても、日で止まる
    writeFileSync(at('functions/_legal.js'), setDay(REVISION_2026_12).replace(row, ''));
    const same = run();
    assert.equal(same.status, 1);
    assert.match(same.stderr, /公開済みの版（[\d-]+）より後の日にする/);
    assert.equal(readFileSync(at(page), 'utf8'), read(page));

    // 後の日。1度止まって指紋が出る → その値に直すと作れる
    const later = '2099-01-02';
    const moved = setDay(later).replace(row, (r) => r.replace(REVISED_ON, later));
    writeFileSync(at('functions/_legal.js'), moved);
    const first = run();
    assert.equal(first.status, 1);
    const shown = new RegExp(`"${later}": "([0-9a-f]{64})"`).exec(first.stderr);
    assert.ok(shown, '直す指紋が画面に出ない');
    writeFileSync(at('functions/_legal.js'), moved.replace(new RegExp(`("${later}": ")[0-9a-f]{64}`), `$1${shown[1]}`));
    assert.equal(run().status, 0);
    assert.ok(existsSync(at(`public/policies/privacy-${later}.html`)));
    assert.equal(readFileSync(at(page), 'utf8'), read(page), '公開済みの版のページが変わった');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('置き字・書きかけの印が残っていない', () => {
  for (const f of build().pages.map((p) => p.file)) {
    assert.doesNotMatch(read(f), /\{\{|\}\}|%%|TODO|準備中/, f);
  }
});

test('ポリシーに要る項目がある', () => {
  const t = textOf(read('public/privacy.html'));
  for (const s of ['合同会社TUSG', '大阪府大阪市中央区南船場3丁目2番22号', '代表社員坂本豪', '利用目的', '第三者への提供',
    '安全管理のために講じている措置', '開示等の請求', 'info@tusg.co.jp', '外国の制度', '各事業者が講じる措置']) {
    assert.ok(t.includes(s), `プライバシーポリシーに「${s}」が無い`);
  }
  for (const f of DOCS) assert.doesNotMatch(read(f), /info@tusg\.site/, f);
});

test('使わない言葉が入っていない', () => {
  const NG = ['原則として', '一切', 'いかなる', '当社の判断により', '法律上許される限り', '予告なく'];
  const bad = DOCS.flatMap((f) => NG.filter((w) => read(f).includes(w)).map((w) => `${f}: ${w}`));
  assert.deepEqual(bad, []);
});

test('規約・ポリシーに金額を直に書いていない（書くなら、料金の正本と照らすテストを先に足す）', () => {
  for (const f of DOCS) assert.doesNotMatch(read(f), /[0-9０-９][0-9０-９,，]*\s*(円|％|%)/, f);
});

// public/ が読み込む外部のホスト → ポリシー第6項に出ているはずの名前
const EXTERNAL = {
  'fonts.googleapis.com': 'Google Fonts',
  'fonts.gstatic.com': 'Google Fonts',
  'www.google.com': 'Google マップ',
  'images.unsplash.com': 'Unsplash Inc.',
};
test('ページが読み込む外部の送り先が、全部ポリシーの第6項にある', () => {
  const sec = read('legal/privacy.md').split('## 6. ')[1].split('\n## ')[0];
  const found = new Map();
  for (const f of walk('public', /\.(html|css|js)$/)) {
    const s = read(f);
    const urls = [
      ...s.matchAll(/<(?:script|img|iframe|source|video|audio|embed)\b[^>]*?\b(?:src|srcset)="(https?:\/\/[^"]+)"/gs),
      ...s.matchAll(/<link\b(?![^>]*rel="canonical")[^>]*?href="(https?:\/\/[^"]+)"/gs),
      ...s.matchAll(/url\(['"]?(https?:\/\/[^)'"]+)/g),
      ...s.matchAll(/(?:fetch|import|sendBeacon)\(\s*['"`](https?:\/\/[^'"`]+)/g),
    ];
    for (const m of urls) found.set(new URL(m[1]).host, f);
  }
  assert.ok(found.size >= 4, '読み先を間違えている（外部の読み込みが見つからない）');
  for (const [host, f] of found) {
    if (host === 'tusg.co.jp') continue;
    assert.ok(EXTERNAL[host], `${f} が ${host} を読み込んでいる。ポリシー第6項に足してから、ここに足す`);
    assert.ok(sec.includes(EXTERNAL[host]), `ポリシー第6項に ${EXTERNAL[host]} が無い`);
  }
  assert.ok(sec.includes('Stripe'));
});

// functions/ が送る先 → ポリシー第3項の名前。null は、お客様の情報を送らないもの（理由つき）
const SENDS = {
  'api.resend.com': 'Plus Five Five, Inc.（Resend）',
  'api.stripe.com': 'ストライプジャパン株式会社',
  'graph.instagram.com': null, // 当社の SNS への投稿だけ
  'graph.threads.net': null, // 同上
  'dashboard.stripe.com': null, // 本部あてのメールに書くリンクだけ（送信ではない）
  'tusgreach.cloudflareaccess.com': null, // 社内の管理画面の認証の鍵を取りに行くだけ
};
test('サーバーがお客様の情報を送る先が、全部ポリシーの第3項にある', () => {
  const sec = read('legal/privacy.md').split('## 3. ')[1].split('\n## ')[0];
  const OWN = new Set(['tusg.co.jp', 'www.tusg.co.jp', 'tusg.site', 'www.tusg.site', 'tusg-site.pages.dev']);
  const seen = new Set();
  for (const f of walk('functions', /\.js$/)) {
    // コメントの中の住所は数えない
    const code = read(f).replace(/^\s*(\/\/|\*).*$/gm, '').replace(/([^:"'`])\/\/.*$/gm, '$1');
    for (const m of code.matchAll(/https:\/\/([a-z0-9.-]+)/g)) {
      const host = m[1];
      if (OWN.has(host)) continue;
      seen.add(host);
      assert.ok(host in SENDS, `${f} が ${host} へ送っている。お客様の情報ならポリシー第3項に足す`);
      if (SENDS[host]) assert.ok(sec.includes(SENDS[host]), `ポリシー第3項に ${SENDS[host]} が無い`);
    }
  }
  assert.ok(seen.has('api.resend.com') && seen.has('api.stripe.com'), '読み先を間違えている');
});

// D1 の表 → ポリシー第3項の Cloudflare の行にあるはずの言葉
const STORED = {
  consents: '同意の記録', site_inquiries: 'お問い合わせと30秒無料診断の内容', pay_forward_inquiries: '見積の依頼',
  customers: '申込みと契約の情報', subscriptions: '申込みと契約の情報', payments: '申込みと契約の情報', customer_quotes: '申込みと契約の情報',
  stripe_events: '申込みと契約の情報',
  // 以下は、お客様の情報を入れない表
  services: null, service_costs: null, cost_assumptions: null, pricing_rules: null, admin_audit_logs: null,
};
test('サーバーがデータベースに残すお客様の情報が、全部ポリシーの第3項の Cloudflare の行にある', () => {
  const row = read('legal/privacy.md').split('\n').find((l) => l.startsWith('| Cloudflare, Inc. |'));
  const seen = new Set();
  for (const f of walk('functions', /\.js$/)) {
    for (const [, table] of read(f).matchAll(/INSERT (?:OR \w+ )?INTO\s+([a-z_]+)/g)) {
      seen.add(table);
      assert.ok(table in STORED, `${f} が ${table} に書いている。お客様の情報ならポリシー第3項に足してから、ここに足す`);
      if (STORED[table]) assert.ok(row.includes(STORED[table]), `ポリシー第3項の Cloudflare の行に「${STORED[table]}」が無い（${f} → ${table}）`);
    }
  }
  assert.ok(seen.has('consents') && seen.has('site_inquiries'), '読み先を間違えている');
});

test('公開した改定のお知らせは、公開した日のまま（次の改定で日付が動かない）', () => {
  const [y, m, d] = '2026-12-23'.split('-').map(Number);
  assert.ok(textOf(read('public/policies/2026-12-revision.html')).includes(`${y}年${m}月${d}日合同会社TUSG`));
  assert.match(read('public/sitemap.xml'), /policies\/2026-12-revision<\/loc><lastmod>2026-12-23</);
  assert.ok(read('public/sitemap.xml').includes(`compliance.html</loc><lastmod>${REVISED_ON}</lastmod>`));
});

test('ページの中のリンクの行き先がある（住所と #の印）', () => {
  const redirects = new Set(read('public/_redirects').split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((x) => x?.startsWith('/')));
  const fileOf = (p) => {
    if (p === '/' || p === '') return 'public/index.html';
    const b = `public${p.replace(/\/$/, '')}`;
    return [b, `${b}.html`, `${b}/index.html`].find((x) => /\.[a-z0-9]+$/.test(x) && existsSync(join(root, x)));
  };
  // 画面に「（準備中）」と出しているリンク（その組み合わせだけ許す）
  const PENDING = new Set(['terms', 'tokutei', 'refund'].map((x) => `public/pay-forward.html → /pay-forward/${x}.html`));
  assert.equal(read('public/pay-forward.html').split('（準備中）').length - 1, PENDING.size);
  const bad = [];
  for (const f of HTML) {
    for (const m of read(f).matchAll(/<a\b[^>]*?href="(?:https:\/\/tusg\.co\.jp)?(\/[^"]*)"/g)) {
      const u = new URL(m[1], 'https://tusg.co.jp');
      if (redirects.has(u.pathname)) continue;
      const t = fileOf(u.pathname);
      if (!t && PENDING.has(`${f} → ${m[1]}`)) continue;
      if (!t) bad.push(`${f} → ${m[1]}`);
      else if (u.hash && t.endsWith('.html') && !read(t).includes(`id="${u.hash.slice(1)}"`)) bad.push(`${f} → ${m[1]}（印が無い）`);
    }
  }
  assert.deepEqual(bad, []);
  assert.match(read('public/privacy.html'), /<h2 id="gaikoku">3\. /);
  assert.match(read('public/compliance.html'), /<h2 id="privacy">/);
});

test('/policies から出る先は、当社のサービスの住所だけ', () => {
  const OK = new Set(['recopace.com', 'timepace.jp', 'pacesign.com', 'houjinnavi.com', 'dairiten-zukan.com']);
  const hosts = [...read('legal/policies.md').matchAll(/\]\(https?:\/\/([^/)]+)/g)].map((m) => m[1]);
  assert.ok(hosts.length > 5);
  assert.deepEqual(hosts.filter((h) => !OK.has(h)), []);
});

test('フッターのあるページから /policies に行ける', () => {
  const STORE = /store-connect/; // 共同で運用するサービスのページ。独自のフッター
  const bad = HTML.filter((f) => !STORE.test(f) && read(f).includes('<footer') &&
    !read(f).split('<footer')[1].includes('href="/policies"'));
  assert.deepEqual(bad, []);
});

test('同意の文が、画面と _legal.js で同じ', () => {
  const contact = read('public/contact.html');
  const label = /<label class="consent">([\s\S]*?)<\/label>/.exec(contact)[1];
  assert.equal(textOf(label), CONSENT_TEXTS.contact.replace(/\s/g, ''));
  assert.doesNotMatch(label, /\bchecked\b/, '最初から入っている同意は使わない');
  assert.match(label, /name="consent" required/);
  assert.doesNotMatch(/<form class="form"[^>]*>/.exec(contact)[0], /novalidate/);
  assert.ok(contact.includes(`name="policy_version" value="${PRIVACY_VERSION}"`));

  // 診断の画面は JS が組み立てる。文字の並びをつないで比べる
  const app = read('public/js/consultation/app.js');
  const labels = [...app.matchAll(/el\("label", \{ class: "wiz-consent" \},([\s\S]*?)\n {4}\),/g)].map((m) => {
    const span = m[1].slice(m[1].indexOf('el("span", null,'));
    return [...span.replace(/\{[^}]*\}/g, '').matchAll(/"([^"]*)"/g)].map((x) => x[1])
      .filter((x) => x !== 'span' && x !== 'a').join('');
  });
  assert.deepEqual(labels, [CONSENT_TEXTS.consultation, CONSENT_TEXTS.marketing]);
  assert.ok(read('public/hearing.html').includes(`data-policy-version="${PRIVACY_VERSION}"`));
});

test('IPアドレスを記録するフォームの下に、その説明がある（診断は legal-screens.test.mjs）', () => {
  for (const f of ['public/contact.html', 'public/pay-forward/request-quote.html']) {
    const form = /<form\b[\s\S]*?<\/form>/.exec(read(f))[0];
    assert.match(textOf(form), /IPアドレスとブラウザの情報も記録します/, f);
  }
});

test('ポリシーと食い違う言い方が、ページに戻っていない', () => {
  const NG = ['売り込みなし', '営業なし', '対応のみに使用', 'ご連絡のみに利用', '第三者には提供しません', '目的外利用は行いません',
    '1か月前解約可', '全返却', '同意したものとみな', '3か月後に成果',
    // ホームページの契約（3年・月額は契約書・公開後は月2回までの軽微な修正）と食い違う言い方
    '解約もいつでも', 'いつでも解約できます。', 'いつでも変更・解約', '契約後も、最低料金以上', '改善サイクルを回します', '改善余地を診断', '<td>公開後の改善</td>'];
  const bad = [];
  for (const f of [...HTML, ...walk('public', /\.(js|txt)$/), ...walk('functions', /\.js$/)]) {
    const s = read(f).replace(/\s/g, '');
    for (const w of NG) if (s.includes(w)) bad.push(`${f}: ${w}`);
  }
  assert.deepEqual(bad, []);
  // ホームページの中途解約は、出している3か所とも同じ条件（例外つき）で書く
  const hp = read('public/hp.html');
  assert.equal(hp.split('当社の債務不履行による解除など、法令により認められる解除には、この定めを適用しません').length - 1, 3);
  assert.equal(hp.replace(/\s/g, '').split('期間中の中途解約はできません').length - 1, 4);
});
