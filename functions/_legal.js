// 規約類の版と、フォームの同意の文・同意の記録。版と日付はここだけで決める。
//
// 出す日を変えるとき：REVISED_ON を直し、`npm run legal:build` を流す（ページ・版の固定ページ・
// フォームの版・sitemap が作り直される）。公開した後に文を変えるときも同じで、必ず新しい日にする
// （公開した版の固定ページと sha256 は書き換えない。古い版は PRIVACY_VERSIONS に残す）。
// 公開済みの版と同じ日には出せない。いまの版は、早くて 2026-12-25（2026-12-24 の版は公開済み）。

/**
 * プライバシーポリシーの改定日（日本時間）。本番に出す日に合わせる。
 * まだ公開していない版の日を直すときは、次の順に直す。
 *   1. ここの日と、PRIVACY_VERSIONS のその版の行の日を、同じ日にする（公開済みの版の行には触らない）
 *   2. 前の日の名前でできた public/policies/privacy-<日>.html を消す
 *   3. `npm run legal:build` を流す。本文に改定日が入るので、ここで1度止まって新しい指紋が出る。
 *      その版の行の指紋をその値に直し、もう1度流す
 */
export const REVISED_ON = "2027-01-01";

/**
 * 2026年12月の改定の日（改定のお知らせ・取引方針・過去の版の「いつまで掲載したか」に使う）。公開した日で固定。
 */
export const REVISION_2026_12 = "2026-12-23";

/**
 * お問い合わせと30秒無料診断の内容をデータベースにも残すようにした改定の日（そのお知らせに使う）。公開した日で固定。
 * 次の改定で REVISED_ON を進めるときは、公開した版の指紋を tests/legal.test.mjs の PUBLISHED に足す。
 */
export const REVISION_INQUIRY_STORAGE = "2026-12-24";

/** いまの版。同意の記録に残す */
export const PRIVACY_VERSION = REVISED_ON;

/**
 * 公開した版と、その本文の指紋（ページの <main> の中身の SHA-256。過去の版は、上に足した断りを除く）。
 * 本文を変えて指紋を直し忘れると、`npm run legal:build` とテストが落ちる。
 */
export const PRIVACY_VERSIONS = {
  "2026-06-30": "45abf847f08b1b363657105a8c2b40fd23f337d894d6564d587326cc36ab5081",
  "2026-12-23": "59076339b377e8b5f4c42204479b72df5549268228158358f4e3eebdda99db08",
  "2026-12-24": "0cfae9338f37654f6697e562a8c2c9eb6190dc9fc054ba33f0f0db4dca51dbcb",
  "2027-01-01": "8f6abdf412624e72d59bf3ded983da3a9e91c9c4e014de382d9e906b8bfc5a6f",
};

const FOREIGN =
  "プライバシーポリシーを読み、第3項に記載したアメリカ合衆国の事業者（Resend・Google）への提供を含めて同意します";

/** 画面に出す同意の文。画面と同じ文字であることをテストで見ている（同意の記録にもこの文を残す） */
export const CONSENT_TEXTS = {
  contact: `${FOREIGN}（必須）`,
  consultation: `必須：${FOREIGN}。`,
  marketing:
    "任意：合同会社TUSGのサービスと取り組みのご案内をメールで受け取ります。いつでも停止できます。",
};

/** 画面が古い版のまま送られてきたとき（開いたままのタブなど）に返す文 */
export const STALE_CONSENT_MESSAGE =
  "プライバシーポリシーが改定されました。お手数ですが、ページを読み込み直し、内容をご確認のうえ、もう一度お送りください。";

/** 同意を記録できなかったときに、本部のメールに足す控え（同意の文・版・本文の指紋・日時）。記録できたときは空 */
export const consentCopy = (kind, id, { version, at }) => (id ? [] : [
  [`${kind === "marketing" ? "ご案内のメール" : "ポリシー"}への同意の控え`, CONSENT_TEXTS[kind]],
  ["同意した版の本文", `https://tusg.co.jp/policies/privacy-${version}（指紋 ${PRIVACY_VERSIONS[version]}）`],
  ["同意した日時（UTC）", new Date(at).toISOString()],
]);

/** 本部のメールに載せる日時（日本時間） */
export function formatJst(ms) {
  return new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
}

/**
 * 同意を1行残し、その行の id を返す。残せなかったら null（送信は止めない。ログに出す）。
 * 更新・削除の処理は作らない。
 *
 * @param {D1Database|undefined} db
 * @param {Request} request
 * @param {{kind: "contact"|"consultation"|"marketing", email: string, company?: string,
 *          subjectRef?: string, now?: number}} c
 */
export async function recordConsent(db, request, c) {
  const id = crypto.randomUUID();
  try {
    await db
      .prepare(
        `INSERT INTO consents
           (id, kind, doc, version, body_sha256, screen_text, email, company, subject_ref, ip, user_agent, created_at)
         VALUES (?, ?, 'privacy', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        c.kind,
        PRIVACY_VERSION,
        PRIVACY_VERSIONS[PRIVACY_VERSION],
        CONSENT_TEXTS[c.kind],
        c.email,
        c.company || null,
        c.subjectRef || null,
        request.headers.get("cf-connecting-ip") || null,
        (request.headers.get("user-agent") || "").slice(0, 500) || null,
        c.now ?? Date.now()
      )
      .run();
    return id;
  } catch (e) {
    console.error(`consent: record failed (${c.kind}):`, e?.message || e);
    return null;
  }
}
