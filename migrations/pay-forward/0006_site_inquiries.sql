-- お問い合わせ（/api/contact）と30秒無料診断（/api/consultations）の内容
-- メールより先にここへ残す。メールを送れなかったときは mail_status に印が残り、管理画面で気付ける。
-- 足すだけ・何度流しても同じ。以前の送信の分は、ここには無い。
-- 書くのは functions/_site_inquiries.js、読むのは functions/api/admin/site-inquiries.js。

CREATE TABLE IF NOT EXISTS site_inquiries (
  id TEXT PRIMARY KEY,                 -- UUIDv4
  kind TEXT NOT NULL CHECK(kind IN ('contact', 'consultation')),
  reference TEXT,                      -- 診断の受付番号
  name TEXT NOT NULL,
  company TEXT,
  email TEXT NOT NULL,
  phone TEXT,
  topic TEXT,                          -- お問い合わせ種別 / 優先したい内容
  subject TEXT,                        -- お問い合わせの件名
  message TEXT,                        -- お問い合わせ内容 / 自由記述
  answers TEXT,                        -- 診断の回答。[[問い, 答え], …] の JSON
  consent_id TEXT,                     -- consents.id（残せなかったときは空）
  policy_version TEXT NOT NULL,        -- 同意した版
  consented_at INTEGER NOT NULL,       -- epoch ミリ秒
  dedupe_key TEXT NOT NULL,            -- 中身の指紋。短い間に同じ中身が来たら1行にまとめる
  status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new', 'done')),
  handled_by TEXT,                     -- 対応済みにした管理者
  handled_at INTEGER,
  mail_status TEXT NOT NULL DEFAULT 'pending'
    CHECK(mail_status IN ('pending', 'sent', 'failed')), -- 本部あてのメール。pending のままは結果が分からないもの
  mail_error TEXT,                     -- 失敗の種類だけ（宛先や本文は入れない）
  receipt_status TEXT CHECK(receipt_status IN ('sent', 'failed')), -- 診断のお客様あての控え
  created_at INTEGER NOT NULL,         -- epoch ミリ秒
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_site_inquiries_dedupe ON site_inquiries(dedupe_key, created_at);
CREATE INDEX IF NOT EXISTS idx_site_inquiries_status ON site_inquiries(status, created_at, id);
CREATE INDEX IF NOT EXISTS idx_site_inquiries_created ON site_inquiries(created_at, id);
-- 未対応で、メールが届いていないもの（数件しか無いはず）だけの索引
CREATE INDEX IF NOT EXISTS idx_site_inquiries_undelivered ON site_inquiries(created_at, id)
  WHERE status = 'new' AND mail_status <> 'sent';
