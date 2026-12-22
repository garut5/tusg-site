import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as api from '../functions/api/admin/site-inquiries.js';
import { markMail, saveInquiry } from '../functions/_site_inquiries.js';
import { d1 } from './helpers/d1.mjs';

/** 管理画面の「お問い合わせ・診断」：認証の内側だけで読めること、取りこぼさず出ること、操作が記録に残ること */

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
globalThis.fetch = async (url) => {
  assert.match(String(url), /cloudflareaccess\.com\/cdn-cgi\/access\/certs$/);
  return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k' }] });
};
const AUD = /ACCESS_APP_AUD\s*=\s*"([^"]+)"/.exec(readFileSync(new URL('../functions/api/admin/_auth.js', import.meta.url), 'utf8'))[1];
const jwt = (email) => {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = `${b({ alg: 'RS256', kid: 'k' })}.${b({ aud: AUD, email, exp: Math.floor(Date.now() / 1000) + 600 })}`;
  return `${head}.${createSign('RSA-SHA256').update(head).sign(privateKey).toString('base64url')}`;
};
const ADMIN = 'admin@example.com';
const call = async (db, query, { method = 'GET', body, token = jwt(ADMIN) } = {}) => {
  const request = new Request(`https://tusg.co.jp/api/admin/site-inquiries${query}`, { method, body: body && JSON.stringify(body),
    headers: token ? { 'Cf-Access-Jwt-Assertion': token } : {} });
  const r = await (method === 'PATCH' ? api.onRequestPatch : api.onRequestGet)({ request, env: { TUSG_DB: db, ADMIN_ALLOWED_EMAILS: ADMIN } });
  return { code: r.status, ...(await r.json()) };
};
const add = async (db, name, { mail = { ok: true }, receipt, kind = 'contact', ...o } = {}) => {
  const { id } = await saveInquiry(db, { kind, name, email: 'a@example.com', message: `${name}の本文`, consent: { id: null, version: 'v', at: 1 }, ...o });
  if (mail) await markMail(db, id, { mail, receipt });
  return id;
};
const at = (db, id, ms) => db.raw.prepare('UPDATE site_inquiries SET created_at = ? WHERE id = ?').run(ms, id);
const audit = (db) => db.raw.prepare('SELECT admin_email, action, target_id, payload FROM admin_audit_logs ORDER BY id').all();
const names = (xs) => xs.map((x) => x.name);

test('ログインしていない人・登録に無い人は、読めない・変えられない。記録も残らない', async () => {
  const db = d1();
  const id = await add(db, '見本');
  for (const [token, code] of [[null, 401], [jwt('other@example.com'), 403], [`${jwt(ADMIN)}x`.replace(/\.[^.]+$/, '.AAAA'), 401]]) {
    for (const q of ['', '?count=1', `?id=${id}`]) {
      const r = await call(db, q, { token });
      assert.equal(r.code, code, q);
      assert.doesNotMatch(JSON.stringify(r), /見本/);
    }
    assert.equal((await call(db, `?id=${id}`, { method: 'PATCH', body: { status: 'done' }, token })).code, code);
  }
  assert.equal(db.raw.prepare('SELECT status FROM site_inquiries').get().status, 'new');
  assert.equal(audit(db).length, 0);
});

test('メールが届いていない未対応は、古くても上に出る。送っている最中のものは数えない', async () => {
  const db = d1();
  const now = Date.now();
  const old = await add(db, '失敗', { mail: { ok: false, error: 'timeout' } });
  at(db, old, 1000);
  at(db, await add(db, '不明', { mail: null }), 2000);
  at(db, await add(db, '送信中', { mail: null }), now);
  for (let i = 0; i < 60; i++) at(db, await add(db, `済${i}`), 10000 + i);
  const r = await call(db, '');
  assert.deepEqual(names(r.undelivered), ['不明', '失敗']);
  assert.equal(r.inquiries.length, 50);
  assert.equal(r.inquiries[0].name, '送信中');
  const c = await call(db, '?count=1');
  assert.deepEqual([c.open, c.undelivered], [63, 2]);
  await call(db, `?id=${old}`, { method: 'PATCH', body: { status: 'done' } });
  assert.deepEqual(names((await call(db, '')).undelivered), ['不明']);
  assert.equal((await call(db, '?status=done')).undelivered.length, 0);
});

