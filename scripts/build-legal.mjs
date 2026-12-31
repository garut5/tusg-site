// 規約類のページを legal/ の文から作る。
//   npm run legal:build            … 作って書き込む（本文の指紋が functions/_legal.js と違えば落ちる）
// tests/legal.test.mjs は、書き込んだ結果と public/ が同じかを見る（手で public/ を直すと落ちる）。

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { REVISED_ON, REVISION_2026_12, REVISION_INQUIRY_STORAGE, PRIVACY_VERSIONS } from "../functions/_legal.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (p) => readFileSync(join(root, p), "utf8");
export const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");

const ja = (d) => d.replace(/^(\d+)-0?(\d+)-0?(\d+)$/, "$1年$2月$3日");
const dayBefore = (d) => new Date(Date.parse(`${d}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
const fill = (s) =>
  s.replaceAll("{{REVISED_JA}}", ja(REVISED_ON))
    .replaceAll("{{REVISED}}", REVISED_ON)
    .replaceAll("{{NOTICE_JA}}", ja(REVISION_2026_12))
    .replaceAll("{{STORAGE_NOTICE_JA}}", ja(REVISION_INQUIRY_STORAGE))
    .replaceAll("{{LAST_DAY_JA}}", ja(dayBefore(REVISION_2026_12)));

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function inline(s) {
  return esc(s)
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) =>
      /^https?:/.test(u) ? `<a href="${u}" target="_blank" rel="noopener">${t}</a>` : `<a href="${u}">${t}</a>`)
    .replace(/(^|[^:\w@.])(info@tusg\.co\.jp)/g, '$1<a href="mailto:$2">$2</a>');
}

/** 見出し・段落・箇条書き・表だけの小さな変換。知らない書き方は落とす */
export function mdToHtml(md) {
  const out = [];
  let title = "";
  for (const raw of md.trim().split(/\n{2,}/)) {
    const lines = raw.split("\n");
    const h = /^(#{1,3}) (.+?)(?: \{#([a-z-]+)\})?$/.exec(lines[0]);
    if (h) {
      if (lines.length > 1) throw new Error(`見出しの次は1行あける: ${lines[0]}`);
      if (h[1] === "#") title = h[2];
      else out.push(`<h${h[1].length}${h[3] ? ` id="${h[3]}"` : ""}>${inline(h[2])}</h${h[1].length}>`);
    } else if (lines.every((l) => l.startsWith("- "))) {
      out.push(`<ul>\n${lines.map((l) => `  <li>${inline(l.slice(2))}</li>`).join("\n")}\n</ul>`);
    } else if (lines.every((l) => l.startsWith("|") && l.endsWith("|"))) {
      const rows = lines.map((l) => l.slice(1, -1).split("|").map((c) => inline(c.trim())));
      if (!/^[|\s-]+$/.test(lines[1]) || rows.some((r) => r.length !== rows[0].length)) {
        throw new Error(`表の列がそろっていない: ${lines[0]}`);
      }
      const tr = (r, first, rest) =>
        `  <tr>${r.map((c, i) => (i === 0 ? `<${first} scope="${first === rest ? "col" : "row"}">${c}</${first}>` : first === rest ? `<th scope="col">${c}</th>` : `<td>${c}</td>`)).join("")}</tr>`;
      out.push(`<div class="legal-doc__table" tabindex="0" role="region" aria-label="表"><table>\n<thead>\n${tr(rows[0], "th", "th")}\n</thead>\n<tbody>\n${rows.slice(2).map((r) => tr(r, "th", "td")).join("\n")}\n</tbody>\n</table></div>`);
    } else {
      if (lines.some((l) => /^([-|#]|<)/.test(l))) throw new Error(`読めない書き方: ${raw.slice(0, 60)}`);
      out.push(`<p>${lines.map(inline).join("<br>\n")}</p>`);
    }
  }
  return { title, html: out.join("\n\n") };
}

const wrap = (body, note = "") =>
  `\n<section class="section">\n  <div class="container legal-doc">\n${note}${body}\n  </div>\n</section>\n\n`;

function page({ file, url, title, desc, eyebrow, lead, main, noindex }) {
  const v = {
    TITLE: esc(title), DESC: esc(desc), URL: `https://tusg.co.jp${url}`, EYEBROW: eyebrow,
    LEAD: lead, MAIN: main, ROBOTS: noindex ? "noindex,follow" : "index,follow",
  };
  const html = read("legal/_shell.html").replace(/%%([A-Z]+)%%/g, (_, k) => {
    if (!(k in v)) throw new Error(`_shell.html の %%${k}%% が無い`);
    return v[k];
  });
  return { file, html };
}

