#!/usr/bin/env node
// 移行番号の歯止め（tests/migrations-numbering.test.mjs）を、わざと壊して確かめる。
//
// 1件ずつ：壊す → `npm test` を流す → どのテストが落ち、どの行が出たか → 戻す → 元どおりか。
// 「通った」では歯止めを確かめられない。守っているものを壊して、落ちるのを見る。
//
// 使い方（リポジトリの直下で）:
//   node docs/2026-12-22_移行番号の歯止め/break-and-check.mjs > docs/2026-12-22_移行番号の歯止め/break-and-check.result.txt
//   （要点は標準出力へ。`npm test` の出力の全文は、このフォルダーの break-and-check.full-output.txt へ書く）
//
// 壊し方に出てくる名前（0004_inquiries.sql など）は、2026-12-22 の main（pay-forward の 0001〜0004）に合わせてある。
// 移行が増えたあとに流すなら、名前と番号を今のものに直すこと
//
// 🔴 作業場の migrations/ を本当に書き換え、git で戻す（git checkout -- migrations と git clean）。
//    だから migrations/ に手元の変更があると始めない。本番にも手元の D1 にも触らない（wrangler を呼ばない）
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const mig = path.join(root, 'migrations');
const pf = path.join(mig, 'pay-forward');
const testFile = path.join(root, 'tests/migrations-numbering.test.mjs');

const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
const say = (line = '') => process.stdout.write(`${line}\n`);
const full = [];

if (git('status', '--porcelain', '--', 'migrations').trim() !== '') {
  console.error('migrations/ に手元の変更があるので始めない（戻すときに git checkout / git clean を使うため）。先にコミットするか退けること');
  process.exit(2);
}
const statusBefore = git('status', '--porcelain');
const testBefore = fs.readFileSync(testFile, 'utf8');

function restore() {
  git('checkout', '--', 'migrations');
  git('clean', '-fdq', '--', 'migrations');
  if (fs.readFileSync(testFile, 'utf8') !== testBefore) fs.writeFileSync(testFile, testBefore);
  return git('status', '--porcelain') === statusBefore;
}

/** `npm test` をそのまま流す。落ちたテストの名前と、出力の全文を返す */
function npmTest() {
  const run = spawnSync('npm', ['test'], { cwd: root, encoding: 'utf8' });
  const text = `${run.stdout ?? ''}${run.stderr ?? ''}`.replace(/\u001b\[[0-9;]*m/g, '');
  const failed = [...text.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]);
  const count = (key) => (text.match(new RegExp(`^# ${key} (\\d+)$`, 'm')) ?? ['', '—'])[1];
  const consultation = (text.match(/^.*\d+ passed, \d+ failed.*$/m) ?? ['（consultation の集計の行が無い）'])[0].trim();
  return { code: run.status, text, failed, summary: `consultation: ${consultation}／node --test: tests ${count('tests')}・pass ${count('pass')}・fail ${count('fail')}` };
}
const keep = (title, r) => full.push(`${'='.repeat(100)}\n== ${title}\n== exit ${r.code}\n${'='.repeat(100)}\n${r.text}`);
const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(mig, rel)), { recursive: true }); fs.writeFileSync(path.join(mig, rel), text); };
const edit = (file, from, to) => {
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`${file} に目印の行が無い: ${from}`);
  fs.writeFileSync(file, text.replace(from, to));
};

