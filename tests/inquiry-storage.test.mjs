import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { onRequestPost as contact } from '../functions/api/contact.js';
import { onRequestPost as consult } from '../functions/api/consultations.js';
import { PRIVACY_VERSION } from '../functions/_legal.js';
import { d1 } from './helpers/d1.mjs';

/** お問い合わせと無料診断の内容が、メールが送れなくても失われないことを、ハンドラーを実際に動かして確かめる */

let mails = [];
let mailer;
const okMail = async () => new Response('{}', { status: 200 });
// Resend の説明文には宛先が入ることがある
const badMail = async () => Response.json({ name: 'validation_error', message: 'bad: a@example.com' }, { status: 422 });
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), 'https://api.resend.com/emails');
  await new Promise((r) => setTimeout(r, 5));
  mails.push(JSON.parse(init.body));
  return mailer();
};
const logs = [];
for (const k of ['error', 'warn', 'log']) console[k] = (...a) => logs.push(a.join(' '));

const setup = (o, mail = okMail) => {
  mails = []; logs.length = 0; mailer = mail;
  const db = d1(o);
  return { db, env: { TUSG_DB: db, RESEND_API_KEY: 'x', RESEND_FROM_EMAIL: 'no-reply@example.com', CONTACT_TO_EMAIL: 'to@example.com',
    CONTACT_FROM_EMAIL: 'no-reply@example.com' } };
};
let ip = 0;
const head = () => ({ 'cf-connecting-ip': `203.0.113.${++ip}` });
const C = { inquiryType: 'hp', name: '見本 太郎', email: 'a@example.com', phone: '03-0000-0000', subject: '見積の件', message: '3 < 5 の相談です\n二行目',
  companyName: '見本会社', consent: 'on', policy_version: PRIVACY_VERSION };
const D = { policy_version: PRIVACY_VERSION, primary_issue: 'hp_create', elapsed_ms: 9000,
  common: { industry: '飲食', current_tools: ['紙', 'LINE'], budget: '未定です' },
  branch: { hp_current_url: 'https://example.com/x', bogus: '載せない' },
  result: { category_title: 'ホームページ制作' }, free_text: '写真を増やしたい',
  contact: { companyName: '見本会社', contactName: '見本 太郎', email: 'a@example.com', phone: '03-0000-0000', prefecture: '大阪府', preferredContactMethod: 'email', preferredContactTime: '平日午後' },
  consent: { privacy: true, marketing: true } };
const ask = (env, o = {}, ctx = {}) => contact(Object.assign(ctx, { env, request: new Request('https://tusg.co.jp/api/contact', { method: 'POST', headers: head(), body: new URLSearchParams({ ...C, ...o }) }) }));
const diagnose = (env, o = {}, key = crypto.randomUUID(), ctx = {}) => consult(Object.assign(ctx, { env, request: new Request('https://tusg.co.jp/api/consultations', { method: 'POST',
  headers: { 'content-type': 'application/json', 'idempotency-key': key, ...head() }, body: JSON.stringify({ ...D, ...o }) }) }));
const rows = (db) => db.raw.prepare('SELECT * FROM site_inquiries ORDER BY rowid').all();
const consents = (db) => db.raw.prepare('SELECT * FROM consents ORDER BY rowid').all();

test('お問い合わせ：入力が全部残り、メールの結果が付く', async () => {
  const { db, env } = setup();
  assert.equal((await ask(env)).status, 303);
  const [q, ...more] = rows(db);
  assert.equal(more.length, 0);
  assert.deepEqual([q.kind, q.name, q.company, q.email, q.phone, q.topic, q.subject, q.message, q.status, q.mail_status, q.mail_error],
    ['contact', C.name, C.companyName, C.email, C.phone, 'ホームページ制作・運用について', C.subject, C.message, 'new', 'sent', null]);
  const [c] = consents(db);
  assert.deepEqual([q.consent_id, q.policy_version, q.consented_at], [c.id, PRIVACY_VERSION, c.created_at]);
});

