import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { onRequestPost as consult } from '../functions/api/consultations.js';
import { onRequestGet as services } from '../functions/api/pay-forward/services.js';
import { CONSENT_TEXTS, PRIVACY_VERSION } from '../functions/_legal.js';
import { d1 } from './helpers/d1.mjs';

/**
 * 画面の JS（public/js/）そのものを小さな DOM の上で動かし、画面が実際に出すもの・送るものを確かめる。
 * サーバーのテスト（legal-forms.test.mjs）は自前の送信を使うので、画面側が壊れても気付けない。
 */
const pub = (p) => new URL(`../public/${p}`, import.meta.url);
const squash = (s) => s.replace(/\s/g, '');

class El {
  constructor(tag) { Object.assign(this, { tag, attrs: {}, children: [], on: {}, dataset: {}, style: {} }); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'value') this.value = String(v); if (k === 'checked') this.checked = true; }
  addEventListener(k, f) { this.on[k] = f; }
  appendChild(c) { this.children.push(c); return c; }
  removeChild(c) { this.children.splice(this.children.indexOf(c), 1); return c; }
  get firstChild() { return this.children[0]; }
  get id() { return this.attrs.id; }
  get text() { return this.children.map((c) => (typeof c === 'string' ? c : c.text)).join(''); }
  all(f) { return this.children.filter((c) => c instanceof El).flatMap((c) => [...(f(c) ? [c] : []), ...c.all(f)]); }
  focus() {}
}

/** 診断の画面を開く。session は前に開いたときの sessionStorage */
let opened = 0;
async function openWizard(session = {}, mail = () => new Response('{}', { status: 200 })) {
  const root = new El('div');
  root.dataset.policyVersion = /data-policy-version="([^"]*)"/.exec(readFileSync(pub('hearing.html'), 'utf8'))[1];
  const store = new Map(Object.entries({ 'tusg-consultation-started-at': String(Date.now() - 60000), ...session }));
  const db = d1();
  const env = { TUSG_DB: db, RESEND_API_KEY: 'x', RESEND_FROM_EMAIL: 'no-reply@example.com', CONTACT_TO_EMAIL: 'to@example.com' };
  const got = { root, db, posts: [], statuses: [] };
  Object.assign(globalThis, {
    document: {
      createElement: (t) => new El(t), createTextNode: (t) => t,
      getElementById: (id) => (id === 'consultation-root' ? root : root.all((e) => e.id === id)[0] ?? null),
    },
    sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    window: { scrollTo() {} },
    fetch: async (url, init) => {
      if (url !== '/api/consultations') return mail(JSON.parse(init.body));
      got.posts.push(JSON.parse(init.body));
      const headers = { ...init.headers, 'cf-connecting-ip': `198.51.100.${opened}` };
      const r = await consult({ request: new Request(`https://tusg.co.jp${url}`, { ...init, headers }), env });
      got.statuses.push(r.status);
      return r;
    },
  });
  await import(`${pub('js/consultation/app.js')}?t=${++opened}`);
  got.saved = () => JSON.parse(store.get('tusg-consultation-v1'));
  got.click = async (label) => {
    const [b] = root.all((e) => e.tag === 'button' && e.text.includes(label));
    assert.ok(b, `「${label}」のボタンが無い：${root.text.slice(0, 80)}`);
    await b.on.click();
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  got.type = (id, value) => root.all((e) => e.id === id)[0].on.input({ target: { value } });
  got.boxes = () => root.all((e) => e.tag === 'label' && e.attrs.class === undefined && e.className === 'wiz-consent')
    .map((l) => ({ text: l.text, links: l.all((e) => e.tag === 'a').map((a) => a.attrs.href), input: l.all((e) => e.tag === 'input')[0] }));
  got.check = (i, on = true) => got.boxes()[i].input.on.change({ target: { checked: on } });
  got.links = () => root.all((e) => e.tag === 'a').map((e) => e.attrs.href);
  return got;
}
async function toConfirm(w) {
  await w.click('診断を始める');
  await w.click('ホームページ');
  await w.click('次へ');
  await w.click('次へ');
  await w.click('整理結果を見る');
  await w.click('この内容で相談する');
  assert.match(w.root.text, /IPアドレスとブラウザの情報も記録します/);
  w.type('c-company', '見本');
  w.type('c-name', '見本 太郎');
  w.type('c-email', 'a@example.com');
  await w.click('入力内容を確認する');
}
const rows = (db) => db.raw.prepare('SELECT kind, version, screen_text, email FROM consents ORDER BY rowid').all().map((x) => ({ ...x }));

test('診断の画面：同意は2つとも、最初は入っていない。文は _legal.js と同じで、入れなければ送れない', async () => {
  const w = await openWizard();
  await toConfirm(w);
  const boxes = w.boxes();
  assert.deepEqual(boxes.map((b) => squash(b.text)), [CONSENT_TEXTS.consultation, CONSENT_TEXTS.marketing].map(squash));
  assert.deepEqual(boxes.map((b) => Boolean(b.input.checked)), [false, false]);
  assert.deepEqual(w.saved().answers.consent, { privacy: false, marketing: false });
  await w.click('この内容で相談を送信する');
  assert.equal(w.posts.length, 0);
  assert.match(w.root.text, /プライバシーポリシーへの同意が必要です/);
});

