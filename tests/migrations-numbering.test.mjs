import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * 🔴 移行（マイグレーション）の番号で事故らないための歯止め（2026-12-22）。
 * 実行: `npm test`（これだけなら `node --test tests/migrations-numbering.test.mjs`）
 *
 * **同じ番号の移行が2つあると、片方が本番に流れないまま残る。** 本番の D1 に表・列が
 * できないまま新しいコードが当たり、画面が落ちる。
 *
 * この歯止めは BridgePace で起きた事故から来ている。あちらでは**2日で2回**起きた：
 *   - 2026-12-20：`0143` を作ったが、別の作業の 0143〜0147 が先に入り `0148` へ振り直し
 *   - 2026-12-22：`0149` を作ったが、別の作業の `0149_line_broadcast_lists.sql` と衝突し `0150` へ
 *
 * 1回目のあと「マージ直前に `ls migrations/` を見る」と記録に書いたが、2日で2回目が起きた。
 * **人の注意に頼る歯止めは、3回目を止められない。** だからテストで落とす。
 *
 * このリポジトリの移行は、**人が1本ずつ手で流す**
 * （`wrangler d1 execute tusg-main --remote --file=migrations/pay-forward/NNNN_*.sql`。
 * wrangler.toml の「D1 データベース」の手順）。この流し方は「どこまで流したか」を D1 に残さない。
 * 頼りは**ファイル名の番号の順**だけなので、番号が重なる・飛ぶ・桁がずれると、流し忘れと
 * 順番の取り違えに気付けない。
 *
 * 見る範囲：`migrations/` の下にある .sql を全部。**フォルダー1つ＝連番1つ**として見る
 * （`migrations/pay-forward/`。フォルダーが増えたら、増えた分も自動で見る。
 * `migrations/` の直下に置かれた .sql も1つの連番として見る）。
 *
 * 🔴 **落ちたときの直し方**（番号を小さいほうに合わせないこと。本番へ流したファイルの
 *    名前は変えないこと——流した記録が残らないので、名前を変えると「まだ流していない移行」に
 *    見えて、もう一度流してしまう）：
 *      1. `ls migrations/<フォルダー>/` でいちばん大きい番号を見る
 *      2. **自分が後から作ったほうを、その次の番号に**振り直す（`git mv`）
 *      3. その番号を書いている所を全部直す
 *         → `grep -rn "<古い番号>_" --include=*.md --include=*.toml --include=*.js --include=*.mjs .`
 *    記録：docs/2026-12-22_移行番号の歯止め.md
 *    （わざと壊して確かめた道具と結果：docs/2026-12-22_移行番号の歯止め/）
 */

const root = fileURLToPath(new URL('..', import.meta.url));
const base = join(root, 'migrations');

// 🔴 すでにあって直せないもの（新しく足さないこと）。空なら何も許していない。
//    **番号ではなく「その組み合わせ」で許す。** 番号で許すと、同じ番号に3本目を足しても
//    黙って通ってしまう（歯止めが知らないうちに無効になるのが、いちばん悪い）。
//    書き方は `migrations/` から見た道で：
//      ALLOW_DUP       … [['pay-forward/0005_a.sql', 'pay-forward/0005_b.sql']]（その2本の組だけ許す）
//      ALLOW_BAD_NAMES … ['pay-forward/0005_Drift-2026.sql']
const ALLOW_DUP = [];
const ALLOW_BAD_NAMES = [];

// いま main にある本数（pay-forward の 0001〜0004）。移行は足すだけで、減ることは無い。
// これを下回ったら、消したか、読み先を間違えている
const AT_LEAST = 4;

const NAME = /^[0-9]{4}_[a-z0-9_]+\.sql$/;

/** migrations/ の下を全部歩き、.sql のあるフォルダーごとにまとめる（フォルダー1つ＝連番1つ） */
function walk(dir, rel) {
  const here = [];
  const below = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const childRel = rel === '' ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) below.push(...walk(join(dir, e.name), childRel));
    // 大文字の `.SQL` も拾う（拾ったうえで、名前の体裁のテストで落とす）
    else if (/\.sql$/i.test(e.name)) here.push(e.name);
  }
  const mine = here.length > 0 ? [{ rel, dir, files: here.sort() }] : [];
  return [...mine, ...below].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

const GROUPS = existsSync(base) ? walk(base, '') : [];
/** `migrations/` から見た道（落ちたときに、どのフォルダーのどのファイルかが分かるように） */
const pathOf = (g, f) => (g.rel === '' ? f : `${g.rel}/${f}`);
const ALL = GROUPS.flatMap((g) => g.files.map((f) => pathOf(g, f)));
/** 先頭の番号。`_` の前が数字だけでなければ null（名前の体裁のテストが落とす） */
const numOf = (f) => (/^[0-9]+_/.test(f) ? Number.parseInt(f, 10) : null);
const pad = (n) => String(n).padStart(4, '0');
const sameSet = (a, b) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);
const list = (xs) => xs.map((x) => `\n  - ${x}`).join('');

test(`移行が ${AT_LEAST} 本以上ある（読めていることの確認）`, () => {
  // 読み先を間違えて 0件になると、下のテストが全部「通ってしまう」
  assert.ok(
    ALL.length >= AT_LEAST,
    `${base} の下の .sql が ${ALL.length} 本しか無い（${AT_LEAST} 本以上あるはず）。消したか、読み先を間違えている`,
  );
});