test('続きは、同じ時刻のものがあっても、重ならず・抜けずに全部出る', async () => {
  const db = d1();
  for (let i = 0; i < 120; i++) at(db, await add(db, `n${i}`), 5000 + Math.floor(i / 40));
  for (const status of ['new', 'all']) {
    const seen = [];
    let next = '';
    do {
      const r = await call(db, `?status=${status}${next && `&before=${next}`}`);
      seen.push(...names(r.inquiries));
      next = r.next;
    } while (next);
    assert.equal(seen.length, 120);
    assert.equal(new Set(seen).size, 120);
  }
});

test('一覧には連絡先と本文を出さず、詳細で全部出す', async () => {
  const db = d1();
  const id = await add(db, '見本', { kind: 'consultation', phone: '03-0000-0000', answers: [['業種', '飲食業']], mail: { ok: false, error: 'timeout' } });
  const l = await call(db, '');
  assert.equal(l.inquiries[0].name, '見本');
  assert.doesNotMatch(JSON.stringify(l), /a@example|0000-0000|本文|飲食業/);
  const { inquiry: q } = await call(db, `?id=${id}`);
  assert.deepEqual([q.email, q.phone, q.message, q.answers, q.mail_error], ['a@example.com', '03-0000-0000', '見本の本文', [['業種', '飲食業']], 'timeout']);
  assert.equal((await call(db, '?id=nothing')).code, 404);
});

test('読んだこと・対応済みにしたことが、だれがしたかと一緒に記録に残る（中身は書かない）', async () => {
  const db = d1();
  const id = await add(db, '見本');
  await call(db, '');
  await call(db, `?id=${id}`);
  await call(db, `?id=${id}`, { method: 'PATCH', body: { status: 'done' } });
  const row = () => ({ ...db.raw.prepare('SELECT status, handled_by, handled_at FROM site_inquiries').get() });
  const first = row();
  assert.deepEqual([first.status, first.handled_by], ['done', ADMIN]);
  assert.equal((await call(db, `?id=${id}`, { method: 'PATCH', body: { status: 'done' } })).unchanged, true);
  assert.deepEqual(row(), first);
  await call(db, `?id=${id}`, { method: 'PATCH', body: { status: 'new' } });
  assert.deepEqual(row(), { status: 'new', handled_by: null, handled_at: null });
  const a = audit(db);
  assert.deepEqual(a.map((x) => [x.admin_email, x.action, x.target_id]), [[ADMIN, 'site_inquiry.list', null], [ADMIN, 'site_inquiry.view', id],
    [ADMIN, 'site_inquiry.update', id], [ADMIN, 'site_inquiry.update', id]]);
  assert.doesNotMatch(JSON.stringify(a.map((x) => x.payload)), /見本|a@example/);
  for (const body of [{}, { status: 'x' }, null]) assert.equal((await call(db, `?id=${id}`, { method: 'PATCH', body })).code, 400);
  assert.equal((await call(db, '?id=nothing', { method: 'PATCH', body: { status: 'done' } })).code, 404);
});

