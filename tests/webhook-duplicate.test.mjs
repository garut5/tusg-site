import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { onRequestPost as webhook } from '../functions/api/pay-forward/webhook.js';
import { d1 } from './helpers/d1.mjs';

/**
 * 同じ Stripe の知らせが重なって届いても、処理とメールは1回だけ。
 * 途中で失敗したら、Stripe の送り直しでもう一度処理できること（契約・入金の行を落とさない）。
 */
const SECRET = 'whsec_test';
let mails = [];
let stripe;
globalThis.fetch = async (url, init) => {
  await new Promise((r) => setTimeout(r, 30)); // 外への通信のあいだに、もう1通が入ってくる
  if (String(url).startsWith('https://api.stripe.com/')) return stripe();
  mails.push(JSON.parse(init.body).subject);
  return new Response('{}', { status: 200 });
};
const SUB = { id: 'sub_1', status: 'active', start_date: 1700000000, current_period_end: 1800000000,
  items: { data: [{ price: { id: 'price_1', unit_amount: 5000 } }] } };
const CHECKOUT = { id: 'evt_checkout', type: 'checkout.session.completed', data: { object: {
  mode: 'subscription', subscription: 'sub_1', customer: 'cus_1', metadata: { service_id: '1' },
  customer_details: { email: 'a@example.com', name: '見本' } } } };
const FAILED = { id: 'evt_failed', type: 'invoice.payment_failed', data: { object: {
  id: 'in_1', subscription: 'sub_1', amount_due: 5000, currency: 'jpy' } } };

const setup = () => {
  mails = [];
  stripe = async () => Response.json(SUB);
  const db = d1();
  return { db, env: { TUSG_DB: db, TUSG_STRIPE_WEBHOOK_SECRET: SECRET, TUSG_STRIPE_SECRET_KEY: 'x', RESEND_API_KEY: 'x',
    RESEND_FROM_EMAIL: 'no-reply@example.com', CONTACT_TO_EMAIL: 'to@example.com' } };
};
const send = async (env, event, secret = SECRET) => {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  const r = await webhook({ env, request: new Request('https://tusg.co.jp/api/pay-forward/webhook',
    { method: 'POST', headers: { 'Stripe-Signature': `t=${t},v1=${v1}` }, body }) });
  return { code: r.status, ...(await r.json()) };
};
const n = (db, t) => db.raw.prepare(`SELECT count(*) n FROM ${t}`).get().n;
const ev = (db, id) => db.raw.prepare('SELECT * FROM stripe_events WHERE id = ?').get(id);

test('同じ知らせが同時に2通届いても、処理とメールは1回だけ', async () => {
  const { db, env } = setup();
  const got = await Promise.all([send(env, CHECKOUT), send(env, CHECKOUT)]);
  assert.equal(mails.length, 2, `本部とお客様に1通ずつ：${mails.join(' / ')}`);
  assert.deepEqual([n(db, 'customers'), n(db, 'subscriptions'), n(db, 'stripe_events')], [1, 1, 1]);
  // 処理の途中に来たほうには「済み」と答えない（先のほうが失敗したとき、送り直しが来なくなるため）
  assert.deepEqual(got.map((x) => x.code).sort(), [200, 409]);
  // Stripe が後から送り直しても増えない
  assert.equal((await send(env, CHECKOUT)).status, 'already_processed');
  assert.equal(mails.length, 2);

  mails = [];
  await Promise.all([send(env, FAILED), send(env, FAILED), send(env, FAILED)]);
  assert.equal(mails.length, 1);
  assert.equal(n(db, 'payments'), 1);
});

test('処理の記録は、今までと同じ形で残る', async () => {
  const { db, env } = setup();
  await send(env, CHECKOUT);
  const e = ev(db, CHECKOUT.id);
  assert.equal(e.type, CHECKOUT.type);
  assert.deepEqual(JSON.parse(e.payload), CHECKOUT);
  assert.ok(Math.abs(e.processed_at - Date.now()) < 5000);
});

test('処理に失敗したら 500 で返し、送り直しで処理できる', async () => {
  const { db, env } = setup();
  stripe = async () => new Response('x', { status: 503 });
  assert.equal((await send(env, CHECKOUT)).code, 500);
  assert.equal(n(db, 'stripe_events'), 0);
  stripe = async () => Response.json(SUB);
  assert.equal((await send(env, CHECKOUT)).code, 200);
  assert.deepEqual([n(db, 'subscriptions'), mails.length], [1, 2]);
});

test('処理の途中で止まったままの知らせは、時間がたてば送り直しで処理できる。同時に来ても1回だけ', async () => {
  const { db, env } = setup();
  // 1通目は Stripe への問い合わせから返ってこない＝途中で止まった
  await new Promise((stuck) => {
    stripe = () => (stuck(), new Promise(() => {}));
    void send(env, CHECKOUT);
  });
  stripe = async () => Response.json(SUB);
  assert.equal((await send(env, CHECKOUT)).code, 409);
  const now = Date.now;
  Date.now = () => now() + 6 * 60 * 1000; // 署名の時刻も一緒に進む
  try {
    const got = await Promise.all([send(env, CHECKOUT), send(env, CHECKOUT)]);
    assert.deepEqual(got.map((x) => x.code).sort(), [200, 409]);
  } finally { Date.now = now; }
  assert.deepEqual([n(db, 'subscriptions'), mails.length], [1, 2]);
});

test('処理は済んだが記録を閉じられなかったときは、送り直させない（メールが2通になるため）', async () => {
  const { db, env } = setup();
  db.failOn = /UPDATE stripe_events/;
  assert.equal((await send(env, CHECKOUT)).code, 200);
  assert.equal(mails.length, 2);
});

test('署名が違う知らせは、何も残さず断る', async () => {
  const { db, env } = setup();
  assert.equal((await send(env, CHECKOUT, 'other')).code, 400);
  assert.deepEqual([n(db, 'stripe_events'), n(db, 'subscriptions'), mails.length], [0, 0, 0]);
});
