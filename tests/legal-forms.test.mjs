import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequestPost as contact } from '../functions/api/contact.js';
import { onRequestPost as consult } from '../functions/api/consultations.js';
import { onRequestPost as inquiry } from '../functions/api/pay-forward/inquiry.js';
import { onRequestPost as checkout } from '../functions/api/pay-forward/checkout.js';
import { onRequestGet as services } from '../functions/api/pay-forward/services.js';
import { onRequestGet as quote } from '../functions/api/pay-forward/quote.js';
import { d1 } from './helpers/d1.mjs';
import { CONSENT_TEXTS, PRIVACY_VERSION, PRIVACY_VERSIONS } from '../functions/_legal.js';

/** 同意の記録と、動作確認用の商品を外に出さないことを、ハンドラーを実際に動かして確かめる */

let sent = [];
let ip = 0;
globalThis.fetch = async (url, init) => {
  sent.push({ url: String(url), body: init?.body });
  return new Response('{}', { status: 200 });
};
const setup = (o) => {
  sent = [];
  const db = d1(o);
  return {
    db,
    env: {
      TUSG_DB: db, RESEND_API_KEY: 'x', RESEND_FROM_EMAIL: 'no-reply@example.com', CONTACT_TO_EMAIL: 'to@example.com',
      CONTACT_FROM_EMAIL: 'no-reply@example.com', PAY_FORWARD_ENABLED: 'true', TUSG_STRIPE_SECRET_KEY: 'x',
      TUSG_STRIPE_WEBHOOK_SECRET: 'x',
    },
  };
};
const rows = (db) => db.raw.prepare('SELECT * FROM consents ORDER BY rowid').all();
const head = () => ({ 'cf-connecting-ip': `192.0.2.${++ip}`, 'user-agent': 'test-agent' });
const post = (path, body) =>
  new Request(`https://tusg.co.jp${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...head() }, body: JSON.stringify(body) });
const form = (o) =>
  new Request('https://tusg.co.jp/api/contact', { method: 'POST', headers: head(), body: new URLSearchParams(o) });

const C = { inquiryType: 'hp', name: '見本 太郎', email: 'a@example.com', message: '相談です', companyName: '見本', consent: 'on', policy_version: PRIVACY_VERSION };
const D = {
  policy_version: PRIVACY_VERSION, primary_issue: 'hp_create', elapsed_ms: 9000,
  common: { industry: '飲食', current_tools: ['紙', 'LINE'], user_count: '1人' },
  branch: { hp_current_url: 'https://example.com/<b>x</b>', bogus: '載せない' },
  free_text: '写真を増やしたい\n<i>二行目</i>',
  contact: { companyName: '見本', contactName: '見本 太郎', email: 'a@example.com', preferredContactMethod: 'email', preferredContactTime: '平日午後' },
  consent: { privacy: true, marketing: false },
};

test('お問い合わせ：同意があれば、版・文・日時が1行残り、本部のメールに載る', async () => {
  const { env, db } = setup();
  const r = await contact({ request: form(C), env });
  assert.equal(r.status, 303);
  const [c, ...rest] = rows(db);
  assert.equal(rest.length, 0);
  assert.deepEqual(
    [c.kind, c.doc, c.version, c.body_sha256, c.screen_text, c.email, c.company, c.user_agent],
    ['contact', 'privacy', PRIVACY_VERSION, PRIVACY_VERSIONS[PRIVACY_VERSION], CONSENT_TEXTS.contact, 'a@example.com', '見本', 'test-agent']);
  assert.match(c.ip, /^192\.0\.2\./);
  assert.ok(Math.abs(c.created_at - Date.now()) < 5000);
  const mail = JSON.parse(sent[0].body);
  assert.match(mail.text, new RegExp(`同意：あり（プライバシーポリシー ${PRIVACY_VERSION} の版・\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d・記録 ${c.id}）`));
  assert.ok(mail.html.includes(c.id));
});

test('IP・ブラウザの情報・会社名が無い送信でも、同意が1行残る', async () => {
  const { env, db } = setup();
  const { companyName, ...rest } = C;
  const r = await contact({ request: new Request('https://tusg.co.jp/api/contact', { method: 'POST', body: new URLSearchParams(rest) }), env });
  assert.equal(r.status, 303);
  const [c, ...more] = rows(db);
  assert.equal(more.length, 0);
  assert.deepEqual([c.ip, c.user_agent, c.company, c.subject_ref], [null, null, null, null]);
  assert.ok(JSON.parse(sent[0].body).text.includes(c.id));
});

test('お問い合わせ：同意が無い・画面の版が古いときは 422 で、送らない・残さない', async () => {
  for (const o of [{ consent: undefined }, { policy_version: '2026-06-30' }, { policy_version: undefined }]) {
    const { env, db } = setup();
    const body = Object.fromEntries(Object.entries({ ...C, ...o }).filter(([, v]) => v !== undefined));
    const r = await contact({ request: form(body), env });
    assert.equal(r.status, 422, JSON.stringify(o));
    assert.equal(sent.length, 0);
    assert.equal(rows(db).length, 0);
  }
});

test('同意の記録に失敗しても、送信は止めない（本部のメールに失敗と出て、同意の文・版・本文の指紋・日時の控えが載る）', async () => {
  // 控えの3つ（同意の文・本文の住所と指紋・UTC の日時）が、文字と HTML の両方にある
  const copied = (mail, kind) => {
    const url = `https://tusg.co.jp/policies/privacy-${PRIVACY_VERSION}（指紋 ${PRIVACY_VERSIONS[PRIVACY_VERSION]}）`;
    for (const body of [mail.text, mail.html]) {
      assert.ok(body.includes(CONSENT_TEXTS[kind]), kind);
      assert.ok(body.includes(url), kind);
      const at = /同意した日時（UTC）[\s\S]{0,60}?(\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(body)?.[1];
      assert.ok(Math.abs(Date.parse(at) - Date.now()) < 5000, `${kind} ${at}`);
    }
  };
  for (const env of [setup({ consents: false }).env, { ...setup().env, TUSG_DB: undefined }]) {
    sent = [];
    assert.equal((await contact({ request: form(C), env })).status, 303);
    assert.match(JSON.parse(sent[0].body).text, /記録 失敗/);
    copied(JSON.parse(sent[0].body), 'contact');
    for (const marketing of [false, true]) {
      sent = [];
      assert.equal((await consult({ request: post('/api/consultations', { ...D, consent: { privacy: true, marketing } }), env })).status, 200);
      const mail = JSON.parse(sent[0].body);
      assert.match(mail.text, /記録 失敗/);
      copied(mail, 'consultation');
      assert.equal(mail.text.includes(CONSENT_TEXTS.marketing), marketing);
    }
  }
});

