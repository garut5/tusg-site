// POST /api/consultations
//
// 30秒無料診断の最終送信を受け付ける Pages Function。
// - サーバー側バリデーション
// - 二重送信対策 (同じ中身は site_inquiries で1件にまとめる。Idempotency-Key の短期メモリキャッシュは、残せないときの備え)
// - Content-Type / Origin 検証
// - honeypot (payload._gotcha, payload.contact.nickname)
// - Resend で TUSG宛通知 + お客様宛受付メールを送信
//
// 環境変数:
//   RESEND_API_KEY               (secret)
//   RESEND_FROM_EMAIL            例: no-reply@mail.tusg.co.jp
//   RESEND_FROM_NAME             例: TUSGコーポレートサイト
//   CONSULTATION_NOTIFICATION_TO 例: info@tusg.co.jp
//   CONSULTATION_NOTIFICATION_CC 例: (空でも可)
//   SITE_URL                     例: https://tusg.co.jp
//
// 同意（consents）とご相談の内容（site_inquiries）を D1 に残してから、メールを送る。
// 残せればメールが送れなくても受け付け、残せなくてもメールが送れれば受け付ける。両方駄目なら 502。

import { CONSENT_TEXTS, PRIVACY_VERSION, PRIVACY_VERSIONS, STALE_CONSENT_MESSAGE, formatJst, recordConsent } from "../_legal.js";
import { markMail, saveInquiry, sendMail } from "../_site_inquiries.js";
import { COMMON_QUESTIONS, BRANCH_QUESTIONS } from "../../public/js/consultation/config.js";
import { isAllowedOption } from "../../public/js/consultation/logic.js";

// ---- 定数 ----
const ALLOWED_ORIGINS = new Set([
  "https://tusg.co.jp",
  "https://www.tusg.co.jp",
  "https://tusg.co.jp",
  "https://www.tusg.co.jp",
  "https://tusg-site.pages.dev",
]);
const MAX_BODY_BYTES = 32 * 1024; // 32KB
const MIN_ELAPSED_MS = 3000;
const MAX_ELAPSED_MS = 6 * 60 * 60 * 1000; // 6h (窓を広め)

const PRIMARY_ISSUES = new Set([
  "hp_create", "hp_leads",
  "reduce_paper_excel", "internal_efficiency", "build_saas",
  "customer_management", "document_management", "workforce",
  "multi_tenant", "reservation", "sns_map", "dashboard",
  "existing_maintenance", "security", "want_but_unorganized",
  "dont_know", "other",
]);

const PRIMARY_LABELS = {
  hp_create: "ホームページを作りたい／作り替えたい",
  hp_leads: "ホームページの問い合わせを増やしたい",
  reduce_paper_excel: "紙・Excel・LINEでの管理を減らしたい",
  internal_efficiency: "社内業務を効率化・自動化したい",
  build_saas: "自社専用のWebシステムやSaaSを作りたい",
  customer_management: "顧客・案件・営業情報をまとめて管理したい",
  document_management: "契約書・見積書・請求書などを管理したい",
  workforce: "シフト・勤怠・スタッフ管理を改善したい",
  multi_tenant: "店舗・拠点・代理店ごとに情報を管理したい",
  reservation: "予約・問い合わせ対応を自動化したい",
  sns_map: "MEO・Google マップ・SNS で集客したい",
  dashboard: "データを集計して経営状況を見えるようにしたい",
  existing_maintenance: "既存システムを改善・保守してほしい",
  security: "セキュリティや情報管理を改善したい",
  want_but_unorganized: "作りたいものはあるが、整理できていない",
  dont_know: "何を導入すればよいか分からない",
  other: "その他",
};

// ---- 二重送信対策: idempotency-key の短期メモリキャッシュ (isolate 生存中のみ有効) ----
const idempotencyStore = new Map();
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

