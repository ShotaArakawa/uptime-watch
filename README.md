# かんたん死活監視(uptime-watch)

URL を登録すると定期的にアクセスして確認し、サイトが落ちたらメールや Slack / Discord で知らせる、小さな死活監視サービスです。

## 概要

- 登録した URL に Cloudflare Workers の cron(毎分起動)から GET でアクセスし、2xx / 3xx なら正常、それ以外・接続失敗・タイムアウト(10 秒)なら失敗とみなす
- **2 回続けて失敗したら「停止」** と判定して通知し、成功に戻ったら停止時間つきで「復旧」を通知する(一時的な揺れで通知を乱発しないため)
- 画面では稼働率・平均応答時間・直近 30 回の結果バー・通知履歴を表示する

本番は Cloudflare Workers 1 つで画面・API・cron を配信し、データは D1 に保存、通知はメール(Resend)と Slack / Discord Webhook に送ります。
`npm run dev` のデモモードは外部サービスを使わず、ブラウザ内で完結します。

- 公開までのロードマップ: [docs/ROADMAP.md](docs/ROADMAP.md)(まずは無料プランのみで公開する方針)
- 本番公開の手順: [docs/DEPLOY.md](docs/DEPLOY.md)

## 想定ユーザー

- 個人・小規模事業者で、自社サイトや予約ページ、EC サイトを持っているがサーバー監視の仕組みはない人
- 受託でクライアントのサイトを複数保守しているフリーランス・制作会社
- 個人開発者(趣味のサービスや API が落ちていないかだけ知りたい)

大手監視 SaaS は高機能だが英語・高価・設定が多いので、「日本語で、URL を貼るだけで、安い」を狙う。

## MVP の機能

| 機能 | 状態 |
| --- | --- |
| URL 登録(名前・チェック間隔) | ✅ 入力検査(http/https のみ、ID・パスワード入り URL 禁止、ローカル・プライベートアドレス禁止、重複禁止) |
| 定期チェック | ✅ Workers の `scheduled`(cron `* * * * *`)で、期限の古い順に最大 `MAX_CHECKS_PER_RUN` 件。同時 5 本まで。リダイレクトは 3 回まで追従し、行き先も毎回検査 |
| 停止・復旧の判定 | ✅ 連続 2 回失敗で停止、成功で復旧。停止中は再通知しない |
| ステータス表示 | ✅ 概要タイル、URL ごとの状態・稼働率・平均応答・結果バー |
| 通知 | ✅ ログイン用メールアドレスへ(Resend)、Slack / Discord Webhook(画面から登録・テスト送信) |
| 通知履歴 | ✅ 停止・復旧のイベントを利用者ごとに新しい順に 100 件保存・表示 |
| ログイン・複数ユーザー | ✅ メールのログインリンク(パスワードなし)、利用者ごとのデータ分離、ログアウト、退会 |
| 保存 | ✅ D1(`migrations/`) |
| 規約類 | ✅ 利用規約・プライバシーポリシー(`public/`。運営者名などは要記入) |
| プラン制限 | 🟡 無料 3 件・最短 5 分のみ提供。有料プランは定義だけ(課金は未実装 → ロードマップ P2) |

## 構成

```
src/core/      監視ロジック(画面と Worker で共用)
  check.ts       HTTP チェッカー(リダイレクト先の再検査つき) / デモ用の模擬チェッカー
  status.ts      停止・復旧の判定、稼働率など
  plan.ts        プラン制限、URL 検査(SSRF 対策の簡易版)
  service.ts     期限が来たものをチェック → 保存 → 通知(cron からも画面からも呼ぶ)
  notifier.ts    通知の差し替えポイント(コンソール / Webhook)
  repo.ts        保存の差し替えポイント(メモリ実装。デモ用)
src/api.ts     画面のデータ取得。LocalApi(デモ)と HttpApi(Workers の /api)
src/App.tsx    画面(ログイン、ダッシュボード、通知設定)
worker/        Cloudflare Workers のエントリ
  index.ts       API(/api/*)と cron
  auth.ts        ログインリンク・セッション・退会
  d1repo.ts      MonitorRepo の D1 実装
  mail.ts        メール送信(Resend)と、利用者ごとの通知先への振り分け
  testing/       テスト用の D1 もどき(node:sqlite)
migrations/    D1 のスキーマ
public/        規約類と、静的ファイルに付けるセキュリティヘッダー(_headers)
wrangler.toml  Workers の設定(静的アセット、cron、D1)
docs/          ロードマップ、公開手順、特商法表記の下書き
```

