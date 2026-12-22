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
const ask = (env, o = {}) => contact({ env, request: new Request('https://tusg.co.jp/api/contact', { method: 'POST', headers: head(), body: new URLSearchParams({ ...C, ...o }) }) });
const diagnose = (env, o = {}, key = crypto.randomUUID()) => consult({ env, request: new Request('https://tusg.co.jp/api/consultations', { method: 'POST',
  headers: { 'content-type': 'application/json', 'idempotency-key': key, ...head() }, body: JSON.stringify({ ...D, ...o }) }) });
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
  const mine = db.seen.filter((q) => /site_inquiries/.test(q.sql));
  assert.equal(mine.length, 8, '足す4・印2・前の1件を引く2');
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
