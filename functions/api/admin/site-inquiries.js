// お問い合わせ（contact）と30秒無料診断（consultation）の一覧・詳細・対応済みの印
//
// GET   /api/admin/site-inquiries?count=1                 — 未対応と、メールが届いていない（または届いたか分からない）ものの件数
// GET   /api/admin/site-inquiries?status=new|done|all     — 一覧（新しい順・50件ずつ。続きは before=<next>）
// GET   /api/admin/site-inquiries?id=<id>                 — 1件の全部
// PATCH /api/admin/site-inquiries?id=<id> {status}        — 対応済み（done）／未対応に戻す（new）
//
// 一覧と詳細を開いたこと、対応済みにしたことは admin_audit_logs に残す（中身は書かない）。

import { PENDING_GRACE_MS } from "../../_site_inquiries.js";
import { json, requireAdmin, dbRequired, readJson, logAudit } from "./_auth.js";

const PAGE = 50;
const UNDELIVERED_MAX = 50;
const LIST_COLUMNS = "id, kind, reference, name, company, topic, status, mail_status, receipt_status, created_at";
// 索引 idx_site_inquiries_undelivered と同じ条件
// 送っている最中のもの（PENDING_GRACE_MS まで）は数えない
const UNDELIVERED = "status = 'new' AND mail_status <> 'sent' AND (mail_status = 'failed' OR created_at < ?)";

async function guard(request, env) {
  const auth = await requireAdmin(request, env);
  return auth.error ? auth : { ...auth, error: dbRequired(env) };
}

function unavailable(e) {
  console.error("[admin site-inquiries]", e?.message || e);
  return json({ ok: false, message: "お問い合わせの記録を読み書きできませんでした。時間を置いても直らないときは、開発の担当へ知らせてください。" }, 503);
}

export async function onRequestGet({ request, env }) {
  const auth = await guard(request, env);
  if (auth.error) return auth.error;
  const db = env.TUSG_DB;
  const q = new URL(request.url).searchParams;
  const settled = Date.now() - PENDING_GRACE_MS;
  try {
    if (q.get("count")) {
      const open = await db.prepare("SELECT COUNT(*) AS n FROM site_inquiries WHERE status = 'new'").first();
      const undelivered = await db.prepare(`SELECT COUNT(*) AS n FROM site_inquiries WHERE ${UNDELIVERED}`).bind(settled).first();
      return json({ ok: true, open: open.n, undelivered: undelivered.n });
    }

    const id = q.get("id");
    if (id) {
      const row = await db
        .prepare(
          `SELECT ${LIST_COLUMNS}, email, phone, subject, message, answers, consent_id, policy_version, consented_at,
                  handled_by, handled_at, mail_error
           FROM site_inquiries WHERE id = ?`
        )
        .bind(id)
        .first();
      if (!row) return json({ ok: false, message: "見つかりませんでした" }, 404);
      await logAudit(env, request, {
        admin_email: auth.email, action: "site_inquiry.view", target_type: "site_inquiry", target_id: id,
      });
      return json({ ok: true, inquiry: { ...row, answers: row.answers ? JSON.parse(row.answers) : [] } });
    }

    const status = q.get("status") || "new";
    if (!["new", "done", "all"].includes(status)) return json({ ok: false, message: "invalid status" }, 400);
    const before = /^(\d{1,16})_([0-9a-z-]{1,64})$/.exec(q.get("before") || "");
    if (q.get("before") && !before) return json({ ok: false, message: "invalid before" }, 400);

    const where = [];
    const args = [];
    if (status !== "all") { where.push("status = ?"); args.push(status); }
    if (before) { where.push("(created_at, id) < (?, ?)"); args.push(Number(before[1]), before[2]); }
    const { results } = await db
      .prepare(
        `SELECT ${LIST_COLUMNS} FROM site_inquiries ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY created_at DESC, id DESC LIMIT ?`
      )
      .bind(...args, PAGE + 1)
      .all();
    const inquiries = results.slice(0, PAGE);
    const last = inquiries.at(-1);

    // メールが届いていない（または届いたか分からない）未対応は、古くても1ページ目の上に出す
    const undelivered = before || status === "done"
      ? []
      : (await db
          .prepare(
            `SELECT ${LIST_COLUMNS} FROM site_inquiries WHERE ${UNDELIVERED} ORDER BY created_at DESC, id DESC LIMIT ?`
          )
          .bind(settled, UNDELIVERED_MAX)
          .all()).results;

    await logAudit(env, request, {
      admin_email: auth.email, action: "site_inquiry.list", target_type: "site_inquiry",
      payload: { status, count: inquiries.length },
    });
    return json({ ok: true, inquiries, undelivered, next: results.length > PAGE ? `${last.created_at}_${last.id}` : null });
  } catch (e) {
    return unavailable(e);
  }
}

export async function onRequestPatch({ request, env }) {
  const auth = await guard(request, env);
  if (auth.error) return auth.error;
  const id = new URL(request.url).searchParams.get("id");
  if (!id) return json({ ok: false, message: "id required" }, 400);

  let body;
  try { body = await readJson(request); }
  catch (e) { return json({ ok: false, message: e.message }, 400); }
  const status = body?.status;
  if (status !== "new" && status !== "done") return json({ ok: false, message: "invalid status" }, 400);

  try {
    const now = Date.now();
    const done = status === "done";
    const r = await env.TUSG_DB
      .prepare(`UPDATE site_inquiries SET status = ?, handled_by = ?, handled_at = ?, updated_at = ? WHERE id = ? AND status <> ?`)
      .bind(status, done ? auth.email : null, done ? now : null, now, id, status)
      .run();
    if (r.meta.changes === 0) {
      // もうその状態（先に押した人の名前と日時を上書きしない）か、無い
      const row = await env.TUSG_DB.prepare("SELECT id FROM site_inquiries WHERE id = ?").bind(id).first();
      return row ? json({ ok: true, unchanged: true }) : json({ ok: false, message: "見つかりませんでした" }, 404);
    }
    await logAudit(env, request, {
      admin_email: auth.email, action: "site_inquiry.update", target_type: "site_inquiry", target_id: id, payload: { status },
    });
    return json({ ok: true });
  } catch (e) {
    return unavailable(e);
  }
}