const past = (name) => {
  const [lead, main] = read(`legal/past/${name}.html`).split("\n<!-- /lead -->\n");
  return { lead, main };
};
const pastNote = (s) => `<section class="section legal-past"><div class="container"><p class="callout">${s}</p></div></section>\n`;

/** 作るページの全部と、版ごとの指紋 */
export function build() {
  if (REVISED_ON <= REVISION_2026_12) {
    throw new Error(`REVISED_ON（${REVISED_ON}）は、公開済みの版（${REVISION_2026_12}）より後の日にする。同じ日にすると、公開した版が新しい文で上書きされる`);
  }
  const doc = (f) => mdToHtml(fill(read(`legal/${f}.md`)));
  const privacy = doc("privacy");
  const compliance = doc("compliance");
  const policies = doc("policies");
  const notice = doc("2026-12-revision");
  const storageNotice = doc("2026-12-inquiry-storage");
  const currentNotice = doc("2026-12-31-revision");
  const oldPrivacy = past("privacy-2026-06-30");
  const oldCompliance = past("compliance-until-2026-12");
  const privacyMain = wrap(privacy.html);
  const until = ja(dayBefore(REVISION_2026_12));

  const pages = [
    page({ file: "public/policies/2026-12-31-revision.html", url: "/policies/2026-12-31-revision", title: currentNotice.title,
      eyebrow: "NOTICE", desc: "会社サイトとストアコネクトの規約・ポリシーの改定のお知らせ。", lead: "", main: wrap(currentNotice.html) }),
    page({ file: "public/privacy.html", url: "/privacy.html", title: privacy.title, eyebrow: "PRIVACY POLICY",
      desc: "合同会社TUSGのプライバシーポリシー。取得する情報と利用目的、外部の事業者の利用、外部への送信、開示等の請求について。",
      lead: "<p>合同会社TUSGが取得する個人情報の取扱いです。</p>", main: privacyMain }),
    page({ file: `public/policies/privacy-${REVISED_ON}.html`, url: `/policies/privacy-${REVISED_ON}`, noindex: true,
      title: `${privacy.title}（${ja(REVISED_ON)}の版）`, eyebrow: "PRIVACY POLICY",
      desc: "合同会社TUSGのプライバシーポリシーの、版ごとの固定のページ。",
      lead: `<p>${ja(REVISED_ON)}に改定した版です。いまの版は<a href="/privacy">プライバシーポリシー</a>をご覧ください。</p>`, main: privacyMain }),
    page({ file: "public/compliance.html", url: "/compliance.html", title: compliance.title, eyebrow: "COMPLIANCE",
      desc: "合同会社TUSGの取引方針。契約、お支払い、反社会的勢力の排除、個人情報の取扱いと規約の一覧。",
      lead: "", main: wrap(compliance.html) }),
    page({ file: "public/policies.html", url: "/policies", title: policies.title, eyebrow: "POLICIES",
      desc: "合同会社TUSGのサービスの規約、プライバシーポリシー、特定商取引法に基づく表記の一覧。",
      lead: "", main: wrap(policies.html) }),
    page({ file: "public/policies/2026-12-revision.html", url: "/policies/2026-12-revision", title: notice.title, eyebrow: "NOTICE",
      desc: "合同会社TUSGのプライバシーポリシーと取引方針の改定のお知らせ。", lead: "", main: wrap(notice.html) }),
    page({ file: "public/policies/2026-12-inquiry-storage.html", url: "/policies/2026-12-inquiry-storage", title: storageNotice.title, eyebrow: "NOTICE",
      desc: "合同会社TUSGのプライバシーポリシーの改定のお知らせ（お問い合わせと30秒無料診断の内容の保存先）。", lead: "", main: wrap(storageNotice.html) }),
    page({ file: "public/policies/privacy-2026-06-30.html", url: "/policies/privacy-2026-06-30", noindex: true,
      title: "プライバシーポリシー（過去の版）", eyebrow: "PRIVACY POLICY", desc: "合同会社TUSGのプライバシーポリシーの過去の版。",
      lead: oldPrivacy.lead,
      main: pastNote(`過去の版です。${until}まで掲載しました。改定日の表示は2026年6月30日ですが、2026年10月に、30秒無料診断で取得する情報と、利用する外部の事業者の記載を加え、その後、連絡先のメールアドレスを改めています。いまの版は<a href="/privacy">プライバシーポリシー</a>をご覧ください。`) + oldPrivacy.main }),
    page({ file: "public/policies/compliance-until-2026-12.html", url: "/policies/compliance-until-2026-12", noindex: true,
      title: "取引方針・コンプライアンス（過去の版）", eyebrow: "COMPLIANCE", desc: "合同会社TUSGの取引方針の過去の版。",
      lead: oldCompliance.lead,
      main: pastNote(`過去の版です。${until}まで掲載しました。いまの版は<a href="/compliance">取引方針・コンプライアンス</a>をご覧ください。`) + oldCompliance.main }),
  ];

  for (const slug of ["store-connect-terms", "store-connect-privacy"]) {
    const sc = doc(slug);
    const desc = slug.endsWith("terms") ? "ストアコネクトの連携機能、操作の承認、解除及び責任について。" : "ストアコネクトが取り扱うGoogleユーザーデータ、委託、保存及び削除について。";
    const links = `<p><a href="/policies/2026-12-31-revision">改定のお知らせ</a>・<a href="/policies/${slug}-2026-12-23">2026年12月23日の版</a></p>`;
    const values = { TITLE: esc(sc.title), DESC: esc(desc), SLUG: slug, MAIN: wrap(links + sc.html) };
    const html = read("legal/_store-connect-shell.html").replace(/%%([A-Z]+)%%/g, (_, k) => {
      if (!(k in values)) throw new Error(`ストアコネクトの差し込み値が無い: ${k}`);
      return values[k];
    });
    pages.push({ file: `public/${slug}.html`, html });
    pages.push({ file: `public/policies/${slug}-${REVISED_ON}.html`, html: html
      .replace('content="index,follow"', 'content="noindex,follow"')
      .replace(`rel="canonical" href="https://tusg.co.jp/${slug}"`, `rel="canonical" href="https://tusg.co.jp/policies/${slug}-${REVISED_ON}"`) });
  }

  // フォームが送る版と、sitemap の日付
  const swap = (file, re, to) => {
    const src = read(file);
    if (!re.test(src)) throw new Error(`${file} に書き換える所が無い: ${re}`);
    return { file, html: src.replace(re, to) };
  };
  pages.push(swap("public/contact.html", /(name="policy_version" value=")[^"]*/, `$1${REVISED_ON}`));
  pages.push(swap("public/hearing.html", /(data-policy-version=")[^"]*/, `$1${REVISED_ON}`));
  let map = read("public/sitemap.xml");
  for (const [u, day] of [["privacy.html", REVISED_ON], ["policies", REVISED_ON], ["compliance.html", REVISED_ON],
    ["store-connect-terms.html", REVISED_ON], ["store-connect-privacy.html", REVISED_ON],
    ["policies/2026-12-revision", REVISION_2026_12], ["policies/2026-12-inquiry-storage", REVISION_INQUIRY_STORAGE]]) {
    const re = new RegExp(`(<loc>https://tusg\\.co\\.jp/${u.replace(".", "\\.")}</loc><lastmod>)[^<]*`);
    if (!re.test(map)) throw new Error(`sitemap.xml に ${u} が無い`);
    map = map.replace(re, `$1${day}`);
  }
  pages.push({ file: "public/sitemap.xml", html: map });

  return { pages, hashes: { "2026-06-30": sha256(oldPrivacy.main), [REVISED_ON]: sha256(privacyMain) } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { pages, hashes } = build();
  const bad = Object.entries(hashes).filter(([v, h]) => PRIVACY_VERSIONS[v] !== h);
  if (bad.length) {
    console.error("functions/_legal.js の PRIVACY_VERSIONS と本文の指紋が違います。");
    console.error("公開した後の文を変えるなら、REVISED_ON を新しい日にして、版を足してください。まだ公開していない版なら、次に直してください：");
    for (const [v, h] of bad) console.error(`  "${v}": "${h}",`);
    process.exit(1);
  }
  for (const { file, html } of pages) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), html);
    console.log(`  ${file}`);
  }
}