test('🔴 同じ番号の移行が2つ無い（フォルダーごと）', () => {
  const dup = [];
  for (const g of GROUPS) {
    const seen = new Map();
    for (const f of g.files) {
      const n = numOf(f);
      if (n !== null) seen.set(n, [...(seen.get(n) ?? []), f]);
    }
    for (const [n, fs] of seen) {
      if (fs.length < 2) continue;
      const paths = fs.map((f) => pathOf(g, f));
      if (ALLOW_DUP.some((allowed) => sameSet(allowed, paths))) continue;
      dup.push(`migrations/${g.rel === '' ? '' : `${g.rel}/`} の ${pad(n)}: ${fs.join(' と ')}`);
    }
  }
  // ここが落ちたら、**後から作ったほうを、いちばん大きい番号の次に**振り直す。
  // 片方を消したり、小さいほうに合わせたりしないこと
  assert.deepEqual(
    dup,
    [],
    `同じ番号の移行が2つある:${list(dup)}\n直し方: 後から作ったほうを、そのフォルダーのいちばん大きい番号の次に振り直す（このファイルの冒頭）`,
  );
});

test('名前の体裁が揃っている（4けた＋_＋小文字＋.sql）', () => {
  // 桁が違うと並び順が変わる（`150_x.sql` は、`ls` では `0151_y.sql` より後ろに並ぶ。
  // 番号は 150 のほうが小さいのに）。手で1本ずつ流すとき、`ls` の順と番号の順が食い違う
  const bad = ALL.filter((p) => !NAME.test(p.split('/').pop()) && !ALLOW_BAD_NAMES.includes(p));
  assert.deepEqual(bad, [], `名前の体裁が違う（4けたの番号＋_＋英小文字・数字・_＋.sql にする）:${list(bad)}`);
});

test('番号が飛んでいない（フォルダーごと。先頭は 0000 か 0001）', () => {
  // 飛んでいたら、2人が別の番号で足したか、誰かが消したかのどちらか。
  // どちらも「気付かないまま本番に出る」手前なので、ここで止める
  const bad = [];
  for (const g of GROUPS) {
    const ns = [...new Set(g.files.map(numOf).filter((n) => n !== null))].sort((a, b) => a - b);
    if (ns.length === 0) continue;
    const where = `migrations/${g.rel === '' ? '' : `${g.rel}/`}`;
    if (ns[0] > 1) bad.push(`${where} の先頭が ${pad(ns[0])}（0000 か 0001 から始める）`);
    for (let i = ns[0]; i <= ns[ns.length - 1]; i++) if (!ns.includes(i)) bad.push(`${where} に ${pad(i)} が無い`);
  }
  assert.deepEqual(bad, [], `番号が飛んでいる:${list(bad)}`);
});

test('中身が空の移行が無い', () => {
  const empty = [];
  for (const g of GROUPS) {
    for (const f of g.files) {
      if (!readFileSync(join(g.dir, f), 'utf8').replace(/--.*$/gm, '').trim().includes(';')) empty.push(pathOf(g, f));
    }
  }
  assert.deepEqual(empty, [], `SQL の文が1つも無い移行がある:${list(empty)}`);
});

test('🔴 ADD COLUMN に NOT NULL を付けるなら、DEFAULT も付ける', () => {
  // SQLite は、既定値の無い NOT NULL の列を、行のある表には後から足せない
  // （既にある行に何を入れるか決まらないため）。手元の空の表では通り、本番で落ちる型
  const bad = [];
  for (const g of GROUPS) {
    for (const f of g.files) {
      for (const stmt of readFileSync(join(g.dir, f), 'utf8').replace(/--.*$/gm, '').split(';')) {
        if (!/ALTER\s+TABLE[\s\S]+?\sADD\s/i.test(stmt)) continue;
        if (/NOT\s+NULL/i.test(stmt) && !/DEFAULT/i.test(stmt)) {
          bad.push(`${pathOf(g, f)}: ${stmt.trim().replace(/\s+/g, ' ').slice(0, 80)}`);
        }
      }
    }
  }
  assert.deepEqual(bad, [], `既定値の無い NOT NULL の列を足している（DEFAULT を付ける）:${list(bad)}`);
});

test('🔴 流し方の手順に、移行が全部載っている', () => {
  // 手で1本ずつ流すので、手順に載っていない移行は流し忘れる
  // （0004・0005 は、足したときに手順へ書き足されず、0001〜0003 だけが載ったままになっていた）
  const everyFile = ['docs/pay-forward/admin-setup.md', 'public/admin/admin.js'];
  const missing = [];
  for (const doc of everyFile) {
    const text = readFileSync(join(root, doc), 'utf8');
    for (const p of ALL) if (!text.includes(`migrations/${p}`)) missing.push(`${doc} に migrations/${p} が無い`);
  }
  // wrangler.toml は「0004 以降も番号の順に流す。最新は …」と書く形なので、いちばん新しい1本の名前を見る
  const toml = readFileSync(join(root, 'wrangler.toml'), 'utf8');
  for (const g of GROUPS) {
    const newest = g.files[g.files.length - 1];
    if (!toml.includes(newest)) missing.push(`wrangler.toml に、いちばん新しい ${pathOf(g, newest)} の名前が無い`);
  }
  assert.deepEqual(missing, [], `移行を足したのに、流し方の手順へ書き足していない:${list(missing)}`);
});