test('診断：入力・回答・自由記述が全部残り、受付番号でたどれる', async () => {
  const { db, env } = setup();
  const { reference } = await (await diagnose(env)).json();
  const [q, ...more] = rows(db);
  assert.equal(more.length, 0);
  assert.deepEqual([q.kind, q.reference, q.name, q.company, q.email, q.phone, q.topic, q.message, q.mail_status, q.receipt_status],
    ['consultation', reference, '見本 太郎', '見本会社', 'a@example.com', '03-0000-0000', 'ホームページを作りたい／作り替えたい', '写真を増やしたい', 'sent', 'sent']);
  const a = JSON.parse(q.answers);
  const has = (v) => assert.equal(a.filter(([, x]) => x === v).length, 1, `${v} が1回だけ残る：${q.answers}`);
  for (const v of ['ホームページ制作', '飲食', '紙、LINE', '未定です', 'https://example.com/x', '大阪府', 'メール', '平日午後', '希望する']) has(v);
  assert.doesNotMatch(q.answers, /載せない/);
  assert.equal(q.consent_id, consents(db).find((c) => c.kind === 'consultation').id);
});

const FAILS = { 'Resend が断る': badMail, '通信が切れる': async () => { throw new TypeError('fetch failed a@example.com'); } };
for (const [why, mail] of Object.entries(FAILS)) {
  test(`メールが送れなくても（${why}）、内容が残っていれば受付済みで返し、印が残る`, async () => {
    const { db, env } = setup({}, mail);
    const r = await ask(env);
    assert.equal(r.status, 303);
    assert.match(r.headers.get('location'), /\/thanks\.html$/);
    const d = await diagnose(env);
    assert.equal(d.status, 200);
    const { ok, reference } = await d.json();
    assert.equal(ok, true);
    const [q1, q2] = rows(db);
    assert.deepEqual([q1.message, q1.mail_status], [C.message, 'failed']);
    assert.deepEqual([q2.message, q2.mail_status, q2.receipt_status, q2.reference], [D.free_text, 'failed', 'failed', reference]);
    assert.ok(q1.mail_error && q2.mail_error);
    assert.doesNotMatch(q1.mail_error + q2.mail_error, /@/);
  });
}

test('メールの鍵が無いときも、内容が残っていれば受け付ける', async () => {
  const { db, env } = setup();
  const e = { ...env, RESEND_API_KEY: undefined, RESEND_FROM_EMAIL: undefined, CONTACT_FROM_EMAIL: undefined };
  assert.equal((await ask(e)).status, 303);
  assert.equal((await diagnose(e)).status, 200);
  assert.deepEqual(rows(db).map((q) => q.mail_status), ['failed', 'failed']);
  assert.equal(mails.length, 0);
});

const NO_SAVE = { '表がまだ無い': { inquiries: false }, '書き込みに失敗': { failOn: /INTO site_inquiries/ } };
for (const [why, o] of Object.entries(NO_SAVE)) {
  test(`内容を残せなくても（${why}）メールは送って受け付け、残せなかったことを本部のメールに書く`, async () => {
    const { env } = setup(o);
    assert.equal((await ask(env)).status, 303);
    assert.equal(mails.length, 1);
    assert.match(mails[0].text, /管理画面への保存：失敗/);
    assert.match(mails[0].text, /二行目/);
    assert.equal((await diagnose(env)).status, 200);
    assert.equal(mails.length, 3);
    assert.match(mails[1].text, /管理画面への保存: 失敗/);
    assert.doesNotMatch(mails[2].text, /管理画面/, 'お客様の控えには書かない');
  });
}

test('残せたときの本部のメールに、保存の失敗は出ない', async () => {
  const { env } = setup();
  await ask(env); await diagnose(env);
  for (const m of mails) assert.doesNotMatch(m.text + m.html, /管理画面への保存/);
});

test('残すのもメールも駄目なときだけ、送信に失敗したと返す', async () => {
  const { env } = setup({ inquiries: false }, badMail);
  for (const e of [env, { ...env, TUSG_DB: undefined }]) {
    const r = await ask(e);
    assert.equal(r.status, 502);
    assert.equal(await r.text(), '送信に失敗しました。少し時間を置いてお試しください。');
    mails = [];
    const d = await diagnose(e);
    assert.equal(d.status, 502);
    assert.equal((await d.json()).message, '送信に失敗しました。少し時間を置いてお試しください。');
    assert.equal(mails.length, 1, 'お客様に「受け付けました」の控えを送らない');
  }
});

