// お問い合わせと30秒無料診断の内容を D1（site_inquiries）に残す。
//
// 順番は「残す → メール → 結果の印」。残せなくてもメールは送り、メールが送れなくても残っていれば受け付ける。
// 名前・連絡先・本文は、ログにもエラーの文にも出さない。

/** この間に同じ中身がもう一度来たら、二度押し・送り直しとみなして1件にまとめる */
export const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
export const MAIL_TIMEOUT_MS = 10 * 1000;
/** 結果の印が付かないままこの時間がたったら、送っている最中ではなく、途中で止まったとみなす */
export const PENDING_GRACE_MS = 2 * 60 * 1000;

const text = (v) => {
  if (typeof v !== "string") return null;
  return v.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "").trim() || null;
};

async function fingerprint(values) {
  const bytes = new TextEncoder().encode(JSON.stringify(values));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 1件残す。
 * 返すもの：
 *   { id }                                残せた
 *   { id, reference, receiptSent }        同じ中身がさっき届いているが、本部へのメールが出ていない。呼んだ側が送り直す
 *   { duplicate: true, reference, receiptSent }  同じ中身がさっき届いていて、することは無い
 *   null                                  残せなかった
 *
 * @param {D1Database|undefined} db
 * @param {{kind: "contact"|"consultation", reference?: string, name: string, company?: string, email: string,
 *          phone?: string, topic?: string, subject?: string, message?: string, answers?: [string, string][],
 *          consent: {id: string|null, version: string, at: number}}} q
 */
export async function saveInquiry(db, q) {
  try {
    const body = [q.name, q.company, q.email, q.phone, q.topic, q.subject, q.message].map(text);
    const answers = q.answers?.length ? JSON.stringify(q.answers) : null;
    const key = await fingerprint([q.kind, ...body, answers]);
    const id = crypto.randomUUID();
    const now = Date.now();
    // 「無ければ足す」を1文で行う（同時に2回来ても1行）
    const r = await db
      .prepare(
        `INSERT INTO site_inquiries
           (id, kind, reference, name, company, email, phone, topic, subject, message, answers,
            consent_id, policy_version, consented_at, dedupe_key, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM site_inquiries WHERE dedupe_key = ? AND created_at > ?)`
      )
      .bind(id, q.kind, q.reference || null, ...body, answers,
        q.consent.id, q.consent.version, q.consent.at, key, now, now,
        key, now - DUPLICATE_WINDOW_MS)
      .run();
    if (r.meta.changes > 0) return { id };

    const prev = await db
      .prepare(`SELECT id, reference, receipt_status FROM site_inquiries WHERE dedupe_key = ? ORDER BY created_at DESC LIMIT 1`)
      .bind(key)
      .first();
    const before = { reference: prev.reference, receiptSent: prev.receipt_status === "sent" };
    // 送り直しの権利は、同時に来ても1通だけが取れる
    const claim = await db
      .prepare(
        `UPDATE site_inquiries SET mail_status = 'pending', mail_error = NULL, updated_at = ?
         WHERE id = ? AND (mail_status = 'failed' OR (mail_status = 'pending' AND updated_at < ?))`
      )
      .bind(now, prev.id, now - PENDING_GRACE_MS)
      .run();
    return claim.meta.changes > 0 ? { id: prev.id, ...before } : { duplicate: true, ...before };
  } catch (e) {
    console.error(`inquiry: save failed (${q.kind}):`, e?.message || e);
    return null;
  }
}

/** メールの結果の印を付ける。付けられなければ pending（結果が不明）のまま残る */
export async function markMail(db, id, { mail, receipt }) {
  try {
    await db
      .prepare(
        `UPDATE site_inquiries SET mail_status = ?, mail_error = ?, receipt_status = ?, updated_at = ? WHERE id = ?`
      )
      .bind(mail.ok ? "sent" : "failed", mail.ok ? null : mail.error, receipt ? (receipt.ok ? "sent" : "failed") : null,
        Date.now(), id)
      .run();
  } catch (e) {
    console.error("inquiry: mail status update failed:", e?.message || e);
  }
}

/** Resend で1通送る。投げずに結果を返す。error は失敗の種類だけ（Resend の説明文には宛先が入ることがある） */
export async function sendMail(env, body) {
  let error;
  try {
    if (!env.RESEND_API_KEY) return { ok: false, error: "not_configured" };
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(MAIL_TIMEOUT_MS),
    });
    if (res.ok) return { ok: true };
    const { name } = await res.json().catch(() => ({}));
    error = `Resend ${res.status}${/^[a-z_]{1,60}$/.test(name) ? ` ${name}` : ""}`;
  } catch (e) {
    error = e?.name === "TimeoutError" ? "timeout" : "network";
  }
  return { ok: false, error };
}