test('一覧と件数が、表を全部読まない（並べ替えの一時表も作らない）', async () => {
  const db = d1();
  await add(db, '見本');
  db.seen = [];
  for (const q of ['', '?status=all', '?status=new&before=5_a', '?status=all&before=5_a', '?count=1']) await call(db, q);
  const mine = db.seen.filter((s) => /FROM site_inquiries/.test(s.sql));
  assert.equal(mine.length, 8);
  for (const { sql, args } of mine) {
    for (const { detail } of db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args)) {
      // 「すべて」の1ページ目だけは、索引の順に読んで LIMIT で止まる
      const ok = /USING (COVERING )?INDEX idx_site_inquiries_/.test(detail) && (detail.startsWith('SEARCH') || (/LIMIT/.test(sql) && /SCAN site_inquiries USING INDEX idx_site_inquiries_created/.test(detail)) || /idx_site_inquiries_undelivered/.test(detail));
      assert.ok(ok, `${detail}\n${sql}`);
    }
  }
});

test('移行をまだ流していないときは、普通の言葉で断る', async () => {
  const r = await call(d1({ inquiries: false }), '');
  assert.equal(r.code, 503);
  assert.match(r.message, /読み書きできませんでした/);
});

// ---- 画面（public/admin/admin.js をそのまま動かす） ----
class El {
  constructor(tag = 'div') { Object.assign(this, { tag, attrs: {}, children: [], on: {}, dataset: {}, style: {}, hidden: false, options: [] }); this.classList = { add() {}, toggle() {}, contains() {} }; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(k, f) { this.on[k] = f; }
  appendChild(c) { this.children.push(c); return c; }
  removeChild(c) { this.children.splice(this.children.indexOf(c), 1); }
  get firstChild() { return this.children[0]; }
  set textContent(t) { this.children = [String(t)]; }
  get textContent() { return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join(''); }
  find(f) { return this.children.flatMap((c) => (typeof c === 'string' ? [] : [...(f(c) ? [c] : []), ...c.find(f)])); }
  showModal() { this.open = true; }
  close() { this.open = false; }
}
const settle = async () => { for (let i = 0; i < 60; i++) await new Promise((r) => setTimeout(r, 1)); };
async function openAdmin(db) {
  const html = readFileSync(new URL('../public/admin/index.html', import.meta.url), 'utf8');
  const els = new Map([...html.matchAll(/<([a-z]+)\b[^>]*\bid="([^"]+)"[^>]*>/g)].map((m) => {
    const e = new El(m[1]);
    e.id = m[2];
    e.hidden = /\shidden[\s>]/.test(m[0]);
    return [`#${m[2]}`, e];
  }));
  const tabs = [...html.matchAll(/data-tab="([^"]+)"/g)].map((m) => { const e = new El('button'); e.dataset.tab = m[1]; return e; });
  const sections = [...els.values()].filter((e) => e.id.startsWith('tab-'));
  vm.runInNewContext(readFileSync(new URL('../public/admin/admin.js', import.meta.url), 'utf8'), {
    console, setTimeout, clearTimeout, setInterval() {}, encodeURIComponent, URL, localStorage: { getItem() {}, setItem() {} }, confirm: () => true,
    document: {
      querySelector: (s) => els.get(s) ?? null, createElement: (t) => new El(t), createTextNode: (t) => t,
      querySelectorAll: (s) => (s === '.adm-tabs button' ? tabs : s === '.adm-tab' ? sections : []),
    },
    fetch: async (path, init) => {
      const u = new URL(path, 'https://tusg.co.jp');
      if (u.pathname === '/api/admin/me') return Response.json({ ok: true, admin: { email: ADMIN }, status: { d1_bound: true }, server_time: new Date() });
      if (u.pathname !== '/api/admin/site-inquiries') return Response.json({}, { status: 500 });
      const { code, ...body } = await call(db, u.search, { method: init.method, body: init.body && JSON.parse(init.body) });
      return Response.json(body, { status: code });
    },
  });
  await settle();
  return {
    el: (id) => els.get(`#${id}`),
    tab: async (n) => { tabs.find((t) => t.dataset.tab === n).on.click(); await settle(); },
    press: async (e) => { assert.ok(!e.disabled, '押せない'); e.on.click(); await settle(); },
    buttons: (id, label) => els.get(`#${id}`).find((e) => e.tag === 'button' && e.textContent === label),
  };
}