test('同意を記録できたときは、本部のメールに控えを足さない', async () => {
  const { env } = setup();
  await contact({ request: form(C), env });
  await consult({ request: post('/api/consultations', { ...D, consent: { privacy: true, marketing: true } }), env });
  const mails = sent.map((s) => JSON.parse(s.body).text).filter((t) => t.includes('の版・'));
  assert.equal(mails.length, 2);
  for (const t of mails) assert.doesNotMatch(t, /の控え|指紋/);
});

test('診断：同意と、希望した人だけご案内の同意が残り、受付番号でたどれる', async () => {
  for (const marketing of [false, true]) {
    const { env, db } = setup();
    const r = await consult({ request: post('/api/consultations', { ...D, consent: { privacy: true, marketing } }), env });
    const { reference } = await r.json();
    const got = rows(db);
    assert.deepEqual(got.map((x) => x.kind), marketing ? ['consultation', 'marketing'] : ['consultation']);
    for (const x of got) {
      assert.equal(x.subject_ref, reference);
      assert.equal(x.screen_text, CONSENT_TEXTS[x.kind]);
    }
    assert.match(JSON.parse(sent[0].body).text, marketing ? /ご案内のメール: 希望する/ : /ご案内のメール: 希望しない/);
  }
});

test('診断：同意が無い・画面の版が古いときは 422', async () => {
  for (const o of [{ consent: { privacy: false } }, { policy_version: '1.0.0' }]) {
    const { env, db } = setup();
    assert.equal((await consult({ request: post('/api/consultations', { ...D, ...o }), env })).status, 422);
    assert.equal(sent.length + rows(db).length, 0);
  }
});