function rememberIdempotency(key, reference, receipt) {
  idempotencyStore.set(key, { at: Date.now(), reference, receipt });
  // GC
  if (idempotencyStore.size > 200) {
    const now = Date.now();
    for (const [k, v] of idempotencyStore) {
      if (now - v.at > IDEMPOTENCY_TTL_MS) idempotencyStore.delete(k);
    }
  }
}
function lookupIdempotency(key) {
  const v = idempotencyStore.get(key);
  if (!v) return null;
  if (Date.now() - v.at > IDEMPOTENCY_TTL_MS) { idempotencyStore.delete(key); return null; }
  return v;
}

// ---- Helpers ----
function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      ...headers,
    },
  });
}

function isValidEmail(v) {
  return typeof v === "string" && v.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v);
}
function isValidPhone(v) {
  if (typeof v !== "string" || !v) return true;
  return /^[\d\-+() ]{7,20}$/.test(v);
}
function isValidUrl(v) {
  if (typeof v !== "string" || !v) return true;
  try { const u = new URL(v); return u.protocol === "https:" || u.protocol === "http:"; }
  catch { return false; }
}
function truncate(v, n) { return typeof v === "string" ? v.slice(0, n) : ""; }
function sanitizeText(v, n) {
  if (typeof v !== "string") return "";
  return v
    .replace(/<[^>]*>/g, "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .slice(0, n);
}
function escapeHtml(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// ---- 受付番号 ----
async function generateReference() {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  const hex = Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `TUSG-${y}${m}${d}-${hex}`;
}

/** 質問への回答を、画面と同じ問いの文で並べる。画面に無い問い・選択肢は載せない */
function answerRows(payload) {
  const rows = [];
  const seen = new Set();
  const add = (questions, store) => {
    if (!store || typeof store !== "object") return;
    for (const q of questions) {
      if (seen.has(q.id) || !Object.hasOwn(store, q.id)) continue;
      const v = store[q.id];
      const values = (q.type === "multi" ? (Array.isArray(v) ? v : []) : [v])
        .filter((x) => isAllowedOption(q.id, x))
        .map((x) => sanitizeText(x, 300).trim())
        .filter(Boolean);
      if (!values.length) continue;
      seen.add(q.id);
      rows.push([q.label, [...new Set(values)].join("、")]);
    }
  };
  add(COMMON_QUESTIONS, payload.common);
  add(Object.values(BRANCH_QUESTIONS).flat(), payload.branch);
  return rows;
}

const METHOD_LABELS = { email: "メール", phone: "電話", any: "どちらでもよい" };

/** 管理画面に残す回答。名前・連絡先・自由記述（別の欄）のほかを全部並べる */
function savedAnswers(payload, consent) {
  const c = payload.contact;
  const answers = answerRows(payload);
  const { industry, desired_timing: timing, budget } = payload.common || {};
  // 選択肢に無い値は answerRows に出ないので、メールと同じくそのまま残す
  const rest = [["業種", industry], ["希望時期", timing], ["予算感", budget]].filter(([, v]) => !answers.some(([, x]) => x === v));
  return [
    ["整理結果", payload.result?.category_title],
    ...answers,
    ...rest,
    ["希望連絡方法", METHOD_LABELS[c.preferredContactMethod]],
    ["連絡しやすい時間帯", c.preferredContactTime],
    ["都道府県", c.prefecture],
    ["WebサイトURL", c.websiteUrl],
    ["ご案内のメール", consent.marketing ? "希望する" : "希望しない"],
  ].filter(([, v]) => typeof v === "string" && v.trim());
}

function buildInternalMail(payload, ref, consent, saved) {
  const primaryLabel = PRIMARY_LABELS[payload.primary_issue] || "未分類";
  const c = payload.contact || {};
  const industry = payload.common?.industry || "未回答";
  const timing = payload.common?.desired_timing || "未回答";
  const budget = payload.common?.budget || "未回答";
  const resultTitle = payload.result?.category_title || "参考情報 (未分類)";
  const method = METHOD_LABELS[c.preferredContactMethod] || "未指定";

  // 残せなかったときはこのメールが唯一の控えになるので、回答と自由記述も全部載せる。
  const answers = answerRows(payload);
  const freeText = typeof payload.free_text === "string" ? payload.free_text.trim() : "";
  const consentLine = `あり（プライバシーポリシー ${consent.version} の版・${formatJst(consent.at)}・記録 ${consent.id || "失敗"}）`;
  const marketingLine = consent.marketing ? `希望する（記録 ${consent.marketingId || "失敗"}）` : "希望しない";
  const extra = [
    ["連絡しやすい時間帯", c.preferredContactTime],
    ["都道府県", c.prefecture],
    ["WebサイトURL", c.websiteUrl],
    ["同意", consentLine],
    ["ご案内のメール", marketingLine],
    ["管理画面への保存", saved ? "" : "失敗（管理画面には出ません。このメールで対応してください）"],
  ].filter(([, v]) => v);
  if (!consent.id) extra.push(
    ["同意の表示文（記録の控え）", CONSENT_TEXTS.consultation],
    ["ポリシー本文の指紋", PRIVACY_VERSIONS[consent.version]],
    ["同意の受付日時（UTC）", new Date(consent.at).toISOString()],
    ["同意したポリシー", `https://tusg.co.jp/policies/privacy-${consent.version}`],
  );
  if (consent.marketing && !consent.marketingId) extra.push(["案内メールの同意の表示文（記録の控え）", CONSENT_TEXTS.marketing]);
  const text = [
    `TUSGコーポレートサイトに新しいご相談が届きました。`,
    ``,
    `受付番号: ${ref}`,
    `優先したい内容: ${primaryLabel}`,
    `整理結果: ${resultTitle}`,
    ``,
    `会社名: ${c.companyName || "-"}`,
    `担当者名: ${c.contactName || "-"}`,
    `メール: ${c.email || "-"}`,
    `電話: ${c.phone || "-"}`,
    `希望時期: ${timing}`,
    `希望連絡方法: ${method}`,
    `業種: ${industry}`,
    `予算感: ${budget}`,
    ``,
    ...extra.map(([k, v]) => `${k}: ${v}`),
    ``,
    `【質問への回答】`,
    ...(answers.length ? answers.map(([k, v]) => `${k}: ${v}`) : ["（回答なし）"]),
    ``,
    `【自由記述】`,
    freeText || "（記入なし）",
    ``,
    `※このメールへの直接返信は避け、記載されたメールアドレス宛に返信してください。`,
  ].join("\n");

  const tr = (k, v) => `<tr><th style="text-align:left;padding:6px 16px 6px 0;color:#666;vertical-align:top;">${escapeHtml(k)}</th><td style="padding:6px 0;">${escapeHtml(v)}</td></tr>`;
  const html = `<div style="font-family:sans-serif;font-size:14px;line-height:1.7;">
<h2 style="margin:0 0 12px;">TUSGコーポレートサイト｜新しいご相談</h2>
<table style="border-collapse:collapse;">
<tr><th style="text-align:left;padding:6px 16px 6px 0;color:#666;">受付番号</th><td style="padding:6px 0;font-family:monospace;font-weight:700;">${escapeHtml(ref)}</td></tr>
<tr><th style="text-align:left;padding:6px 16px 6px 0;color:#666;">優先したい内容</th><td style="padding:6px 0;">${escapeHtml(primaryLabel)}</td></tr>
<tr><th style="text-align:left;padding:6px 16px 6px 0;color:#666;">整理結果</th><td style="padding:6px 0;">${escapeHtml(resultTitle)}</td></tr>
<tr><th style="text-align:left;padding:6px 16px 6px 0;color:#666;">会社名</th><td style="padding:6px 0;">${escapeHtml(c.companyName || "-")}</td></tr>
<tr><th style="text-align:left;padding:6px 16px 6px 0;color:#666;">担当者名</th><td style="padding:6px 0;">${escapeHtml(c.contactName || "-")}</td></tr>
<tr><th style="text-align:left;padding:6px 16px 6px 0;color:#666;">メール</th><td style="padding:6px 0;"><a href="mailto:${escapeHtml(c.email || "")}">${escapeHtml(c.email || "-")}</a></td></tr>
<tr><th style="text-align:left;padding:6px 16px 6px 0;color:#666;">電話</th><td style="padding:6px 0;">${escapeHtml(c.phone || "-")}</td></tr>
<tr><th style="text-align:left;padding:6px 16px 6px 0;color:#666;">希望時期</th><td style="padding:6px 0;">${escapeHtml(timing)}</td></tr>
<tr><th style="text-align:left;padding:6px 16px 6px 0;color:#666;">希望連絡方法</th><td style="padding:6px 0;">${escapeHtml(method)}</td></tr>
<tr><th style="text-align:left;padding:6px 16px 6px 0;color:#666;">業種</th><td style="padding:6px 0;">${escapeHtml(industry)}</td></tr>
<tr><th style="text-align:left;padding:6px 16px 6px 0;color:#666;">予算感</th><td style="padding:6px 0;">${escapeHtml(budget)}</td></tr>
${extra.map(([k, v]) => tr(k, v)).join("\n")}
</table>
<h3 style="margin:20px 0 8px;">質問への回答</h3>
${answers.length ? `<table style="border-collapse:collapse;">${answers.map(([k, v]) => tr(k, v)).join("\n")}</table>` : "<p>（回答なし）</p>"}
<h3 style="margin:20px 0 8px;">自由記述</h3>
<div style="white-space:pre-wrap;background:#f7f7f7;border-radius:6px;padding:12px 14px;">${escapeHtml(freeText || "（記入なし）")}</div>
</div>`;
  return { text, html };
}

function buildCustomerMail(payload, ref, env) {
  const c = payload.contact || {};
  const primaryLabel = PRIMARY_LABELS[payload.primary_issue] || "参考情報";
  const resultTitle = payload.result?.category_title || "参考情報 (未分類)";
  const siteUrl = env.SITE_URL || "https://tusg.co.jp";
  const industry = payload.common?.industry;
  const timing = payload.common?.desired_timing;
  const budget = payload.common?.budget;
  const method = METHOD_LABELS[c.preferredContactMethod];
  const freeText = typeof payload.free_text === "string" ? payload.free_text.trim() : "";

  // 出したい順に (ラベル, 値) を並べ、値があるものだけ表示する
  const rows = [
    ["受付番号", ref],
    ["優先したい内容", primaryLabel],
    ["診断結果", resultTitle],
    ["会社名", c.companyName],
    ["担当者名", c.contactName],
    ["メール", c.email],
    ["電話", c.phone],
    ["業種", industry],
    ["希望時期", timing],
    ["予算感", budget],
    ["希望連絡方法", method],
    ["ご希望連絡時間帯", c.preferredContactTime],
    ["都道府県", c.prefecture],
    ["Webサイト", c.websiteUrl],
  ].filter(([, v]) => typeof v === "string" && v.trim().length > 0);

  const textRows = rows.map(([k, v]) => `${k}: ${v}`).join("\n");
  const freeBlockText = freeText
    ? `\n\n【ご入力いただいた自由記述】\n${freeText}\n`
    : "";

  const text = `${c.contactName || "ご担当者"} 様

このたびは、合同会社TUSGの「30秒無料診断」をご利用いただき、ありがとうございます。

以下の内容でご相談を受け付けました。
入力内容にお間違いがないかご確認ください。

────────────────────────────
${textRows}
────────────────────────────${freeBlockText}

今回の診断結果は、回答内容をもとにした参考情報です。
正式なご提案、対応可否、費用、納期などは、現在の運用状況を確認したうえでご案内いたします。

入力内容を確認後、必要に応じて担当者よりご連絡いたします。

なお、このメールに心当たりがない場合、または入力内容に誤りがある場合は、
お手数ですが下記窓口までご連絡ください。

合同会社TUSG
公式サイト: ${siteUrl}
お問い合わせ: info@tusg.co.jp

このメールは自動送信されています。
`;

  const htmlRows = rows.map(([k, v]) => {
    const isEmail = k === "メール";
    const isUrl = k === "Webサイト";
    const isMono = k === "受付番号";
    let cell;
    if (isEmail) {
      cell = `<a href="mailto:${escapeHtml(v)}">${escapeHtml(v)}</a>`;
    } else if (isUrl) {
      cell = `<a href="${escapeHtml(v)}">${escapeHtml(v)}</a>`;
    } else if (isMono) {
      cell = `<span style="font-family:monospace;font-weight:700;">${escapeHtml(v)}</span>`;
    } else {
      cell = escapeHtml(v);
    }
    return `<tr><th style="text-align:left;padding:6px 16px 6px 0;color:#666;vertical-align:top;white-space:nowrap;">${escapeHtml(k)}</th><td style="padding:6px 0;">${cell}</td></tr>`;
  }).join("");

  const freeBlockHtml = freeText
    ? `<p style="margin:16px 0 6px;color:#666;">【ご入力いただいた自由記述】</p>
<div style="white-space:pre-wrap;background:#f7f7f7;border-radius:6px;padding:12px 14px;font-size:13px;line-height:1.7;">${escapeHtml(freeText)}</div>`
    : "";

  const html = `<div style="font-family:sans-serif;font-size:14px;line-height:1.75;color:#1a1f22;">
<p>${escapeHtml(c.contactName || "ご担当者")} 様</p>
<p>このたびは、合同会社TUSGの「30秒無料診断」をご利用いただき、ありがとうございます。</p>
<p>以下の内容でご相談を受け付けました。<br>入力内容にお間違いがないかご確認ください。</p>
<table style="border-collapse:collapse;margin:12px 0;">
${htmlRows}
</table>
${freeBlockHtml}
<p>今回の診断結果は、回答内容をもとにした参考情報です。正式なご提案、対応可否、費用、納期などは、現在の運用状況を確認したうえでご案内いたします。</p>
<p>入力内容を確認後、必要に応じて担当者よりご連絡いたします。</p>
<p>なお、このメールに心当たりがない場合、または入力内容に誤りがある場合は、お手数ですが下記窓口までご連絡ください。</p>
<hr>
<p><strong>合同会社TUSG</strong><br>
公式サイト: <a href="${escapeHtml(siteUrl)}">${escapeHtml(siteUrl)}</a><br>
お問い合わせ: <a href="mailto:info@tusg.co.jp">info@tusg.co.jp</a></p>
<p style="font-size:12px;color:#666;">このメールは自動送信されています。</p>
</div>`;

  return { text, html };
}

// ---- サーバー側バリデーション ----
function validate(payload) {
  const errors = [];

  if (!PRIMARY_ISSUES.has(payload.primary_issue)) {
    errors.push("primary_issue is invalid");
  }

  const c = payload.contact || {};
  if (typeof c.companyName !== "string" || c.companyName.trim().length < 1 || c.companyName.length > 100) {
    errors.push("companyName is required (1-100 chars)");
  }
  if (typeof c.contactName !== "string" || c.contactName.trim().length < 1 || c.contactName.length > 60) {
    errors.push("contactName is required (1-60 chars)");
  }
  if (!isValidEmail(c.email)) errors.push("email is invalid");
  if (c.phone && !isValidPhone(c.phone)) errors.push("phone is invalid");
  if (c.websiteUrl && !isValidUrl(c.websiteUrl)) errors.push("websiteUrl is invalid");
  if (c.prefecture && (typeof c.prefecture !== "string" || c.prefecture.length > 20)) {
    errors.push("prefecture is too long");
  }
  if (c.preferredContactMethod && !["email", "phone", "any"].includes(c.preferredContactMethod)) {
    errors.push("preferredContactMethod is invalid");
  }
  if (c.preferredContactTime && (typeof c.preferredContactTime !== "string" || c.preferredContactTime.length > 60)) {
    errors.push("preferredContactTime is too long");
  }

  // common フィールドの長さ検証 (email 本文に出力されるため)
  const common = payload.common || {};
  for (const [k, max] of [["industry", 40], ["desired_timing", 40], ["budget", 60]]) {
    if (common[k] !== undefined && (typeof common[k] !== "string" || common[k].length > max)) {
      errors.push(`common.${k} is invalid`);
    }
  }

  // result フィールドの長さ検証 (email 本文に出力されるため)
  const result = payload.result || {};
  if (result.category_title !== undefined && (typeof result.category_title !== "string" || result.category_title.length > 100)) {
    errors.push("result.category_title is invalid");
  }

  if (!payload.consent || payload.consent.privacy !== true) {
    errors.push("privacy consent is required");
  }

  // 最低入力時間
  const elapsed = Number(payload.elapsed_ms);
  if (!Number.isFinite(elapsed) || elapsed < MIN_ELAPSED_MS || elapsed > MAX_ELAPSED_MS) {
    errors.push("elapsed_ms out of range");
  }

  if (typeof payload.free_text === "string" && payload.free_text.length > 2000) {
    errors.push("free_text too long");
  }

  return errors;
}

// ---- Rate limit (isolate 単位の軽い制限。CFのRate Limitルールと併用推奨) ----
const rateLimitStore = new Map();
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 5;
function checkRateLimit(id) {
  const now = Date.now();
  const arr = rateLimitStore.get(id) || [];
  const recent = arr.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) return false;
  recent.push(now);
  rateLimitStore.set(id, recent);
  return true;
}

// ---- Main handler ----
// 返事の receipt は、お客様への控えのメールを送れたと分かっているときだけ true（完了の画面の文が変わる）。
// 利用者の通信が途中で切れても、保存・メール・結果の印まで進める
export async function onRequestPost(context) {
  const done = receive(context);
  context.waitUntil?.(done);
  return done;
}

async function receive({ request, env }) {
  try {
    const to = env.CONSULTATION_NOTIFICATION_TO || env.CONTACT_TO_EMAIL || "info@tusg.co.jp";
    const cc = env.CONSULTATION_NOTIFICATION_CC ? [env.CONSULTATION_NOTIFICATION_CC] : undefined;

    // Content-Type
    const ct = request.headers.get("content-type") || "";
    if (!ct.includes("application/json")) {
      return json({ ok: false, message: "Content-Type must be application/json" }, 415);
    }
    // Origin (best-effort — 同一オリジンからの実POSTでは省略される場合あり)
    const origin = request.headers.get("origin");
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return json({ ok: false, message: "Origin not allowed" }, 403);
    }

    // Body size
    const cl = request.headers.get("content-length");
    if (cl && Number(cl) > MAX_BODY_BYTES) {
      return json({ ok: false, message: "Payload too large" }, 413);
    }

    // Rate limit (client IP)
    const cip = request.headers.get("cf-connecting-ip") || "unknown";
    if (!checkRateLimit(cip)) {
      return json({ ok: false, message: "Too many requests" }, 429);
    }

    // Idempotency
    const idemKey = request.headers.get("idempotency-key") || "";
    if (idemKey) {
      const prev = lookupIdempotency(idemKey);
      if (prev) return json({ ok: true, reference: prev.reference, receipt: prev.receipt, cached: true });
    }

    // Body
    let payload;
    try { payload = await request.json(); }
    catch { return json({ ok: false, message: "Invalid JSON" }, 400); }
    if (!payload || typeof payload !== "object") {
      return json({ ok: false, message: "Invalid payload" }, 400);
    }

    // Honeypot (通常フォーム互換 + ウィザード用フィールド名)
    if (payload._gotcha || payload.honeypot || payload?.contact?.nickname) {
      // 表向きは成功
      const ref = await generateReference();
      return json({ ok: true, reference: ref });
    }

    // Validate
    const errors = validate(payload);
    if (errors.length) {
      return json({ ok: false, message: "Validation failed", errors }, 422);
    }

    if (payload.policy_version !== PRIVACY_VERSION) {
      return json({ ok: false, message: STALE_CONSENT_MESSAGE }, 422);
    }

    // Sanitize free-text
    if (typeof payload.free_text === "string") {
      payload.free_text = sanitizeText(payload.free_text, 2000);
    }

    // Reference & mails
    let ref = await generateReference();

    const fromEmail = env.RESEND_FROM_EMAIL;
    const fromName = env.RESEND_FROM_NAME || "TUSGコーポレートサイト";
    const from = `${fromName} <${fromEmail}>`;
    const send = async (mail) => (fromEmail ? sendMail(env, { from, ...mail }) : { ok: false, error: "not_configured" });

    // 同意の記録（残せなくても送信は止めない）
    const consent = { version: PRIVACY_VERSION, at: Date.now(), marketing: payload.consent.marketing === true };
    const who = {
      email: payload.contact.email.trim(),
      company: payload.contact.companyName.trim(),
      subjectRef: ref,
      now: consent.at,
    };
    consent.id = await recordConsent(env.TUSG_DB, request, { kind: "consultation", ...who });
    if (consent.marketing) {
      consent.marketingId = await recordConsent(env.TUSG_DB, request, { kind: "marketing", ...who });
    }

    const saved = await saveInquiry(env.TUSG_DB, {
      kind: "consultation",
      reference: ref,
      name: payload.contact.contactName,
      company: payload.contact.companyName,
      email: payload.contact.email,
      phone: payload.contact.phone,
      topic: PRIMARY_LABELS[payload.primary_issue],
      message: payload.free_text,
      answers: savedAnswers(payload, consent),
      consent,
    });
    // 二度押し・送り直しは、最初の1件の受付番号を返す（最初のメールが出ていないときだけ、送り直す）
    if (saved?.duplicate) return json({ ok: true, reference: saved.reference, receipt: saved.receiptSent, cached: true });
    if (saved?.reference) ref = saved.reference;

    const internal = buildInternalMail(payload, ref, consent, Boolean(saved));
    const customer = buildCustomerMail(payload, ref, env);

    const mail = await send({
      to: [to],
      cc,
      reply_to: payload.contact.email.trim(),
      subject: `【TUSG公式サイト】新しいご相談が届きました｜受付番号：${ref}`,
      text: internal.text,
      html: internal.html,
    });
    if (!mail.ok) {
      console.error("internal mail failed:", mail.error);
      if (!saved) return json({ ok: false, message: "送信に失敗しました。少し時間を置いてお試しください。" }, 502);
    }

    // 顧客宛受付メールは best-effort (失敗しても相談自体は成立させる)
    const receipt = saved?.receiptSent ? { ok: true } : await send({
      to: [payload.contact.email],
      subject: `【合同会社TUSG】ご相談を受け付けました｜${ref}`,
      text: customer.text,
      html: customer.html,
    });
    if (!receipt.ok) console.error("customer mail failed:", receipt.error);
    if (saved) await markMail(env.TUSG_DB, saved.id, { mail, receipt });

    if (idemKey && mail.ok) rememberIdempotency(idemKey, ref, receipt.ok);
    return json({ ok: true, reference: ref, receipt: receipt.ok });
  } catch (err) {
    console.error("consultations error:", err.message);
    return json({ ok: false, message: "サーバー内部エラー" }, 500);
  }
}

// GET は 405
export async function onRequestGet() {
  return json({ ok: false, message: "Method not allowed" }, 405, { Allow: "POST" });
}