test('二度押し・送り直しは、同時でも1行・1回のメールにまとまる。中身が違えば別の1件', async () => {
  const { db, env } = setup();
  for (const r of await Promise.all([ask(env), ask(env), ask(env)])) assert.equal(r.status, 303);
  assert.deepEqual([rows(db).length, mails.length], [1, 1]);
  await ask(env, { message: '別の相談' });
  assert.deepEqual([rows(db).length, mails.length], [2, 2]);

  mails = [];
  const key = crypto.randomUUID();
  const got = await Promise.all([diagnose(env, {}, key), diagnose(env, {}, key), diagnose(env, { elapsed_ms: 12000 })]);
  const refs = new Set(await Promise.all(got.map(async (r) => (await r.json()).reference)));
  assert.equal(refs.size, 1, '受付番号は最初の1件のもの');
  assert.equal(rows(db).filter((q) => q.kind === 'consultation').length, 1);
  assert.ok(rows(db).some((q) => refs.has(q.reference)));
  assert.equal(mails.length, 2, '本部とお客様に1通ずつ');
  assert.equal((await (await diagnose(env, { free_text: '別の相談' })).json()).ok, true);
  assert.equal(rows(db).filter((q) => q.kind === 'consultation').length, 2);
});

/** f のあいだだけ時計を進める */
const later = async (ms, f) => {
  const real = Date.now;
  Date.now = () => real() + ms;
  try { return await f(); } finally { Date.now = real; }
};
const MIN = 60 * 1000;

for (const [what, go, n] of [['お問い合わせ', (env, key, ctx) => ask(env, {}, ctx), 1], ['診断', (env, key, ctx) => diagnose(env, {}, key, ctx), 2]]) {
  test(`${what}：メールの途中で止まった送信は、送り直しでメールが出る（行と受付番号はそのまま）`, async () => {
    const { db, env } = setup();
    await new Promise((reached) => {
      mailer = () => { reached(); return new Promise(() => {}); };
      void go(env);
    });
    const [before] = rows(db);
    assert.equal(before.mail_status, 'pending');

    mails = []; mailer = okMail;
    await later(MIN, () => go(env));
    assert.equal(mails.length, 0, 'まだ送っている最中かもしれない間は、重ねて送らない');
    const rs = await later(3 * MIN, () => Promise.all([go(env), go(env), go(env)]));
    assert.equal(mails.length, n, '同時に送り直しても1回分だけ');
    const [after, ...more] = rows(db);
    assert.equal(more.length, 0);
    assert.deepEqual([after.id, after.reference, after.created_at, after.mail_status, after.receipt_status],
      [before.id, before.reference, before.created_at, 'sent', n === 2 ? 'sent' : null]);
    if (n === 2) {
      for (const r of rs) assert.equal((await r.json()).reference, before.reference);
      for (const m of mails) assert.ok(m.subject.includes(before.reference) && m.text.includes(before.reference), 'メールの受付番号も最初のもの');
    }
  });

  test(`${what}：メールに失敗した送信は、すぐに送り直してもメールが出る`, async () => {
    const { db, env } = setup({}, badMail);
    const key = crypto.randomUUID(); // 同じ鍵の送り直しでも、失敗を覚えて返さない
    await go(env, key);
    mails = []; mailer = okMail;
    await go(env, key);
    assert.equal(mails.length, n);
    assert.deepEqual(rows(db).map((q) => [q.mail_status, q.mail_error]), [['sent', null]]);
    await go(env, key);
    await go(env);
    assert.equal(mails.length, n, '送れたあとは、もう出さない');
  });

  test(`${what}：利用者の通信が切れても最後まで進むよう、印を付け終わるまでを waitUntil に渡す`, async () => {
    const { db, env } = setup();
    let kept;
    const ctx = { waitUntil(p) { assert.equal(this, ctx); kept = p; } };
    void go(env, undefined, ctx);
    await kept;
    assert.deepEqual([mails.length, rows(db)[0]?.mail_status], [n, 'sent']);
  });
}

test('診断：控えが送れていたら、送り直しで控えを2通出さない', async () => {
  const { db, env } = setup();
  await diagnose(env);
  db.raw.exec("UPDATE site_inquiries SET mail_status = 'failed'");
  mails = [];
  assert.equal((await (await diagnose(env)).json()).receipt, true);
  assert.deepEqual(mails.map((m) => m.reply_to), ['a@example.com'], '本部あてだけ');
  assert.deepEqual([rows(db)[0].mail_status, rows(db)[0].receipt_status], ['sent', 'sent']);
});