test('診断：質問への回答と自由記述が、本部のメールに載る', async () => {
  const { env } = setup();
  await consult({ request: post('/api/consultations', D), env });
  const m = JSON.parse(sent[0].body);
  assert.match(m.text, /現在の管理方法 \(複数選択可\): 紙、LINE/);
  assert.match(m.text, /現在のホームページ URL があれば（任意）: https:\/\/example\.com\/x/);
  assert.match(m.text, /写真を増やしたい\n二行目/);
  assert.match(m.text, /連絡しやすい時間帯: 平日午後/);
  assert.doesNotMatch(m.text, /載せない/);
  assert.doesNotMatch(m.html, /<b>x|<i>/);
  assert.ok(m.html.includes('写真を増やしたい'));
});

function withTestService() {
  const s = setup();
  s.db.raw.exec(`UPDATE services SET is_published = 1;
    INSERT INTO services (slug, name, service_type, default_min_amount, is_published, created_at, updated_at)
    VALUES ('test-instant', '動作確認', 'instant', 1000, 1, 0, 0), ('test-quote', '動作確認2', 'quote_required', 1000, 1, 0, 0);`);
  return s;
}
test('動作確認用の商品（test-）は、一覧・申込み・見積の依頼・見積りの表示のどこにも出ない', async () => {
  const { env, db } = withTestService();
  const list = (await (await services({ env })).json()).services;
  assert.ok(list.length >= 1, 'ほかの商品は出る');
  assert.deepEqual(list.filter((x) => x.slug.startsWith('test-')), []);

  for (const slug of ['test-instant', 'test-quote']) {
    const r = await checkout({ request: post('/api/pay-forward/checkout', { service_slug: slug, amount: 5000, customer_email: 'a@example.com' }), env });
    assert.equal(r.status, 404);
    const q = await inquiry({ request: post('/api/pay-forward/inquiry', { service_slug: slug, customer_name: 'a', customer_email: 'a@example.com', requirements: 'x' }), env });
    assert.equal(q.status, 404);
  }
  assert.equal(sent.length, 0, 'Stripe にもメールにも送らない');
  assert.equal(db.raw.prepare('SELECT count(*) n FROM pay_forward_inquiries').get().n, 0);

  const id = db.raw.prepare(`SELECT id FROM services WHERE slug = 'test-quote'`).get().id;
  db.raw.prepare(`INSERT INTO customer_quotes (id, service_id, customer_email, min_amount, access_token, status, expires_at, issued_by, issued_at, created_at, updated_at)
    VALUES ('q1', ?, 'a@example.com', 1000, 'tok', 'issued', ?, 'x', 0, 0, 0)`).run(id, Date.now() + 1e6);
  const r = await quote({ request: new Request('https://tusg.co.jp/api/pay-forward/quote?id=q1&token=tok'), env });
  assert.equal(r.status, 404);
});

test('ほかの商品の見積の依頼は、今までどおり受け付ける', async () => {
  const { env, db } = withTestService();
  const slug = db.raw.prepare(`SELECT slug FROM services WHERE slug NOT LIKE 'test-%' LIMIT 1`).get().slug;
  const r = await inquiry({ request: post('/api/pay-forward/inquiry', { service_slug: slug, customer_name: 'a', customer_email: 'a@example.com', requirements: 'x' }), env });
  assert.equal(r.status, 200);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM pay_forward_inquiries').get().n, 1);
});