test('画面：届いていないものが最初の画面で分かり、詳細を読んで対応済みにできる', async () => {
  const db = d1();
  await add(db, '届いた人');
  await add(db, '<b>届かない人</b>', { mail: { ok: false, error: 'timeout' } });
  const w = await openAdmin(db);
  assert.equal(w.el('siqBadge').textContent, '2');
  assert.equal(w.el('siqNotice').hidden, false);
  assert.match(w.el('siqNotice').textContent, /届いていない（または届いたか分からない）お問い合わせ・診断が 1 件/);

  await w.tab('site-inquiries');
  assert.equal(w.el('tab-site-inquiries').hidden, false);
  assert.match(w.el('siqUndelivered').textContent, /<b>届かない人<\/b>.*メール送信に失敗/);
  assert.match(w.el('siqList').textContent, /届いた人/);
  assert.doesNotMatch(w.el('siqList').textContent, /届かない人/, '上に出したものを二重に出さない');

  await w.press(w.buttons('siqUndelivered', '詳細')[0]);
  assert.equal(w.el('siqDetailModal').open, true);
  assert.match(w.el('siqDetailBody').textContent, /a@example\.com[\s\S]*届かない人<\/b>の本文[\s\S]*メール送信に失敗（timeout）/);
  await w.press(w.el('siqToggle'));
  assert.equal(w.el('siqDetailModal').open, false);
  assert.equal(w.el('siqUndelivered').hidden, true);
  assert.equal(w.el('siqNotice').hidden, true);
  assert.equal(w.el('siqBadge').textContent, '1');
});

test('画面：お客様への控えだけ失敗したものは、一覧で分かる', async () => {
  const db = d1();
  await add(db, '控えも届いた人', { kind: 'consultation', receipt: { ok: true } });
  const w = await openAdmin(db);
  await w.tab('site-inquiries');
  assert.doesNotMatch(w.el('siqList').textContent, /控えの送信に失敗/);
  await add(db, '控えが届かない人', { kind: 'consultation', receipt: { ok: false } });
  await w.tab('site-inquiries');
  assert.match(w.el('siqList').textContent, /控えが届かない人[^詳]*お客様への控えの送信に失敗/);
  assert.equal(w.el('siqUndelivered').hidden, true, '本部には届いている');
});

test('画面：結果が分からないものを「届いていない」と言い切らない', async () => {
  const db = d1();
  at(db, await add(db, '不明', { mail: null }), 1000);
  const w = await openAdmin(db);
  await w.tab('site-inquiries');
  const help = /<section id="tab-site-inquiries"[\s\S]*?<\/section>/.exec(readFileSync(new URL('../public/admin/index.html', import.meta.url), 'utf8'))[0];
  assert.doesNotMatch(help, /ここにしかありません/);
  assert.match(w.el('siqUndelivered').textContent, /不明[\s\S]*メールの結果が不明/);
  for (const t of [help, w.el('siqNotice').textContent, w.el('siqUndelivered').textContent]) assert.match(t, /届いていない（または届いたか分からない）/);
});

test('画面：50件を超えたら「続きを見る」で残りが足される', async () => {
  const db = d1();
  for (let i = 0; i < 55; i++) at(db, await add(db, `n${i}`), 5000 + i);
  at(db, await add(db, '届かない人', { mail: { ok: false, error: 'timeout' } }), 1000);
  const w = await openAdmin(db);
  await w.tab('site-inquiries');
  assert.equal(w.buttons('siqList', '詳細').length, 50);
  assert.equal(w.el('siqMore').hidden, false);
  await w.press(w.el('siqMore'));
  assert.equal(w.buttons('siqList', '詳細').length, 55, '上に出したものは、続きにも重ねない');
  assert.equal(w.el('siqMore').hidden, true);
});
