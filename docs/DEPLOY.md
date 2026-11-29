# 本番公開の手順

コマンドはすべてリポジトリのルートで実行します。**API キーなどの秘密情報は wrangler.toml やコードに書かず、`wrangler secret put` で設定してください。**

## 0. 事前に用意するもの

- Cloudflare アカウント(無料で可。利用者が増えたら Workers Paid 月 5 ドルを推奨 → `docs/ROADMAP.md`)
- 独自ドメイン(メール送信のドメイン認証に必要。Cloudflare Registrar 等で取得)
- Resend アカウント(メール送信。無料枠: 月 3,000 通・1 日 100 通)

## 1. Cloudflare にログインし、D1 を作る

```bash
npx wrangler login
npx wrangler d1 create uptime-watch
```

表示された `database_id` を `wrangler.toml` の `[[d1_databases]]` の `database_id` に書き換えます(ID は秘密情報ではないのでコミットして構いません)。KV は使いません。

```bash
npm run db:migrate:remote   # テーブルを作成
```

## 2. メール送信(Resend)

1. Resend にサインアップし、Domains で独自ドメイン(例 `mail.example.com`)を追加して、表示される DNS レコード(SPF / DKIM)を設定する
2. API Keys で「Sending access」のキーを作成する
3. キーを Worker の秘密情報として登録する(コマンド実行後に貼り付ける。チャットやファイルには書かない)

```bash
npx wrangler secret put RESEND_API_KEY
```

4. `wrangler.toml` の `[vars]` を設定する

```toml
APP_URL = "https://<公開する URL>"
MAIL_FROM = "かんたん死活監視 <alert@mail.example.com>"
```

## 3. 規約類を埋める

`public/terms.html`・`public/privacy.html` の【要記入】(運営者名・連絡先・管轄裁判所・制定日)を埋め、`class="todo"` の目印を外します。

## 4. デプロイ

```bash
npm run deploy   # 型チェック・テスト・ビルドのあと wrangler deploy
```

初回は `https://uptime-watch.<アカウント名>.workers.dev` で公開されます。独自ドメインにする場合は、Cloudflare ダッシュボードの Workers & Pages → uptime-watch → Settings → Domains & Routes で追加し、`APP_URL` をそのドメインに合わせて再デプロイします。

## 5. 公開後の確認

- [ ] 自分のメールアドレスでログインリンクが届き、ログインできる
- [ ] URL を登録すると数秒で「正常」になる
- [ ] 存在しない URL(例 `https://<自分のドメイン>/no-such-page`)を登録し、5〜10 分後に停止メールが届く
- [ ] Slack / Discord の Webhook を登録して「テスト送信」が届く
- [ ] ダッシュボードの Workers → uptime-watch → Logs で `[cron] checked=...` が毎分出ている
- [ ] 退会するとログイン画面に戻り、データが消える