- フロント: Vite 6 + React 18 + TypeScript
- 配信・API・定期実行: Cloudflare Workers 1 つ(Static Assets + Cron Triggers)。画面と API が同じオリジンなので、ログインは HttpOnly Cookie で扱い CORS は開けていない
- 保存: Cloudflare D1
- メール: Resend(API キーは `wrangler secret put` で設定)

## 動かし方

```bash
npm install
npm run dev        # http://localhost:5173 (デモモード。ブラウザ内で模擬チェック。ログイン不要)
npm test           # 判定・プラン・チェッカー・通知・API(ログイン〜退会、cron)のテスト
npm run build      # 型チェック(画面 + Worker)と本番ビルド
```

デモモードでは、ブラウザから任意の URL には CORS の制約でアクセスできないため、チェックは模擬です。各 URL の「障害を模擬」ボタンで失敗させると、2 回目のチェックで「停止」になり、解除すると「復旧」が通知履歴に出ます。

### Worker(画面 + API + cron)をローカルで動かす

Cloudflare へのログインは不要です(D1 はローカルのファイルで動きます)。

```bash
npm run db:migrate:local   # 初回だけ。ローカルの D1 にテーブルを作る
npm run worker:dev         # ビルドして http://localhost:8787 で起動(画面も API もここ)
```

- ログイン画面でメールアドレスを入れると、メール送信の設定がなければ画面に「ログインリンクを開く」が出ます(`DEV_MODE=1` かつ localhost のときだけ)。Resend で実際に送りたい場合は `.dev.vars.example` を `.dev.vars` にコピーして設定します
- `worker:dev` は `ALLOW_PRIVATE_HOSTS=1` で localhost への監視を許可しています(例 `http://localhost:8787/api/health`)
- cron を手動で発火: `curl 'localhost:8787/__scheduled?cron=*+*+*+*+*'`
- 画面をホットリロードしながら開発する場合は、`npm run worker:dev` を動かしたまま別ターミナルで `npm run dev:api`(http://localhost:5173。/api を 8787 に中継)

| API | 内容 |
| --- | --- |
| `POST /api/auth/request` | ログインリンクをメールで送る `{ email }` |
| `POST /api/auth/verify` | ログインリンクのトークンでログイン `{ token }` |
| `POST /api/auth/logout` | ログアウト |
| `GET /api/me` / `DELETE /api/me` | ログイン中の利用者 / 退会(全データ削除) |
| `GET /api/monitors` | 一覧 |
| `POST /api/monitors` | 登録 `{ name, url, intervalMin }` |
| `DELETE /api/monitors/:id` | 削除 |
| `POST /api/check` | 自分の監視対象を今すぐチェック(直近 1 分以内にチェックしたものは除く) |
| `GET /api/events` | 通知履歴 |
| `PUT /api/settings` | 通知設定 `{ notifyEmail, webhookUrl }` |
| `POST /api/settings/test` | テスト通知(30 秒に 1 回まで) |

`/api/health` 以外はログインが必要です。変更系(GET 以外)は CSRF 対策として `x-uw-csrf: 1` ヘッダーが必要です。

## 収益化案

- 月額の段階課金(監視 URL 数とチェック間隔で差をつける)
  - 無料: 3 URL・5 分間隔・メール通知のみ
  - ライト(月 300〜500 円): 20 URL・1 分間隔・Slack / Discord / LINE 通知
  - 制作会社向け(月 2,000 円前後): 100 URL・クライアント別のステータスページ・月次の稼働レポート PDF
- オプション: 公開ステータスページの独自ドメイン、SSL 証明書・ドメインの期限切れ通知、応答の遅さアラート
- Workers の無料枠・低単価で原価が小さいので、低価格帯でも利益が出やすい

## 集客案

- 「サイト 落ちた 気づかない」「死活監視 無料」「WordPress 監視」などの検索向けに、原因別の解説記事と無料プランへの導線
- 公開ステータスページに「Powered by かんたん死活監視」を入れて利用者のサイトから流入させる(有料で非表示)
- 制作会社・フリーランス向けに「保守契約の付加価値に使える」切り口で X / note に事例を書く
- 自分の他サービス(band-ticket など)の監視に実際に使い、稼働率の実績を公開する

## 次にやること

[docs/ROADMAP.md](docs/ROADMAP.md) を参照(P1: Workers Paid への切り替えと監視の遅れ対策 → P2: Stripe と特商法表記 → P3: ステータスページなど)。
