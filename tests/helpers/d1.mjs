import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const MIG = new URL('../../migrations/pay-forward/', import.meta.url);

/** 移行を全部流した、手元だけの D1 の代わり */
export function d1({ consents = true } = {}) {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(MIG).sort()) {
    if (!consents && f.includes('consents')) continue;
    db.exec(readFileSync(new URL(f, MIG), 'utf8'));
  }
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => (db.prepare(sql).run(...args), { success: true }),
  });
  return { raw: db, prepare: (sql) => stmt(sql) };
}
