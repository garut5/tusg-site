import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const MIG = new URL('../../migrations/pay-forward/', import.meta.url);

/**
 * 移行を全部流した、手元だけの D1 の代わり。
 * 本物と同じく、1文ごとに順番を譲る（同時に来た送信が、文と文のあいだに入り込む）。
 * failOn に合う文だけ失敗させられる。流れた文は seen に残る（後から足してよい）
 */
export function d1({ consents = true, inquiries = true, failOn = null } = {}) {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(MIG).sort()) {
    if (!consents && f.includes('consents')) continue;
    if (!inquiries && f.includes('site_inquiries')) continue;
    db.exec(readFileSync(new URL(f, MIG), 'utf8'));
  }
  const self = { raw: db, seen: [], failOn, prepare: (sql) => stmt(sql) };
  const go = async (sql, args, how) => {
    await new Promise((r) => setImmediate(r));
    self.seen.push({ sql, args });
    if (self.failOn?.test(sql)) throw new Error('D1_ERROR: わざと失敗させた');
    return db.prepare(sql)[how](...args);
  };
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => ({ results: await go(sql, args, 'all') }),
    first: async () => (await go(sql, args, 'get')) ?? null,
    run: async () => {
      const r = await go(sql, args, 'run');
      return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });
  return self;
}
