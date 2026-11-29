-- かんたん死活監視の初期スキーマ(Cloudflare D1 / SQLite)
-- 適用: npm run db:migrate:local(ローカル) / npm run db:migrate:remote(本番)

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL DEFAULT 'free',
  -- 1 のとき、停止・復旧をログイン用メールアドレスへ通知する
  notify_email INTEGER NOT NULL DEFAULT 1,
  webhook_url TEXT,
  created_at TEXT NOT NULL
);

-- ログイン中のセッション。トークンそのものは保存せず SHA-256 だけを持つ
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

-- メールで送るログインリンク(1 回限り・15 分有効)。送信回数の制限にも使う
CREATE TABLE login_tokens (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  ip TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX login_tokens_email ON login_tokens(email, created_at);
CREATE INDEX login_tokens_ip ON login_tokens(ip, created_at);

CREATE TABLE monitors (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  interval_min INTEGER NOT NULL,
  status TEXT NOT NULL,
  fail_count INTEGER NOT NULL DEFAULT 0,
  last_checked_at TEXT,
  last_changed_at TEXT,
  created_at TEXT NOT NULL,
  -- 次にチェックする時刻(ミリ秒)。cron はこれが古い順に処理する
  next_check_at INTEGER NOT NULL,
  -- 直近のチェック結果(新しい順、最大 60 件)の JSON
  history TEXT NOT NULL DEFAULT '[]',
  UNIQUE (user_id, url)
);
CREATE INDEX monitors_due ON monitors(next_check_at);
CREATE INDEX monitors_user ON monitors(user_id, created_at);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  monitor_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  monitor_name TEXT NOT NULL,
  url TEXT NOT NULL,
  at TEXT NOT NULL,
  detail TEXT NOT NULL
);
CREATE INDEX events_user_at ON events(user_id, at);