test('診断の返事：控えを送れたと分かっているときだけ receipt が true', async () => {
  const { db, env } = setup();
  const key = crypto.randomUUID();
  const receipt = async (...a) => (await (await diagnose(env, ...a)).json()).receipt;
  assert.equal(await receipt({}, key), true);
  assert.equal(await receipt({}, key), true, '同じ鍵の送り直し');
  assert.equal(await receipt(), true, '同じ中身の送り直し');
  db.raw.exec('UPDATE site_inquiries SET receipt_status = NULL');
  assert.equal(await receipt(), false, '前の1件の控えの結果が分からない');
  mailer = badMail;
  assert.equal(await receipt({ free_text: '別' }), false);

  // 残せなかったときも、鍵で覚えた結果を返す
  const { env: noTable } = setup({ inquiries: false }, () => (mails.length === 1 ? okMail() : badMail()));
  const k2 = crypto.randomUUID();
  const twice = [];
  for (let i = 0; i < 2; i++) twice.push((await (await diagnose(noTable, {}, k2)).json()).receipt);
  assert.deepEqual([twice, mails.length], [[false, false], 2]);
});

test('時間がたってからの同じ中身は、新しい1件として受ける', async () => {
  const { db, env } = setup();
  await ask(env);
  db.raw.exec('UPDATE site_inquiries SET created_at = created_at - 660000');
  await ask(env);
  assert.deepEqual([rows(db).length, mails.length], [2, 2]);
});

test('同意が無い・画面の版が古い・迷惑送信の欄が埋まっている送信は、残さない', async () => {
  const { db, env } = setup();
  await ask(env, { policy_version: '2026-06-30' });
  await ask(env, { _gotcha: 'x' });
  await diagnose(env, { policy_version: '2026-06-30' });
  await diagnose(env, { consent: { privacy: false } });
  await diagnose(env, { _gotcha: 'x' });
  assert.deepEqual([rows(db).length, mails.length], [0, 0]);
});

test('名前・連絡先・本文が、ログに出ない', async () => {
  for (const [o, mail] of [[{}, badMail], [{ inquiries: false, consents: false }, badMail], [{ failOn: /site_inquiries|consents/ }, FAILS['通信が切れる']], [{ failOn: /UPDATE/ }, okMail]]) {
    const { env } = setup(o, mail);
    await ask(env); await diagnose(env);
    assert.ok(logs.length > 0, '読み先を間違えている（何も出ていない）');
    assert.doesNotMatch(logs.join('\n'), /example\.com|見本|相談|写真|0000/);
  }
});

test('公開の2つの口が流す文は、2万件あっても索引で数行だけ読む', async (t) => {
  const { db, env } = setup();
  db.raw.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
    INSERT INTO site_inquiries (id, kind, name, email, policy_version, consented_at, dedupe_key, created_at, updated_at)
    SELECT 'x' || i, 'contact', 'n', 'e', 'v', 0, 'k' || i, ${Date.now()} - i, 0 FROM n`);
  db.seen = [];
  await ask(env); await ask(env); await diagnose(env); await diagnose(env);
  mailer = badMail;
  await ask(env, { message: '送り直し' }); await ask(env, { message: '送り直し' });
  const mine = db.seen.filter((q) => /site_inquiries/.test(q.sql));
  assert.equal(mine.length, 16, '足す6・印4・前の1件を引く3・送り直しの権利を取る3（取れなければ何も変えない）');
  for (const { sql, args } of db.seen) {
    const plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((p) => p.detail);
    for (const d of plan) {
      if (d === 'SCAN CONSTANT ROW') continue; // 表を読まない（INSERT … SELECT の右側）
      assert.match(d, /^(SCALAR SUBQUERY|SEARCH site_inquiries USING (COVERING INDEX|INDEX) (idx_site_inquiries_dedupe \(dedupe_key=\?|sqlite_autoindex_site_inquiries_1 \(id=\?))/, `${d}\n${sql}`);
    }
  }
});

test('移行は、何度流しても同じ（行も消えない）', async () => {
  const { db, env } = setup();
  await ask(env);
  db.raw.exec(readFileSync(new URL('../migrations/pay-forward/0006_site_inquiries.sql', import.meta.url), 'utf8'));
  assert.equal(rows(db).length, 1);
});