// must＝落ちるはずのテスト（名前の一部）。line＝出るはずの行（の一部）
const T = {
  count: '本以上ある（読めていることの確認）',
  dup: '同じ番号の移行が2つ無い',
  name: '名前の体裁が揃っている',
  gap: '番号が飛んでいない',
  empty: '中身が空の移行が無い',
  notNull: 'ADD COLUMN に NOT NULL を付けるなら',
};
const cases = [
  { name: '同じ番号の .sql を1本足す（pay-forward/0004_dup_check.sql。0004 が2本）', must: [T.dup], line: 'migrations/pay-forward/ の 0004: 0004_dup_check.sql と 0004_inquiries.sql',
    break: () => put('pay-forward/0004_dup_check.sql', '-- わざと壊す\nSELECT 1;\n') },
  { name: '番号を1つ飛ばして足す（pay-forward/0006_gap.sql。0005 が無い）', must: [T.gap], line: 'migrations/pay-forward/ に 0005 が無い',
    break: () => put('pay-forward/0006_gap.sql', 'SELECT 1;\n') },
  { name: '桁の足りない名前（pay-forward/5_short.sql）', must: [T.name], line: '- pay-forward/5_short.sql',
    break: () => put('pay-forward/5_short.sql', 'SELECT 1;\n') },
  { name: '大文字・ハイフンの名前（pay-forward/0005_Bad-Name.sql）', must: [T.name], line: '- pay-forward/0005_Bad-Name.sql',
    break: () => put('pay-forward/0005_Bad-Name.sql', 'SELECT 1;\n') },
  { name: '拡張子が大文字（pay-forward/0005_upper.SQL）', must: [T.name], line: '- pay-forward/0005_upper.SQL',
    break: () => put('pay-forward/0005_upper.SQL', 'SELECT 1;\n') },
  { name: '中身がコメントだけ（pay-forward/0005_empty.sql）', must: [T.empty], line: '- pay-forward/0005_empty.sql',
    break: () => put('pay-forward/0005_empty.sql', '-- あとで書く\n') },
  { name: '既定値の無い NOT NULL の列を足す（pay-forward/0005_notnull.sql）', must: [T.notNull], line: 'pay-forward/0005_notnull.sql: ALTER TABLE services ADD COLUMN memo TEXT NOT NULL',
    break: () => put('pay-forward/0005_notnull.sql', 'ALTER TABLE services ADD COLUMN memo TEXT NOT NULL;\n') },
  { name: '新しいフォルダーに同じ番号を2本（migrations/other/0001_a.sql と 0001_b.sql）', must: [T.dup], line: 'migrations/other/ の 0001: 0001_a.sql と 0001_b.sql',
    break: () => { put('other/0001_a.sql', 'SELECT 1;\n'); put('other/0001_b.sql', 'SELECT 1;\n'); } },
  { name: 'migrations/ の直下に同じ番号を2本（0001_root_a.sql と 0001_root_b.sql）', must: [T.dup], line: 'migrations/ の 0001: 0001_root_a.sql と 0001_root_b.sql',
    break: () => { put('0001_root_a.sql', 'SELECT 1;\n'); put('0001_root_b.sql', 'SELECT 1;\n'); } },
  { name: 'migrations/ の直下に、先頭が 0003 の .sql を1本（0003_root.sql）', must: [T.gap], line: 'migrations/ の先頭が 0003',
    break: () => put('0003_root.sql', 'SELECT 1;\n') },
  { name: '途中の1本を消す（pay-forward/0002_seed_assumptions.sql）', must: [T.gap, T.count], line: 'migrations/pay-forward/ に 0002 が無い',
    break: () => fs.rmSync(path.join(pf, '0002_seed_assumptions.sql')) },
  { name: '最後の1本を消す（pay-forward/0004_inquiries.sql。番号は飛ばないが本数が減る）', must: [T.count], line: '3 本しか無い',
    break: () => fs.rmSync(path.join(pf, '0004_inquiries.sql')) },
  { name: '読み先が無い（migrations/ を別の名前にする）', must: [T.count], line: '0 本しか無い',
    break: () => fs.renameSync(mig, `${mig}_moved`), undo: () => fs.renameSync(`${mig}_moved`, mig) },
];

let good = 0;
let bad = 0;
const verdict = (ok, text) => { if (ok) good += 1; else bad += 1; return ok ? `期待どおり（${text}）` : `🔴 期待と違う（${text}）`; };

