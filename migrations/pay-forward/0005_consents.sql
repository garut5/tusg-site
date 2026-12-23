-- フォームで同意をいただいた記録（お問い合わせ・30秒無料診断・ご案内のメール）
-- 足すだけ。更新・削除の処理は作らない。以前の送信の分は記録が無いので、埋めない。
-- 同意はメールの送信より先に残す。このため、メールを送れなかった（画面に送信の失敗を出した）分の行も含む。
-- 送り直すと行は増える。subject_ref の受付番号も、送れなかった分はお客様と本部のどちらにも届いていない。
-- 書くのは functions/_legal.js の recordConsent だけ。

CREATE TABLE IF NOT EXISTS consents (
  id TEXT PRIMARY KEY,                 -- UUIDv4
  kind TEXT NOT NULL,                  -- contact / consultation / marketing
  doc TEXT NOT NULL,                   -- privacy
  version TEXT NOT NULL,               -- 版（/policies/privacy-<版> に固定の本文がある）
  body_sha256 TEXT NOT NULL,           -- その版の本文の指紋
  screen_text TEXT NOT NULL,           -- 画面に出した同意の文
  email TEXT NOT NULL,
  company TEXT,
  subject_ref TEXT,                    -- 診断の受付番号
  ip TEXT,
  user_agent TEXT,
  created_at INTEGER NOT NULL          -- epoch ミリ秒
);

CREATE INDEX IF NOT EXISTS idx_consents_email ON consents(email, created_at);