test('診断の画面：画面が実際に送る内容で、サーバーが受け付け、同意が残る', async () => {
  for (const marketing of [false, true]) {
    const w = await openWizard();
    await toConfirm(w);
    w.check(0);
    if (marketing) w.check(1);
    await w.click('この内容で相談を送信する');
    assert.deepEqual(w.statuses, [200], w.root.text.slice(-200));
    assert.equal(w.posts[0].policy_version, PRIVACY_VERSION);
    assert.deepEqual(w.posts[0].consent, { privacy: true, marketing });
    assert.deepEqual(rows(w.db), (marketing ? ['consultation', 'marketing'] : ['consultation']).map((kind) =>
      ({ kind, version: PRIVACY_VERSION, screen_text: CONSENT_TEXTS[kind], email: 'a@example.com' })));
    assert.match(w.root.text, /ご相談を受け付けました/);
  }
});

test('診断の画面：控えのメールは、送れたときだけ「お送りしました」と出す', async () => {
  const SENT = /自動返信メールをお送りしました/;
  const UNSURE = /確認のメールをお送りできなかった可能性があります/;
  const fail = () => new Response('{}', { status: 500 });
  for (const [mail, yes, no] of [[undefined, SENT, UNSURE], [fail, UNSURE, SENT], [(m) => (m.to[0] === 'a@example.com' ? fail() : new Response('{}')), UNSURE, SENT]]) {
    const w = await openWizard({}, mail);
    await toConfirm(w);
    w.check(0);
    await w.click('この内容で相談を送信する');
    assert.deepEqual(w.statuses, [200]);
    const again = await openWizard({ 'tusg-consultation-v1': JSON.stringify(w.saved()) }); // 完了の画面を開き直す
    for (const { root } of [w, again]) {
      assert.match(root.text, /ご相談を受け付けました。受付番号\S+/);
      assert.match(root.text, yes);
      assert.doesNotMatch(root.text, no);
    }
  }
});

test('診断の画面：前の版で入れた同意は外す。同じ版で入れた同意は残す', async () => {
  const first = await openWizard();
  await toConfirm(first);
  first.check(0);
  first.check(1);
  const same = first.saved();
  assert.deepEqual(same.answers.consent, { privacy: true, marketing: true });

  for (const [policy_version, kept] of [[PRIVACY_VERSION, true], ['2026-06-30', false], [undefined, false]]) {
    const w = await openWizard({ 'tusg-consultation-v1': JSON.stringify({ ...same, policy_version }) });
    assert.deepEqual(w.boxes().map((b) => Boolean(b.input.checked)), [kept, kept], String(policy_version));
    if (kept) continue;
    await w.click('この内容で相談を送信する');
    assert.equal(w.posts.length, 0);
  }
});

test('診断の画面：同意の文のリンクの行き先（ページと #の印）がある', async () => {
  const w = await openWizard();
  await toConfirm(w);
  assert.deepEqual(w.boxes()[0].links, ['/privacy', '/privacy#gaikoku']);
  for (const href of w.links().filter((h) => h.startsWith('/'))) {
    const [path, hash] = href.split('#');
    const file = pub(`${path.slice(1).replace(/\.html$/, '')}.html`);
    assert.ok(existsSync(file), href);
    if (hash) assert.ok(readFileSync(file, 'utf8').includes(`id="${hash}"`), `${href} の印が無い`);
  }
});

/** 申込みの画面を開く。要素は apply.html にある id だけ */
async function openApply(db) {
  const html = readFileSync(pub('pay-forward/apply.html'), 'utf8');
  const els = new Map([...html.matchAll(/<[a-z]+\b[^>]*\bid="([^"]+)"[^>]*>/g)].map((m) => {
    const e = new El('x');
    if (/display:\s*none/.test(m[0])) e.style.display = 'none';
    return [m[1], e];
  }));
  vm.runInNewContext(readFileSync(pub('js/pay-forward/apply.js'), 'utf8'), {
    URL, console, location: { href: 'https://tusg.co.jp/pay-forward/apply' },
    document: { getElementById: (id) => els.get(id) ?? null, createElement: () => new El('x') },
    fetch: () => services({ env: { TUSG_DB: db, PAY_FORWARD_ENABLED: 'true', TUSG_STRIPE_SECRET_KEY: 'x' } }),
  });
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.match(/id="no-services"[\s\S]*?<\/(?:div|section)>/.exec(html)[0], /お申込みいただけるサービスはありません[\s\S]*href="\/contact/);
  const shown = (id) => els.get(id).style.display !== 'none';
  return { form: shown('apply-form'), none: shown('no-services'), chosen: els.get('service').value };
}

test('申込みの画面：申し込める商品が0件なら案内だけ、あればフォームを出す', async () => {
  const db = d1();
  db.raw.exec(`UPDATE services SET is_published = (service_type = 'quote_required');
    INSERT INTO services (slug, name, service_type, default_min_amount, is_published, created_at, updated_at)
    VALUES ('test-instant', '動作確認', 'instant', 1000, 1, 0, 0);`);
  assert.deepEqual(await openApply(db), { form: false, none: true, chosen: undefined });
  db.raw.exec(`UPDATE services SET slug = 'monthly' WHERE slug = 'test-instant'`);
  assert.deepEqual(await openApply(db), { form: true, none: false, chosen: 'monthly' });
});