say(`# 歯止めをわざと壊して確かめた結果（${new Date().toISOString()}）`);
say(`# 作業場: ${git('rev-parse', '--abbrev-ref', 'HEAD').trim()} @ ${git('rev-parse', '--short', 'HEAD').trim()}・node ${process.version}`);
say('# 流したもの: npm test（＝package.json の test）');
say();
const first = npmTest();
keep('壊す前', first);
say(`## 壊す前: exit ${first.code}・${first.summary} → ${verdict(first.code === 0 && first.failed.length === 0, '全部通る')}`);
say();

cases.forEach((c, i) => {
  c.break();
  const r = npmTest();
  keep(`${String(i + 1).padStart(2, '0')} ${c.name}`, r);
  c.undo?.();
  const restored = restore();
  const missing = c.must.filter((m) => !r.failed.some((f) => f.includes(m)));
  const line = r.text.split('\n').find((l) => l.includes(c.line));
  const ok = r.code !== 0 && missing.length === 0 && line !== undefined && restored;
  say(`## ${String(i + 1).padStart(2, '0')} ${c.name}`);
  say(`  結果: ${verdict(ok, `exit ${r.code}・${r.summary}`)}`);
  say(`  落ちたテスト:${r.failed.map((f) => `\n    not ok: ${f}`).join('')}`);
  if (missing.length > 0) say(`  🔴 落ちるはずなのに落ちなかった: ${missing.join('／')}`);
  say(`  出た行: ${line === undefined ? `🔴（出ていない: ${c.line}）` : line.trim()}`);
  say(`  戻したあとの git status: ${restored ? '壊す前と同じ' : '🔴 違う'}`);
  say();
});

// 許可リスト：その組み合わせだけ許す。3本目を足したら、また落ちる
put('pay-forward/0004_dup_check.sql', 'SELECT 1;\n');
edit(testFile, 'const ALLOW_DUP = [];', "const ALLOW_DUP = [['pay-forward/0004_inquiries.sql', 'pay-forward/0004_dup_check.sql']];");
const allowed = npmTest();
keep('許可リストにその組を入れ、その2本がある', allowed);
say('## 許可リストに「pay-forward/0004_inquiries.sql と pay-forward/0004_dup_check.sql」の組を入れ、その2本がある');
say(`  結果: ${verdict(allowed.code === 0 && allowed.failed.length === 0, `その組は通る。exit ${allowed.code}・${allowed.summary}`)}`);
put('pay-forward/0004_third.sql', 'SELECT 1;\n');
const third = npmTest();
keep('許可リストの組に、同じ番号の3本目を足す', third);
const thirdLine = third.text.split('\n').find((l) => l.includes('0004_third.sql') && l.includes(' と '));
say('## そこへ同じ番号の3本目（pay-forward/0004_third.sql）を足す');
say(`  結果: ${verdict(third.code !== 0 && third.failed.some((f) => f.includes(T.dup)) && thirdLine !== undefined, `「同じ番号」がまた落ちる。exit ${third.code}・${third.summary}`)}`);
say(`  出た行: ${thirdLine?.trim() ?? '🔴（出ていない）'}`);
say(`  戻したあとの git status: ${restore() ? '壊す前と同じ' : '🔴 違う'}`);
say();

const last = npmTest();
keep('全部戻したあと', last);
say(`## 全部戻したあと: exit ${last.code}・${last.summary} → ${verdict(last.code === 0 && last.failed.length === 0, '全部通る')}`);
say(`  git status --porcelain が壊す前と同じ: ${git('status', '--porcelain') === statusBefore ? 'はい' : '🔴 いいえ'}`);
say();
say(`# まとめ: 期待どおり ${good} 件／期待と違う ${bad} 件`);
fs.writeFileSync(path.join(here, 'break-and-check.full-output.txt'), `${full.join('\n\n')}\n`);
process.exit(bad === 0 ? 0 : 1);
