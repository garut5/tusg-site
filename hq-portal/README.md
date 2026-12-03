# TUSG 本部の入口（hq.tusg.co.jp）

2026-12-03 オーナー「本部は合同会社TUSGの案件は hq.tusg.co.jp とかに」→「A＋入口にして」
「今後はカモミールのツールはカモミール本部にまとめて、TUSGのツールはTUSG本部にまとめて」。

- このフォルダだけを、Cloudflare Pages の別のプロジェクト `tusg-hq` として出す（tusg-site 本体とは別）
  ```
  npx wrangler pages deploy hq-portal --project-name=tusg-hq --branch=main --commit-dirty=true
  ```
- 中身は各ツールの本部へのリンクだけ（ログインは各ツール側：メール＋パスワード＋本部のPIN）。検索に出さない（noindex）
- **TUSG のツールを足したら、`index.html` の一覧に1行足す**（例：TimePace → `https://hq.timepace.com/`）
- 決めごと全体：garut5/box `docs/hq-entrance-standard.md`（2026-12-03 追記）、garut5/lococreate `docs/HQ_TUSG_2026-12-03.md`
